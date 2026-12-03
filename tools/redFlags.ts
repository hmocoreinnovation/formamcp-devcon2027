import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { AccDeps } from "../deps";
import type { CrawlFolder, CrawlPerm } from "../graph/baseline";
import { crawlDates, inDocs, roleReach, sensitiveWord, syncedLabel } from "../request/reach";
import { auditMembers } from "../audit/members";
import { splitCrossCompany } from "../audit/crossCompany";
import { duplicateFolderNames, RED_FLAGS, roleOverrides, scoreOf, type FlagTheme } from "../audit/flags";
import type { ProjectFacts } from "../index/projectFacts";
import { factsLines } from "./projectFacts";
import { normalizeName } from "../index/normalize";
import { canonTier, rankOf, tierOf, type PermTier } from "../acc/levels";
import { subjectEffective } from "../acc/effective";
import { text } from "../text";
import { allProjectFirst, resolveProject } from "./project";

type Flag = { id: string; theme: FlagTheme; title: string; why: string; count: number; examples: string[]; people?: { name: string; email: string }[]; items?: unknown[]; lost?: number };
/** Project admins count as VDC or Core when one of their roles here names it ("VDC Innovacion", "Core"). VERIFY with the team. */
const TEAM_ROLE = /\bvdc\b|\bcore\b/i;
const FULL = "Full administrative controls";
const words = (k: number, one: string, many: string) => `${k.toLocaleString("en-US")} ${k === 1 ? one : many}`;
const STALE_DAYS = 30;
/** The six levels as the window names them. */
const SHORT: Record<string, string> = { "View Only": "View", "View+Download": "Download", "View+Download+Publish markups": "Markups", "View+Download+Publish markups+Upload": "Upload", "View+Download+Publish markups+Upload+Edit": "Edit", "Full administrative controls": "Full control" };
const tierShort = (t: string) => SHORT[t] ?? t;
const DUP_CHECKS = 8;
const LOW_CHECKS = 10;
const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** One audit of a project: a 0–100 score from the written penalty standard (audit/flags.ts) and its red flags by subject. Read-only. */
export function registerRedFlagsTool(server: McpServer, deps: AccDeps): void {
  server.registerTool(
    "project_red_flags",
    {
      title: "Audit a project: 0–100 scorecard and red flags (read-only)",
      description:
        "Audits a whole project against the written penalty standard: a 0–100 score and its red flags by subject — project admins outside VDC/Core, roles with Full control, permissions overridden inside folders, roles nobody holds, removed or duplicate roles, members with no role, several roles or an invitation never accepted, empty companies, members with no or several companies, same-name folders (live-confirmed) and models in several folders. Use it for an audit, a scorecard, a health check, red flags, problems or what is wrong in a project. Members, roles and companies live; folders and activity from the Dashboard (dated). Never writes.",
      inputSchema: { project: z.string().min(2).describe("Project id, ACC link, or project name") },
    },
    async ({ project }) => {
      const p = await resolveProject(project, deps);
      if (!p.ok) return text(p.message);
      // Activity, files and issues (Dashboard, dated), read alongside the live calls.
      const factsRead = (deps.index.projectFacts?.(p.projectId) ?? Promise.resolve(null)).then(
        (f): ProjectFacts | Error | null => f ?? null,
        (e: unknown) => (e instanceof Error ? e : new Error(String(e))),
      );
      const [info, members, roles] = await allProjectFirst([deps.acc.getProject(p.projectId), deps.acc.listProjectMembers(p.projectId), deps.acc.listProjectRoles(p.projectId)]);
      const roleName = (id: string) => roles.find((r) => r.id === id)?.name ?? id;
      const live = members.filter((m) => m.status !== "deleted");
      const audit = auditMembers(members, roles);
      const flags: Flag[] = [];
      const add = (id: string, count: number, examples: string[], people?: { name: string; email: string }[], items?: unknown[]) => {
        const def = RED_FLAGS.find((r) => r.id === id)!;
        if (count > 0) flags.push({ id, theme: def.theme, title: def.title, why: def.why, count, examples: examples.slice(0, 8), ...(people ? { people: people.slice(0, 24) } : {}), ...(items ? { items } : {}) });
      };
      const person = (m: { name: string; email: string }) => ({ name: m.name || m.email, email: m.email });
      const notes: string[] = [];

      // Members and roles (live).
      const admins = live.filter((m) => m.projectAdmin && m.status === "active");
      const outside = admins.filter((m) => !m.roleIds.some((id) => TEAM_ROLE.test(roleName(id))));
      add("admins_outside_team", outside.length, outside.map((m) => `${m.name || m.email} (${m.roleIds.map(roleName).join(", ") || "no role"})`), outside.map(person));
      add("no_role", audit.noRole.length, audit.noRole.map((m) => m.name || m.email), audit.noRole.map(person));
      add("multiple_roles", audit.multipleRoles.length, audit.multipleRoles.map((m) => `${m.name || m.email} (${m.roleIds.map(roleName).join(", ")})`), audit.multipleRoles.map(person));
      add("pending_invite", audit.pending.length, audit.pending.map((m) => m.name || m.email), audit.pending.map(person));
      add("removed_role", audit.removedRole.length, audit.removedRole.map((x) => `${x.member.name || x.member.email} (${x.roles.join(", ")})`), audit.removedRole.map((x) => person(x.member)));
      add("no_company", audit.noCompany.length, audit.noCompany.map((m) => m.name || m.email), audit.noCompany.map(person));
      const twins = new Map<string, string[]>();
      for (const r of roles.filter((x) => x.active)) twins.set(normalizeName(r.name), [...(twins.get(normalizeName(r.name)) ?? []), r.name]);
      const dupRoles = [...twins.values()].filter((g) => g.length > 1);
      add("duplicate_role_name", dupRoles.length, dupRoles.map((g) => `${g[0]} ×${g.length}`));

      // Companies (Dashboard, dated).
      try {
        const cross = await deps.index.companiesByEmail(live.filter((m) => m.status === "active").map((m) => m.email));
        const { flagged } = splitCrossCompany(cross, (await deps.roleKnowledge()).model?.companies);
        add("cross_company", flagged.length, flagged.map((c) => `${c.email} (${c.companies.join(" / ")})`), flagged.map((c) => ({ name: `${live.find((m) => m.email.toLowerCase() === c.email.toLowerCase())?.name || c.email.split("@")[0]} · ${c.companies.join(" / ")}`, email: c.email })));
      } catch (e) {
        notes.push(`Companies on other projects could not be read (Dashboard: ${errorText(e)}).`);
      }

      // Companies on the project with nobody in it (live).
      try {
        const used = new Set(live.filter((m) => m.status === "active").map((m) => m.companyId).filter(Boolean));
        const empty = (await deps.acc.listProjectCompanies(p.projectId)).filter((c) => !used.has(c.id));
        add("empty_company", empty.length, empty.map((c) => c.name || c.id));
      } catch (e) {
        notes.push(`The project's companies could not be read live (${errorText(e)}): empty companies not scored.`);
      }

      // Folders and permissions (Dashboard crawl, dated; duplicates confirmed live).
      let synced = "not in the crawl";
      try {
        const folders: CrawlFolder[] = (await deps.index.crawlFolders(p.projectId)).filter(inDocs);
        if (folders.length) {
          const dates = crawlDates(folders);
          synced = syncedLabel(dates);
          const age = dates.syncedTo ? (Date.now() - dates.syncedTo.getTime()) / 86_400_000 : Infinity;
          add("stale_crawl", age > STALE_DAYS ? 1 : 0, [`newest crawl row ${Math.round(age)} days old`]);
          const perms = ((await deps.index.crawlProjectPerms?.(p.projectId)) ?? []) as (CrawlPerm & { roleId: string })[];
          const over = roleOverrides(folders, perms);
          const at = (x: (typeof over)[number]) => `${roleName(x.roleId)} on ${x.path.split("/").at(-1)}: ${tierShort(x.parentTier)} → ${tierShort(x.tier)}`;
          const holders = new Map<string, typeof live>();
          for (const m of live) for (const id of m.roleIds) holders.set(id, [...(holders.get(id) ?? []), m]);
          // Raised: only roles people hold (a role nobody holds gives no one access and has its own flag). One entry
          // per role: who holds it, the level in the folder above → the highest level inside, and which folders.
          const raised = over.filter((x) => x.kind === "raise" && holders.get(x.roleId)?.length);
          const perRole = new Map<string, typeof raised>();
          for (const x of raised) perRole.set(x.roleId, [...(perRole.get(x.roleId) ?? []), x]);
          const rank = (t: string) => rankOf(t as PermTier);
          const raises = [...perRole]
            .map(([id, xs]) => {
              const top = xs.reduce((a, b) => (rank(b.tier) > rank(a.tier) ? b : a));
              const held = holders.get(id)!;
              return {
                role: roleName(id),
                people: held.length,
                faces: held.slice(0, 5).map(person),
                from: top.parentTier,
                to: top.tier,
                mixed: xs.some((x) => x.tier !== top.tier || x.parentTier !== top.parentTier),
                // Sensitive-looking names first (contracts, budgets, quotes…): the extra access that matters most.
                folders: xs
                  .map((x) => ({ name: x.path.split("/").at(-1) || x.path, from: x.parentTier, to: x.tier, sensitive: sensitiveWord(x.path.split("/").at(-1) ?? "") }))
                  .sort((a, b) => Number(!!b.sensitive) - Number(!!a.sensitive)),
              };
            })
            .map((r) => ({ ...r, sensitive: r.folders.filter((f) => f.sensitive).length }))
            .sort((a, b) => rank(b.to) - rank(a.to) || b.sensitive - a.sensitive || b.people - a.people);
          add(
            "override_raise",
            raises.length,
            raises.map((r) => `${r.role} (${words(r.people, "person", "people")}): ${tierShort(r.from)} above → ${r.mixed ? "up to " : ""}${tierShort(r.to)} inside ${words(r.folders.length, "folder", "folders")}${r.sensitive ? ` (${r.sensitive} sensitive-looking)` : ""}`),
            undefined,
            raises,
          );
          // Full control on folders through a role's own rows (roles people hold; admins get it without a row).
          const leaf = new Map(folders.map((f) => [f.id, (f.fullPath ?? f.name).split("/").filter(Boolean).at(-1) ?? f.name]));
          const fullBy = new Map<string, string[]>();
          for (const r of perms) {
            if (r.actionCount > 0 && canonTier(r.permType) === FULL && holders.get(r.roleId)?.length && leaf.has(r.folderId)) fullBy.set(r.roleId, [...(fullBy.get(r.roleId) ?? []), r.folderId]);
          }
          const fulls = [...fullBy]
            .map(([id, ids]) => ({
              role: roleName(id),
              people: holders.get(id)!.length,
              faces: holders.get(id)!.slice(0, 5).map(person),
              to: FULL,
              folders: ids.map((f) => ({ name: leaf.get(f)!, to: FULL, sensitive: sensitiveWord(leaf.get(f)!) })).sort((a, b) => Number(!!b.sensitive) - Number(!!a.sensitive)),
            }))
            .sort((a, b) => b.people - a.people || b.folders.length - a.folders.length);
          add("full_control_role", fulls.length, fulls.map((r) => `${r.role} (${words(r.people, "person", "people")}): Full control on ${words(r.folders.length, "folder", "folders")}`), undefined, fulls);
          // Lowered: ACC adds what a folder inherits, so a subfolder cannot really give a role less than the folder
          // above. In the crawl that is usually two snapshots of different days: report only what live ACC confirms.
          const lowered = over.filter((x) => x.kind === "lower");
          const confirmedLow: string[] = [];
          for (const x of lowered.slice(0, LOW_CHECKS)) {
            try {
              const parentId = folders.find((f) => f.id === x.folderId)?.parentId;
              if (!parentId) continue;
              const [mine, above] = await Promise.all([deps.acc.getFolderPermissions(p.projectId, x.folderId), deps.acc.getFolderPermissions(p.projectId, parentId)]);
              const eff = (rows: typeof mine) => rankOf((tierOf(subjectEffective(rows.find((r) => r.subjectType === "ROLE" && r.subjectId === x.roleId))) ?? "") as PermTier);
              if (eff(mine) >= 0 && eff(mine) < eff(above)) confirmedLow.push(at(x));
            } catch {
              // not readable live: not reported (the crawl alone is not proof)
            }
          }
          if (lowered.length > LOW_CHECKS) notes.push(`${lowered.length - LOW_CHECKS} more lowered rows in the crawl were not checked live.`);
          add("override_lower", confirmedLow.length, confirmedLow);
          const byRole = new Map<string, CrawlPerm[]>();
          for (const row of perms) byRole.set(row.roleId, [...(byRole.get(row.roleId) ?? []), row]);
          const latent = roles.filter((r) => r.active && !holders.get(r.id) && byRole.has(r.id)).map((r) => ({ name: r.name, reached: roleReach(folders, byRole.get(r.id)!).reached })).filter((x) => x.reached > 0).sort((a, b) => b.reached - a.reached);
          add("latent_role", latent.length, latent.map((x) => `${x.name} (opens ${x.reached})`));
          // Twins in the crawl can be a deleted folder that the crawl keeps: confirm each pair live.
          const dups = duplicateFolderNames(folders);
          const confirmed: string[] = [];
          for (const d of dups.slice(0, DUP_CHECKS)) {
            try {
              const parent = await deps.acc.getFolder(p.projectId, d.parentId);
              const kids = await deps.acc.listChildFolders(p.projectId, parent);
              const n = kids.filter((k) => normalizeName(k.displayName) === normalizeName(d.name)).length;
              if (n > 1) confirmed.push(`${d.name} ×${n} in ${d.parentPath.split("/").filter(Boolean).at(-1) ?? "the root"}`);
            } catch {
              // not readable live: not reported (the crawl alone is not proof)
            }
          }
          if (dups.length > DUP_CHECKS) notes.push(`${dups.length - DUP_CHECKS} more same-name pairs in the crawl were not checked live.`);
          add("duplicate_folder", confirmed.length, confirmed);
        }
      } catch (e) {
        notes.push(`The Dashboard folder crawl could not be read (${errorText(e)}): no folder or permission flags.`);
      }

      // Models with the same name in different folders (activity records, dated).
      const facts = await factsRead;
      if (facts instanceof Error) notes.push(`Activity, files and issues could not be read (Dashboard: ${errorText(facts)}): duplicate models not scored.`);
      else if (facts) add("duplicate_file", facts.files.modelDuplicates.length, facts.files.modelDuplicates.map((d) => `${d.name} ×${d.copies} (${d.folders.slice(0, 3).join(", ")})`));

      const score = scoreOf(flags.map((f) => ({ id: f.id, count: f.count })));
      for (const f of flags) f.lost = score.lost.find((x) => x.id === f.id)?.points ?? 0;
      const order: FlagTheme[] = ["permissions", "roles", "members", "companies", "folders", "project"];
      flags.sort((a, b) => order.indexOf(a.theme) - order.indexOf(b.theme) || (b.lost ?? 0) - (a.lost ?? 0) || b.count - a.count);
      const clean = RED_FLAGS.filter((r) => !flags.some((f) => f.id === r.id)).map((r) => r.title);
      const known = facts && !(facts instanceof Error) ? facts : null;
      const standard = RED_FLAGS.map((r) => ({ id: r.id, theme: r.theme, title: r.title, points: r.points, cap: r.cap }));
      deps.observe?.("flags", { project: { id: p.projectId, name: info.name }, synced, members: live.length, score, standard, flags, clean, notes, facts: known });
      const lines = [
        `AUDIT · ${info.name} · score ${score.score}/100 (${score.grade}) · ${flags.length} kinds of red flag (members, roles, companies live; folders: Dashboard crawl, ${synced})`,
        ...flags.map((f) => `! [${f.theme}] ${f.title}: ${f.count}${f.lost ? ` (−${f.lost})` : ""} — ${f.examples.slice(0, 3).join("; ")}`),
        clean.length ? `Not found: ${clean.join(" · ")}.` : "",
        ...(known ? factsLines(known) : []),
        ...notes,
      ];
      return text(lines.filter(Boolean).join("\n"));
    },
  );
}
