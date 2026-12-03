import { writesEnabled } from "../config";
import type { WriteOutcome } from "../aps/client";
import type { AccRead, AccWrite, Member, PermRow } from "../acc/types";
import type { History, ProposalStatus, RowOutcome } from "../store/history";
import { renderSubtree, verifySubtree, type SubtreeReport } from "../request/subtree";
import { previewHash } from "./preview";
import type { AddMember, DescendantCorrections, FolderGrant, Plan, RemoveRows, RevertPlan, RoleChange } from "./types";

export interface ApplyDeps {
  acc: AccRead;
  write: AccWrite;
  history: History;
  actorEmail: string;
}

export interface ApplyOutcome {
  status: ProposalStatus | "refused";
  message: string;
  rows: { key: string; outcome: RowOutcome; note: string }[];
  /** The subfolder check after a folder change, as data (the window draws it; the message has it as text). */
  subtree?: SubtreeReport;
}

const sameSet = (a: string[], b: string[]) => {
  const x = new Set(a);
  const y = new Set(b);
  return x.size === y.size && [...x].every((v) => y.has(v));
};
const list = (a: string[]) => (a.length ? a.join(", ") : "none");
const roleRow = (perms: PermRow[], roleId: string) => perms.find((p) => p.subjectType === "ROLE" && p.subjectId === roleId);

type Row = { key: string; request: unknown; appliedState: unknown; run: () => Promise<WriteOutcome<unknown>>; landed: () => Promise<boolean>; note?: string };

/** A proposal is applied within a day of its preview, or proposed again (the world moves on). */
export const PROPOSAL_MAX_AGE_MS = 24 * 3600_000;

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * Apply one approved proposal. Order is fixed: writes enabled → not expired → claim the single-use
 * approval → payload still matches the approved hash → actor still project admin → live state (and
 * the role's members) still match the preview → write each row → settle uncertain rows by reading
 * (never resend) → record → verify. Every refusal is written to the decision log, and the proposal
 * never stays in "applying".
 */
export async function applyProposal(deps: ApplyDeps, id: string): Promise<ApplyOutcome> {
  const refuse = (message: string): ApplyOutcome => ({ status: "refused", message, rows: [] });
  if (!writesEnabled()) return refuse("ACC writes are disabled until the Write-Enable Checklist passes (ACC_MCP_WRITES is not set). Nothing applied.");
  const p = await deps.history.getProposal(id);
  if (!p) return refuse(`No proposal ${id}.`);
  const plan = p.payload as Plan;

  const refuseLogged = async (message: string, finishAs: ProposalStatus | null = "refused"): Promise<ApplyOutcome> => {
    if (finishAs) await deps.history.finish(id, finishAs);
    await deps.history.logDecision({
      proposalId: id,
      actorEmail: deps.actorEmail,
      projectId: p.projectId,
      requestText: p.requestText,
      subjectEmail: null,
      outcome: "refused",
      chosen: { action: p.action, targetKey: p.targetKey, reason: message.split("\n")[0] },
    });
    return refuse(message);
  };

  if (Date.now() - p.createdAt.getTime() > PROPOSAL_MAX_AGE_MS) return refuseLogged("This proposal expired (older than 24 hours) — nothing applied. Propose again to see the current state.");
  if (!(await deps.history.claimForApply(id))) return refuseLogged("Approval already used or missing — nothing applied. Propose again if needed.", null);
  if (previewHash(plan) !== p.previewHash) return refuseLogged("The stored proposal no longer matches the preview that was approved — nothing applied.");

  const members = await deps.acc.listProjectMembers(p.projectId);
  if (!members.some((m) => m.email === deps.actorEmail.toLowerCase() && m.projectAdmin && m.status === "active")) {
    return refuseLogged(`You are no longer project admin on ${plan.projectName} — nothing applied.`);
  }

  const drift = await checkDrift(deps.acc, plan, p.beforeState, members);
  if (drift.length) {
    return refuseLogged([`ACC changed since the preview — nothing applied. Propose again to see the new state:`, ...drift.map((d) => `  - ${d}`)].join("\n"), "superseded");
  }

  const rows = buildRows(deps, plan);
  const report: ApplyOutcome["rows"] = [];
  let status: ProposalStatus = "failed";
  try {
    for (const r of rows) report.push(await applyRow(deps, id, plan, r));
  } finally {
    // Always leave "applying", even if a row or the history write threw.
    const ok = report.filter((r) => r.outcome === "succeeded" || r.outcome === "settled_succeeded").length;
    status = ok === rows.length ? "applied" : ok === 0 ? "failed" : "partial";
    await deps.history.finish(id, status);
    await deps.history.logDecision({
      proposalId: id,
      actorEmail: deps.actorEmail,
      projectId: p.projectId,
      requestText: p.requestText,
      subjectEmail: plan.action === "add_member" || plan.action === "change_role" ? plan.email : null,
      outcome: status,
      chosen: { action: plan.action, targetKey: plan.targetKey },
    });
  }

  let subtree: SubtreeReport | undefined;
  const lines = [`${status.toUpperCase()} · ${p.preview.split("\n")[0]}`, ...report.map((r) => `  - ${r.key}: ${r.outcome}${r.note ? ` — ${r.note}` : ""}`)];
  if (report.some((r) => r.outcome === "uncertain")) lines.push("  Uncertain rows: run verify_subtree (or open ACC) before proposing again — do not resend.");
  if ((plan.action === "folder_grant" || plan.action === "descendant_corrections") && status !== "failed") {
    try {
      const root = await deps.acc.getFolder(plan.projectId, plan.folderUrn);
      const sub = await verifySubtree(deps.acc, plan.projectId, root, plan.roleId, plan.tier);
      subtree = sub;
      lines.push("", renderSubtree(sub, plan.roleName, plan.tier));
    } catch (e) {
      lines.push("", `Subtree check unavailable (${errMsg(e)}) — the change above stands; run verify_subtree to check the descendants.`);
    }
  }
  return { status, message: lines.join("\n"), rows: report, ...(subtree ? { subtree } : {}) };
}

/** One row: send once, confirm by reading, settle uncertainty by reading. A failed read is "uncertain", never a guess. */
async function applyRow(deps: ApplyDeps, id: string, plan: Plan, r: Row): Promise<ApplyOutcome["rows"][number]> {
  const read = async (): Promise<boolean | Error> => {
    try {
      return await r.landed();
    } catch (e) {
      return e instanceof Error ? e : new Error(String(e));
    }
  };
  let out: WriteOutcome<unknown>;
  try {
    out = await r.run();
  } catch (e) {
    out = { kind: "uncertain", reason: `the call did not complete (${errMsg(e)})` };
  }
  let outcome: RowOutcome;
  let note = "";
  if (out.kind === "error") {
    outcome = "failed";
    note =
      out.error.status === 403
        ? `${out.error.message} (not project admin, or the login lacks the scope)`
        : out.error.errorCode === "ERR_PERMISSION_RESOURCE_NOT_EXIST_OR_NOT_ACTIVE"
          ? `${out.error.message} — the role is not active in this project (ACC only accepts roles that are part of the project)`
          : out.error.message;
  } else {
    const seen = await read();
    if (seen instanceof Error) {
      outcome = "uncertain";
      note = `${out.kind === "ok" ? "ACC accepted the call" : out.reason}, but could not confirm by reading ACC (${seen.message})`;
    } else if (out.kind === "ok") {
      // An accepted call that did not change ACC is a failure, not a success.
      outcome = seen ? "succeeded" : "failed";
      if (!seen) note = "ACC accepted the call but the change is not visible";
    } else {
      outcome = seen ? "settled_succeeded" : "settled_failed";
      note = `${out.reason}; settled by reading ACC`;
      if (plan.action === "add_member" && seen) note += " — the invitation may already have been sent";
    }
  }
  if (r.note && (outcome === "succeeded" || outcome === "settled_succeeded")) note = note ? `${note}; ${r.note}` : r.note;
  await deps.history.recordRow({
    proposalId: id,
    rowKey: r.key,
    request: r.request,
    outcome,
    appliedState: r.appliedState,
    response: out.kind === "ok" ? out.body : out.kind === "error" ? out.error.body : out.reason,
  });
  return { key: r.key, outcome, note };
}

/** The role's live holders must be the ones the preview counted, or the grant reaches people the approver did not see. */
function holderDrift(plan: { holderIds?: string[]; roleId: string; roleName: string }, members: Member[]): string[] {
  const was = plan.holderIds;
  if (!was) return [];
  const now = members.filter((m) => m.roleIds.includes(plan.roleId) && m.status !== "deleted").map((m) => m.id);
  if (sameSet(was, now)) return [];
  const added = now.filter((x) => !was.includes(x)).length;
  const removed = was.filter((x) => !now.includes(x)).length;
  return [`members of ${plan.roleName} changed since the preview (${added} added, ${removed} removed)`];
}

/** Compare live ACC with the state the preview was built from. Empty = unchanged. */
async function checkDrift(acc: AccRead, plan: Plan, before: unknown, members: Member[]): Promise<string[]> {
  const b = before as Record<string, unknown>;
  switch (plan.action) {
    case "folder_grant": {
      const r = roleRow(await acc.getFolderPermissions(plan.projectId, plan.folderUrn), plan.roleId);
      const was = { direct: (b.direct as string[]) ?? [], inherited: (b.inherited as string[]) ?? [] };
      const now = { direct: r?.direct ?? [], inherited: r?.inherited ?? [] };
      const rowDrift = sameSet(was.direct, now.direct) && sameSet(was.inherited, now.inherited)
        ? []
        : [`${plan.roleName} on ${plan.targetLabel}: was direct ${list(was.direct)} / inherited ${list(was.inherited)}, now direct ${list(now.direct)} / inherited ${list(now.inherited)}`];
      return [...holderDrift(plan, members), ...rowDrift];
    }
    case "descendant_corrections": {
      const out: string[] = holderDrift(plan, members);
      for (const row of (b.rows as { urn: string; direct: string[]; inherited: string[] }[]) ?? []) {
        const r = roleRow(await acc.getFolderPermissions(plan.projectId, row.urn), plan.roleId);
        if (!sameSet(row.direct, r?.direct ?? []) || !sameSet(row.inherited, r?.inherited ?? [])) out.push(`${plan.rows.find((x) => x.urn === row.urn)?.path ?? row.urn}: ${plan.roleName} changed`);
      }
      return out;
    }
    case "change_role": {
      const m = members.find((x) => x.id === plan.userId);
      if (!m) return [`${plan.name} is no longer a project member`];
      return sameSet(m.roleIds, (b.roleIds as string[]) ?? []) && (m.companyId ?? null) === ((b.companyId as string | null) ?? null) ? [] : [`${plan.name}'s roles or company changed`];
    }
    case "add_member":
      return members.some((m) => m.email === plan.email && m.status !== "deleted") ? [`${plan.email} is already a member now`] : [];
    case "remove_subject_rows": {
      const perms = await acc.getFolderPermissions(plan.projectId, plan.folderUrn);
      return ((b.rows as { subjectId: string; direct: string[] }[]) ?? [])
        .filter((row) => !sameSet(row.direct, perms.find((p) => p.subjectId === row.subjectId)?.direct ?? []))
        .map((row) => `row ${row.subjectId} changed`);
    }
    case "revert": {
      const out: string[] = [];
      for (const r of (plan as RevertPlan).rows) {
        if (r.kind === "roles_restore") {
          const m = members.find((x) => x.id === r.userId);
          if (!m || !sameSet(m.roleIds, r.current)) out.push(`${r.label}: changed since the revert was proposed`);
        } else if (!sameSet(roleRow(await acc.getFolderPermissions(plan.projectId, r.folderUrn), r.roleId)?.direct ?? [], r.current)) {
          out.push(`${r.label}: changed since the revert was proposed`);
        }
      }
      return out;
    }
    default:
      return ["unknown proposal type"];
  }
}

function buildRows(deps: ApplyDeps, plan: Plan): Row[] {
  const { acc, write } = deps;
  const permRow = (folderUrn: string, roleId: string, actions: string[], op: "create" | "update", key: string): Row => ({
    key,
    request: { folderUrn, roleId, actions, op },
    appliedState: { folderUrn, roleId, direct: actions },
    run: () => write.setRolePermission(plan.projectId, folderUrn, { roleId, actions, op }),
    landed: async () => sameSet(roleRow(await acc.getFolderPermissions(plan.projectId, folderUrn), roleId)?.direct ?? [], actions),
  });
  switch (plan.action) {
    case "folder_grant": {
      const g = plan as FolderGrant;
      return [permRow(g.folderUrn, g.roleId, g.actions, g.op, `${g.roleName} @ ${g.targetLabel}`)];
    }
    case "descendant_corrections": {
      const c = plan as DescendantCorrections;
      return c.rows.map((r) => permRow(r.urn, c.roleId, r.actions, r.op, `${c.roleName} @ ${r.path}`));
    }
    case "change_role": {
      const c = plan as RoleChange;
      return [
        {
          key: `${c.name} roles`,
          request: { roleIds: c.after.roleIds },
          appliedState: { userId: c.userId, roleIds: c.after.roleIds },
          run: () => write.patchMember(plan.projectId, c.userId, { roleIds: c.after.roleIds }),
          landed: async () => sameSet((await acc.listProjectMembers(plan.projectId)).find((m) => m.id === c.userId)?.roleIds ?? [], c.after.roleIds),
        },
      ];
    }
    case "add_member": {
      const a = plan as AddMember;
      return [
        {
          key: a.email,
          request: { email: a.email, roleIds: [a.roleId], companyId: a.companyId, products: a.products },
          appliedState: { email: a.email, roleIds: [a.roleId] },
          run: () => write.addMember(plan.projectId, { email: a.email, roleIds: [a.roleId], companyId: a.companyId, products: a.products }),
          landed: async () => (await acc.listProjectMembers(plan.projectId)).some((m) => m.email === a.email && m.status !== "deleted"),
        },
      ];
    }
    case "revert": {
      const rv = plan as RevertPlan;
      return rv.rows.map((r): Row => {
        if (r.kind === "perm_delete")
          return {
            key: r.label,
            request: { delete: { folderUrn: r.folderUrn, roleId: r.roleId } },
            appliedState: { folderUrn: r.folderUrn, roleId: r.roleId, direct: [] },
            run: () => write.deleteSubject(plan.projectId, r.folderUrn, { subjectId: r.roleId, subjectType: "ROLE" }),
            landed: async () => !(roleRow(await acc.getFolderPermissions(plan.projectId, r.folderUrn), r.roleId)?.direct.length ?? 0),
          };
        if (r.kind === "perm_restore") return permRow(r.folderUrn, r.roleId, r.restoreDirect, "update", r.label);
        return {
          key: r.label,
          request: { roleIds: r.restoreRoleIds },
          appliedState: { userId: r.userId, roleIds: r.restoreRoleIds },
          run: () => write.patchMember(plan.projectId, r.userId, { roleIds: r.restoreRoleIds }),
          landed: async () => sameSet((await acc.listProjectMembers(plan.projectId)).find((m) => m.id === r.userId)?.roleIds ?? [], r.restoreRoleIds),
        };
      });
    }
    case "remove_subject_rows": {
      const rr = plan as RemoveRows;
      return rr.rows.map((r) => ({
        key: `${r.subjectType} ${r.name}`,
        request: { subjectId: r.subjectId, subjectType: r.subjectType },
        appliedState: { folderUrn: rr.folderUrn, subjectId: r.subjectId, subjectType: r.subjectType, removedDirect: r.before },
        run: () => write.deleteSubject(plan.projectId, rr.folderUrn, { subjectId: r.subjectId, subjectType: r.subjectType }),
        landed: async () => !((await acc.getFolderPermissions(plan.projectId, rr.folderUrn)).find((p) => p.subjectId === r.subjectId)?.direct.length ?? 0),
      }));
    }
  }
}
