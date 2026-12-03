import { compareAccess, rankOf, tierOf, WRITE_VERIFIED, type PermTier } from "../acc/levels";
import { memberEffective } from "../acc/effective";
import type { Member, PermRow, Role } from "../acc/types";
import type { ImpactReport } from "../request/assess";
import { planDescendantCorrections as correctionsFor, type SubtreeReport } from "../request/subtree";
import type { AddMember, DescendantCorrections, Flag, FolderGrant, PlanContext, PlanResult, RemoveRows, RoleChange } from "./types";

const notVerified = (tier: PermTier) => `the level "${tier}" is not verified for writes yet (V3) — choose another level`;

/** The root grant from an impact report. Never drops an action the role already has without a written approval. */
export function planFolderGrant(impact: ImpactReport): PlanResult<FolderGrant> {
  const p = impact.proposed;
  if (!p) return { ok: false, reason: "already in place" };
  if (!impact.role.active) return { ok: false, reason: `role "${impact.role.name}" was removed from the hub` };
  if (!WRITE_VERIFIED.has(p.tier)) return { ok: false, reason: notVerified(p.tier) };
  const dropped = impact.roleAccess.direct.filter((a) => !p.actions.includes(a));
  const flags: Flag[] = dropped.length ? ["lowers"] : [];
  const folderLabel = impact.folder.path.join(" / ");
  return {
    ok: true,
    plan: {
      action: "folder_grant",
      projectId: impact.project.id,
      projectName: impact.project.name,
      targetKey: `${impact.folder.urn}#${p.roleId}`, // per role: a grant for another role on the same folder is not superseded
      targetLabel: folderLabel,
      folderUrn: impact.folder.urn,
      roleId: p.roleId,
      roleName: impact.role.name,
      tier: p.tier,
      actions: p.actions,
      op: p.op,
      before: { direct: impact.roleAccess.direct, inherited: impact.roleAccess.inherited },
      coveredCount: impact.sharers.length + (impact.requester?.coveredByRole ? 1 : 0),
      gainCount: impact.sharers.filter((s) => s.gains === "yes").length,
      holderIds: impact.roleHolderIds,
      approvalKind: dropped.length ? "written" : "confirm",
      writtenPhrase: dropped.length ? `REDUCE ${impact.folder.displayName}` : null,
      reversible: "yes",
      reversibleWhy: p.op === "create" ? "the new role row can be removed (V5)" : "the role row can be set back to its previous actions",
      flags,
    },
  };
}

/** One batch for the descendants that lack part of the requested access. Broader folders are never touched. */
export function planDescendantCorrections(
  report: SubtreeReport,
  role: Role,
  tier: PermTier,
  ctx: PlanContext & { folderUrn: string; folderLabel: string; holderIds?: string[] },
): PlanResult<DescendantCorrections> {
  if (!WRITE_VERIFIED.has(tier)) return { ok: false, reason: notVerified(tier) };
  const fixes = correctionsFor(report, tier);
  if (!fixes.length) return { ok: false, reason: "nothing to correct" };
  const byUrn = new Map(report.descendants.insufficient.map((f) => [f.urn, f]));
  return {
    ok: true,
    plan: {
      action: "descendant_corrections",
      ...ctx,
      targetKey: `${ctx.folderUrn}#descendants#${role.id}`,
      targetLabel: `${ctx.folderLabel} (descendants)`,
      roleId: role.id,
      roleName: role.name,
      tier,
      rows: fixes.map((f) => ({ ...f, before: { direct: byUrn.get(f.urn)?.direct ?? [], inherited: byUrn.get(f.urn)?.inherited ?? [] } })),
      approvalKind: "confirm",
      writtenPhrase: null,
      reversible: "yes",
      reversibleWhy: "each corrected row can be set back to its previous actions",
      flags: [],
    },
  };
}

const R3_DEFAULT = [
  { key: "projectAdministration", access: "none" },
  { key: "docs", access: "member" },
];

/** Add a person at project level only (R3). Docs by default; Build or others only when named. */
export function planAddMember(
  input: { email: string; roleId: string; companyId?: string | null; companyName?: string | null; products?: string[] },
  existing: Member[],
  roles: Role[],
  ctx: PlanContext,
): PlanResult<AddMember> {
  const email = input.email.trim().toLowerCase();
  if (existing.some((m) => m.email === email && m.status !== "deleted")) return { ok: false, reason: `${email} is already a member — use a role change instead` };
  const role = roles.find((r) => r.id === input.roleId);
  if (!role) return { ok: false, reason: `unknown role ${input.roleId}` };
  if (!role.active) return { ok: false, reason: `role "${role.name}" was removed from the hub` };
  const products = [...R3_DEFAULT];
  for (const key of input.products ?? []) if (!products.some((p) => p.key === key)) products.push({ key, access: "member" });
  return {
    ok: true,
    plan: {
      action: "add_member",
      ...ctx,
      targetKey: email,
      targetLabel: `${email} · ${input.companyName ?? "no company"}`,
      email,
      roleId: role.id,
      roleName: role.name,
      companyId: input.companyId ?? null,
      companyName: input.companyName ?? null,
      products,
      approvalKind: "confirm",
      writtenPhrase: null,
      reversible: "no",
      reversibleWhy: "Autodesk sends an invitation email that cannot be recalled; removing the person later is a separate action",
      flags: ["sends_invitation"],
    },
  };
}

/** Add a role, or replace all roles (only once replace behaviour is verified, V4). */
export function planRoleChange(m: Member, roleId: string, mode: "add" | "replace", roles: Role[], replaceVerified: boolean, ctx: PlanContext): PlanResult<RoleChange> {
  if (mode === "replace" && !replaceVerified) return { ok: false, reason: "replacing roles is not verified yet (V4) — only 'add' is available" };
  const role = roles.find((r) => r.id === roleId);
  if (!role) return { ok: false, reason: `unknown role ${roleId}` };
  if (!role.active) return { ok: false, reason: `role "${role.name}" was removed from the hub` };
  if (mode === "add" && m.roleIds.includes(roleId)) return { ok: false, reason: `${m.name} already holds ${role.name}` };
  const nameOf = (id: string) => roles.find((r) => r.id === id)?.name ?? id;
  const after = mode === "add" ? [...m.roleIds, roleId] : [roleId];
  const removedIds = m.roleIds.filter((id) => !after.includes(id));
  const flags: Flag[] = [];
  if (removedIds.length) flags.push("removes_role");
  if (after.length > 1) flags.push("multiple_roles");
  return {
    ok: true,
    plan: {
      action: "change_role",
      ...ctx,
      targetKey: m.id,
      targetLabel: `${m.name} <${m.email}>`,
      userId: m.id,
      email: m.email,
      name: m.name,
      mode,
      before: { roleIds: m.roleIds, roleNames: m.roleIds.map(nameOf) },
      after: { roleIds: after, roleNames: after.map(nameOf) },
      approvalKind: removedIds.length ? "written" : "confirm",
      writtenPhrase: removedIds.length ? `REPLACE ROLE ${removedIds.map(nameOf).join(", ")}` : null,
      reversible: "yes",
      reversibleWhy: "the previous roles can be set back",
      flags,
    },
  };
}

/** Remove person/company rows (not role-based). Deletion → written approval; says who would lose access. */
export function planRemoveSubjectRows(rows: PermRow[], members: Member[], ctx: PlanContext & { folderUrn: string; folderLabel: string }): PlanResult<RemoveRows> {
  const targets = rows.filter((r) => r.subjectType !== "ROLE" && r.direct.length > 0);
  if (!targets.length) return { ok: false, reason: "no person or company rows to remove" };
  const affected = (r: PermRow) =>
    r.subjectType === "USER"
      ? members.filter((m) => (r.email && m.email === r.email) || m.id === r.subjectId)
      : members.filter((m) => m.companyId === r.subjectId);
  const loses = (r: PermRow) =>
    affected(r).some((m) => {
      const withRow = memberEffective(m, rows).actions;
      const without = memberEffective(m, rows.filter((x) => x !== r)).actions;
      return rankOf(tierOf(without)) < rankOf(tierOf(withRow)) || compareAccess(without, tierOf(withRow) ?? "View Only") === "insufficient";
    });
  const out = targets.map((r) => ({ subjectId: r.subjectId, subjectType: r.subjectType as "USER" | "COMPANY", name: r.name, email: r.email, before: r.direct, losesAccess: loses(r) }));
  return {
    ok: true,
    plan: {
      action: "remove_subject_rows",
      ...ctx,
      targetKey: `${ctx.folderUrn}#subjects`,
      targetLabel: ctx.folderLabel,
      folderUrn: ctx.folderUrn,
      rows: out,
      approvalKind: "written",
      writtenPhrase: `DELETE ${out.length} ROWS`,
      reversible: "no",
      reversibleWhy: "the assistant never creates person or company rows (role-only rule); re-create them in ACC by hand if needed",
      flags: out.some((r) => r.losesAccess) ? ["loses_access"] : [],
    },
  };
}

