import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { AccDeps } from "../deps";
import { roleReplaceVerified } from "../config";
import { missingScopes } from "../aps/scopes";
import { parseAccLink } from "../acc/link";
import { resolveRole } from "../acc/resolve";
import type { Member } from "../acc/types";
import { normalizeName, tokens } from "../index/normalize";
import { assessFolderRequest } from "../request/assess";
import { verifySubtree } from "../request/subtree";
import { planAddMember, planDescendantCorrections, planFolderGrant, planRemoveSubjectRows, planRoleChange } from "../changes/plan";
import { previewHash, renderPreview } from "../changes/preview";
import { planRevert } from "../changes/revert";
import type { Plan } from "../changes/types";
import { text } from "../text";
import { crawlSubtree } from "../graph/baseline";
import { crawlDates, sensitiveWord, syncedLabel } from "../request/reach";
import { assessInputShape, renderAskOrStop } from "./assess";
import { loadReach, reachLine, reachLineFrom, type LoadedReach } from "./reach";
import { addedReach } from "../request/reachDiff";
import { rankOf, type PermTier } from "../acc/levels";
import { usualLevel, usualLevelText } from "../roles/model";
import { resolveProject } from "./project";
import { progressFor } from "./progress";

export const NEXT_STEP = "Not applied. Show this preview to the user. Only if they approve, call request_apply with this proposal id.";

/** Find one live member by email or by every word of the name; ask on several, stop on none. */
function findMember(members: Member[], who: string): { ok: true; member: Member } | { ok: false; message: string } {
  const q = who.trim();
  const live = members.filter((m) => m.status !== "deleted");
  const words = tokens(q);
  const hits = q.includes("@") ? live.filter((m) => m.email === q.toLowerCase()) : live.filter((m) => words.every((w) => normalizeName(`${m.name} ${m.email}`).includes(w)));
  if (hits.length === 1) return { ok: true, member: hits[0] };
  if (hits.length > 1) return { ok: false, message: [`Question: "${q}" matches ${hits.length} members — which one?`, ...hits.map((m, i) => `${i + 1}. ${m.name} <${m.email}>`)].join("\n") };
  return { ok: false, message: `Stopped: "${q}" is not among the ${live.length} live members of this project.` };
}

export function registerProposeTools(server: McpServer, deps: AccDeps): void {
  async function save(plan: Plan, before: unknown, requestText: string | undefined, warnings: string[], notes: string[] = []) {
    if (notes.length) plan.notes = notes;
    const hash = previewHash(plan);
    const id = await deps.history.saveProposal({
      action: plan.action,
      projectId: plan.projectId,
      targetKey: plan.targetKey,
      actorEmail: deps.actorEmail,
      requestText: requestText ?? "",
      payload: plan,
      preview: renderPreview(plan, { hash }),
      previewHash: hash,
      approvalKind: plan.approvalKind,
      writtenPhrase: plan.writtenPhrase,
      beforeState: before,
    });
    await deps.history.supersedeOthers(id);
    return text([...warnings, renderPreview(plan, { id, hash }), "", NEXT_STEP].join("\n"));
  }

  const adminWarning = (isAdmin: boolean, projectName: string) => (isAdmin ? [] : [`! You are not project admin on ${projectName} — applying will fail.`]);
  const memberScopeWarning = async () =>
    missingScopes(await deps.tokenScopes(), "members.write").length
      ? ["! Your Autodesk login lacks account:write — applying member changes will fail until you sign in again with it (V1)."]
      : [];
  /** A grant on a folder reaches everything below it: flag sensitive-looking names on the folder and, from the crawl, below it. */
  async function sensitiveFolderLines(report: { folder: { urn: string; path: string[] }; role: { name: string }; project: { id: string; name: string }; requestedTier: string }): Promise<string[]> {
    const name = report.folder.path.at(-1) ?? "";
    const out: string[] = [];
    const word = sensitiveWord(name);
    if (word) out.push(`! ${name} looks sensitive by its name [${word}]: everyone who has ${report.role.name} in ${report.project.name} gets ${report.requestedTier} there.`);
    try {
      const folders = await deps.index.crawlFolders(report.project.id);
      const sub = crawlSubtree(folders, report.folder.urn);
      if (!sub.root) {
        // Not crawled (created since, or never listed): say it is unknown — silence would read as "checked, none".
        const synced = syncedLabel(crawlDates(folders));
        out.push(`Sensitive-looking folders below: unknown — this folder is not in the Dashboard crawl (${synced}).`);
      } else {
        const below = sub.descendants.filter((f) => sensitiveWord(f.name));
        if (below.length) {
          const more = below.length > 5 ? `, … ${below.length - 5} more` : "";
          out.push(`! ${below.length} folder${below.length === 1 ? "" : "s"} below look${below.length === 1 ? "s" : ""} sensitive by name (Dashboard crawl, ${syncedLabel({ syncedFrom: sub.syncedFrom, syncedTo: sub.syncedTo })}): ${below.slice(0, 5).map((f) => f.name).join(", ")}${more} — ${report.role.name} gets at least ${report.requestedTier} there too.`);
        }
      }
    } catch (e) {
      out.push(`Sensitive-looking folders below: unknown (the Dashboard crawl could not be read: ${e instanceof Error ? e.message : e}).`);
    }
    return out;
  }
  /** A grant above the level this role usually has on folders with this name (folder crawl) is flagged. */
  async function usualLevelLines(report: { folder: { path: string[] }; role: { name: string }; requestedTier: PermTier }): Promise<string[]> {
    const name = report.folder.path.at(-1) ?? "";
    const model = (await deps.roleKnowledge().catch(() => null))?.model;
    const u = model ? usualLevel(model, report.role.name, name) : null;
    if (!u || rankOf(u.tier as PermTier) < 0 || rankOf(report.requestedTier) <= rankOf(u.tier as PermTier)) return [];
    return [`! More than usual: ${usualLevelText(model, report.role.name, name)}; this grants ${report.requestedTier}.`];
  }
  /** What a role adds beyond the member's current roles (folder crawl, dated); null when they have none. */
  async function addedReachLine(projectId: string, role: { id: string; name: string }, member: Member, roles: { id: string; name: string }[], loaded: LoadedReach): Promise<string | null> {
    const current = member.roleIds.filter((id) => id !== role.id);
    if (!current.length) return null;
    const unknown = (why: string) => `What ${role.name} adds beyond ${member.email}'s current roles is unknown: ${why}.`;
    if (!loaded.ok) return unknown(`the Dashboard crawl could not be read (${loaded.error})`);
    try {
      const cur = await Promise.all(current.map((id) => deps.index.crawlRolePerms(projectId, id)));
      // Folders the live check read and found the new role no longer reaches are not "added" (same slip, same truth).
      const drop = new Set([...(loaded.live ?? [])].filter(([, l]) => l.kind === "none").map(([urn]) => urn));
      const d = addedReach(loaded.folders, loaded.perms, cur, drop);
      if (!d.newRows) return unknown(`${role.name} has no folder rows in the Dashboard crawl`);
      const name = (id: string) => roles.find((r) => r.id === id)?.name ?? id;
      const counted = current.filter((_, i) => !d.emptyCurrent.includes(i)).map(name);
      const missing = current.filter((_, i) => d.emptyCurrent.includes(i)).map(name);
      const n = (k: number, w: string) => `${k} ${w}${k === 1 ? "" : "s"}`;
      const more = d.sensitive.length > 5 ? `, … ${d.sensitive.length - 5} more` : "";
      const sens = d.sensitive.length ? ` — sensitive-looking among them: ${d.sensitive.slice(0, 5).map((x) => `${x.name} (${x.tier})`).join(", ")}${more}` : "";
      const through = counted.length ? counted.join(", ") : "their current roles";
      const gap = missing.length ? ` (no crawl rows for ${missing.join(", ")} — not counted)` : "";
      return `${d.sensitive.length ? "! " : ""}${member.email} already reaches ${n(d.already, "folder")} through ${through}${gap}; ${role.name} adds ${n(d.added.length, "folder")} and raises the level on ${d.raised.length} (Dashboard crawl, ${syncedLabel(crawlDates(loaded.folders))})${sens}.`;
    } catch (e) {
      return unknown(`the Dashboard crawl could not be read (${e instanceof Error ? e.message : e})`);
    }
  }
  const isAdmin = (members: Member[]) => members.some((m) => m.email === deps.actorEmail.toLowerCase() && m.projectAdmin);

  server.registerTool(
    "propose_folder_grant",
    {
      title: "Propose a role grant on a folder, or a lower level for a role (saves a proposal; does not apply)",
      description: "Plans one role-only folder grant from a request and saves it as a proposal with a server-rendered preview. With exact: true it sets the role's own row to exactly the level, lowering it when the role has more (the user must type a phrase to apply). Nothing is written to ACC; the user must approve the exact preview.",
      inputSchema: {
        ...assessInputShape,
        exact: z.boolean().optional().describe("true to set the role's own row to exactly this level, lowering it if it has more (e.g. Full Control to Edit)"),
      },
    },
    async ({ requestText, ...input }) => {
      const r = await assessFolderRequest(input, deps);
      if (r.kind !== "impact") return text(renderAskOrStop(r));
      const plan = planFolderGrant(r.report);
      if (!plan.ok) {
        if (r.report.lowerBlocked) return text(`Stopped: ${r.report.lowerBlocked}.`);
        return text(
          input.exact && plan.reason === "already in place"
            ? `Nothing to propose: ${r.report.role.name} already has exactly ${r.report.requestedTier} on ${r.report.folder.path.join(" / ")}.`
            : plan.reason === "already in place"
            ? `Nothing to propose: ${r.report.role.name} already has ${r.report.requestedTier} (or more) on ${r.report.folder.path.join(" / ")} — already in place. Run close_request_report to verify the subtree.`
            : `Stopped: ${plan.reason}`,
        );
      }
      const before = { folderUrn: r.report.folder.urn, roleId: r.report.role.id, direct: r.report.roleAccess.direct, inherited: r.report.roleAccess.inherited };
      const warnings = adminWarning(r.report.actorIsAdmin, r.report.project.name);
      // Live finding (2026-11-30): ACC rejected a grant to a role nobody in the project held
      // (ERR_PERMISSION_RESOURCE_NOT_EXIST_OR_NOT_ACTIVE). A role with a row already on the folder is fine.
      const unused = !r.report.sharers.length && !r.report.requester?.coveredByRole && !r.report.roleAccess.direct.length && !r.report.roleAccess.inherited.length;
      // On the approved preview (the slip shows it), with what the grant also brings.
      const notes = unused ? [`! ${r.report.role.name} has no members in ${r.report.project.name} and no row on this folder — ACC may reject it as not active in the project. Prefer a role people in this project hold.`] : [];
      // Lowering: what goes down with it, and what does not, on the approved preview.
      if (plan.plan.flags.includes("lowers")) notes.push(`! Lowers ${r.report.role.name} here from ${r.report.roleAccess.effectiveTier ?? "its current level"} to ${r.report.requestedTier}. Subfolders that inherit from this folder go down with it; a subfolder with its own row for ${r.report.role.name} keeps that row (check with verify_subtree).`);
      return save(plan.plan, before, requestText, warnings, [...notes, ...(await sensitiveFolderLines(r.report)), ...(await usualLevelLines(r.report))]);
    },
  );

  server.registerTool(
    "propose_descendant_corrections",
    {
      title: "Propose one batch of corrections for descendants that lack the access (does not apply)",
      description: "Verifies the subtree live and proposes one batch only for folders that lack part of the requested level. Broader access is never touched. Nothing is written.",
      inputSchema: assessInputShape,
    },
    async ({ requestText, ...input }, extra) => {
      const r = await assessFolderRequest(input, deps);
      if (r.kind !== "impact") return text(renderAskOrStop(r));
      const walk = progressFor(extra, deps);
      const sub = await verifySubtree(deps.acc, r.report.project.id, r.report.folder, r.report.role.id, r.report.requestedTier, { onProgress: walk.onProgress, signal: walk.signal }).finally(walk.done);
      const plan = planDescendantCorrections(sub, r.report.role, r.report.requestedTier, {
        projectId: r.report.project.id,
        projectName: r.report.project.name,
        folderUrn: r.report.folder.urn,
        folderLabel: r.report.folder.path.join(" / "),
        holderIds: r.report.roleHolderIds,
      });
      if (!plan.ok) return text(`Nothing to propose: ${plan.reason} (${sub.descendants.verified} of ${sub.descendants.discovered} descendants verified).`);
      const before = { rows: plan.plan.rows.map((x) => ({ urn: x.urn, roleId: r.report.role.id, direct: x.before.direct, inherited: x.before.inherited })) };
      return save(plan.plan, before, requestText, adminWarning(r.report.actorIsAdmin, r.report.project.name));
    },
  );

  server.registerTool(
    "propose_role_change",
    {
      title: "Propose a project role change for a member (does not apply)",
      description: "mode 'add' keeps existing roles (more than one role is a review flag); 'replace' is offered only once verified. Nothing is written.",
      inputSchema: {
        project: z.string().min(2),
        person: z.string().min(2).describe("Name or email of a current project member"),
        role: z.string().min(2),
        mode: z.enum(["add", "replace"]),
        requestText: z.string().optional(),
      },
    },
    async ({ project, person, role, mode, requestText }) => {
      const p = await resolveProject(project, deps);
      if (!p.ok) return text(p.message);
      const [info, members, roles] = await Promise.all([deps.acc.getProject(p.projectId), deps.acc.listProjectMembers(p.projectId), deps.acc.listProjectRoles(p.projectId)]);
      const who = findMember(members, person);
      if (!who.ok) return text(who.message);
      const rr = resolveRole(role, roles);
      if (!rr.ok) return text(rr.candidates.length ? [`Question: ${rr.reason} — which one?`, ...rr.candidates.map((c, i) => `${i + 1}. ${c.name}`)].join("\n") : `Stopped: ${rr.reason}`);
      const plan = planRoleChange(who.member, rr.role.id, mode, roles, roleReplaceVerified(), { projectId: p.projectId, projectName: info.name });
      if (!plan.ok) return text(`Stopped: ${plan.reason}`);
      const warnings = [...(await memberScopeWarning()), ...adminWarning(isAdmin(members), info.name)];
      // The crawl is read once for both notes; the live check of sensitive folders feeds both.
      const loaded = await loadReach(deps, p.projectId, rr.role);
      const notes = [reachLineFrom(loaded, info.name, rr.role.name, who.member.email)];
      // A second role: what it adds beyond what their current roles already open.
      if (mode === "add") {
        const extra = await addedReachLine(p.projectId, rr.role, who.member, roles, loaded);
        if (extra) notes.push(extra);
      }
      return save(plan.plan, { userId: who.member.id, roleIds: who.member.roleIds, companyId: who.member.companyId }, requestText, warnings, notes);
    },
  );

  server.registerTool(
    "propose_add_member",
    {
      title: "Propose adding a person to a project (does not apply)",
      description: "Project level only. Docs by default; Build or other products only when named. Autodesk sends an invitation email once applied, which cannot be recalled. Nothing is written.",
      inputSchema: {
        project: z.string().min(2),
        email: z.string().email(),
        role: z.string().min(2),
        company: z.string().optional(),
        // VERIFY: product keys per the ACC Admin users API; Docs is always included, project administration never.
        products: z.array(z.enum(["build", "cost", "designCollaboration", "modelCoordination", "insight", "takeoff", "autoSpecs"])).optional().describe("Extra products beyond Docs, e.g. ['build']"),
        requestText: z.string().optional(),
      },
    },
    async ({ project, email, role, company, products, requestText }) => {
      const p = await resolveProject(project, deps);
      if (!p.ok) return text(p.message);
      const [info, members, roles] = await Promise.all([deps.acc.getProject(p.projectId), deps.acc.listProjectMembers(p.projectId), deps.acc.listProjectRoles(p.projectId)]);
      const rr = resolveRole(role, roles);
      if (!rr.ok) return text(rr.candidates.length ? [`Question: ${rr.reason} — which one?`, ...rr.candidates.map((c, i) => `${i + 1}. ${c.name}`)].join("\n") : `Stopped: ${rr.reason}`);
      let companyId: string | null = null;
      let companyName: string | null = null;
      if (company) {
        const companies = await deps.acc.listProjectCompanies(p.projectId);
        // An exact name first ("Hermosillo" is not a question when "Hermosillo Diseño" also exists).
        const exact = companies.filter((c) => normalizeName(c.name) === normalizeName(company));
        const hits = exact.length ? exact : companies.filter((c) => tokens(company).every((w) => normalizeName(c.name).includes(w)));
        if (hits.length !== 1) return text(hits.length ? [`Question: "${company}" matches ${hits.length} companies — which one?`, ...hits.map((c, i) => `${i + 1}. ${c.name}`)].join("\n") : `Stopped: no project company named like "${company}".`);
        companyId = hits[0].id;
        companyName = hits[0].name;
      }
      const plan = planAddMember({ email, roleId: rr.role.id, companyId, companyName, products }, members, roles, { projectId: p.projectId, projectName: info.name });
      if (!plan.ok) return text(`Stopped: ${plan.reason}`);
      const warnings = [...(await memberScopeWarning()), ...adminWarning(isAdmin(members), info.name)];
      const notes = [await reachLine(deps, p.projectId, info.name, rr.role, plan.plan.email)];
      // A role nobody here holds is often the wrong pick (a similar name, a hub-only role).
      if (!members.some((m) => m.status !== "deleted" && m.roleIds.includes(rr.role.id))) notes.push(`Nobody in ${info.name} holds ${rr.role.name} today — check it is the intended role.`);
      return save(plan.plan, { email: plan.plan.email, present: false }, requestText, warnings, notes);
    },
  );

  server.registerTool(
    "propose_revert",
    {
      title: "Propose undoing an applied proposal (does not apply)",
      description:
        "Builds a revert of an applied proposal: only rows that succeeded and still look exactly as they were left; anything changed since is named and left alone. Always needs the user's written approval. Nothing is written.",
      inputSchema: { proposalId: z.string().uuid(), requestText: z.string().optional() },
    },
    async ({ proposalId, requestText }) => {
      const p = await deps.history.getProposal(proposalId);
      if (!p) return text(`Stopped: no proposal ${proposalId}.`);
      const rows = await deps.history.rows(proposalId);
      const folders = [...new Set(rows.map((r) => (r.appliedState as { folderUrn?: string } | null)?.folderUrn).filter((u): u is string => Boolean(u)))];
      const perms = new Map(await Promise.all(folders.map(async (f) => [f, await deps.acc.getFolderPermissions(p.projectId, f)] as const)));
      const members = rows.some((r) => (r.appliedState as { userId?: string } | null)?.userId) ? await deps.acc.listProjectMembers(p.projectId) : [];
      const plan = planRevert(p, rows, { perms, members });
      if (!plan.ok) return text(`Stopped: ${plan.reason}`);
      const before = { rows: plan.plan.rows.map((r) => ("userId" in r ? { userId: r.userId, current: r.current } : { folderUrn: r.folderUrn, roleId: r.roleId, current: r.current })) };
      const admins = await deps.acc.listProjectMembers(p.projectId);
      return save(plan.plan, before, requestText, adminWarning(isAdmin(admins), plan.plan.projectName));
    },
  );

  server.registerTool(
    "propose_remove_subject_rows",
    {
      title: "Propose removing person/company folder rows (does not apply)",
      description: "Removes direct grants to people or companies on one folder (the standard is role-only). Shows who would lose access. Needs the user's written approval. Nothing is written.",
      inputSchema: {
        folder: z.string().min(2).describe("ACC folder link"),
        subjects: z.array(z.string()).optional().describe("Names or emails to remove; default: every person/company row on the folder"),
        requestText: z.string().optional(),
      },
    },
    async ({ folder, subjects, requestText }) => {
      const link = parseAccLink(folder);
      if (!link.ok) return text(`Stopped: ${link.reason}`);
      if (!link.folderUrn) return text("Stopped: that link points to a file — give the folder's link");
      const [info, f, perms, members] = await Promise.all([
        deps.acc.getProject(link.projectId),
        deps.acc.getFolder(link.projectId, link.folderUrn),
        deps.acc.getFolderPermissions(link.projectId, link.folderUrn),
        deps.acc.listProjectMembers(link.projectId),
      ]);
      const wanted = subjects?.length
        ? perms.filter((r) => r.subjectType === "ROLE" || subjects.some((s) => tokens(s).every((w) => normalizeName(`${r.name} ${r.email ?? ""}`).includes(w))))
        : perms;
      const plan = planRemoveSubjectRows(wanted, members, { projectId: link.projectId, projectName: info.name, folderUrn: link.folderUrn, folderLabel: f.path.join(" / ") });
      if (!plan.ok) return text(`Stopped: ${plan.reason}`);
      const before = { folderUrn: link.folderUrn, rows: plan.plan.rows.map((r) => ({ subjectId: r.subjectId, subjectType: r.subjectType, direct: r.before })) };
      return save(plan.plan, before, requestText, adminWarning(isAdmin(members), info.name));
    },
  );
}
