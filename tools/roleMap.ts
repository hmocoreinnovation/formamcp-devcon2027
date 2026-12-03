import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { AccDeps } from "../deps";
import { canonTier } from "../acc/levels";
import type { CrawlFolder, CrawlPerm } from "../graph/baseline";
import { crawlDates, inDocs, roleReach, syncedLabel, type RoleReach } from "../request/reach";
import { text } from "../text";
import { nameCounts } from "../audit/members";
import { allProjectFirst, resolveProject } from "./project";

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;


/** Every active role in a project with what it opens (folder crawl) and how many members hold it (live). */
export function registerRoleMapTool(server: McpServer, deps: AccDeps): void {
  server.registerTool(
    "role_map",
    {
      title: "Every role in a project with what it opens (Dashboard folder crawl, dated)",
      description:
        "Lists each active role in one project with its live member count, how many folders it opens and how many of those look sensitive (contracts, budgets, quotes, money, staff, legal), most sensitive first. From the Dashboard folder crawl with its date — not live. Use it to audit which roles open contracts or treasury in a project; check one role now with role_reach (checkLive).",
      inputSchema: { project: z.string().min(2).describe("Project name, code, id or ACC link") },
    },
    async ({ project }) => {
      const p = await resolveProject(project, deps);
      if (!p.ok) return text(p.message);
      // A project this login cannot open gets the plain reason, not a raw API error.
      const [info, roles, members] = await allProjectFirst([deps.acc.getProject(p.projectId), deps.acc.listProjectRoles(p.projectId), deps.acc.listProjectMembers(p.projectId)]);
      // Pending invitations carry their roles: they count as holders (as assess counts them).
      const holders = new Map<string, number>();
      for (const m of members.filter((x) => x.status !== "deleted")) for (const id of m.roleIds) holders.set(id, (holders.get(id) ?? 0) + 1);
      let folders: CrawlFolder[];
      try {
        folders = await deps.index.crawlFolders(p.projectId);
      } catch (e) {
        return text(`The Dashboard folder crawl could not be read (${errorText(e)}). Check one role live with role_reach (checkLive).`);
      }
      if (!folders.some(inDocs)) return text(`${info.name} is not in the Dashboard folder crawl, so what its roles open is unknown. Check a role live with role_reach (checkLive).`);
      // Only roles with rows in this project's crawl are read (one query says which; a hub has ~160 roles),
      // a few at a time: the Dashboard's connection pool is small.
      const results: { name: string; id: string; reach: RoleReach }[] = [];
      let skipped: string[] = [];
      try {
        if (deps.index.crawlProjectPerms) {
          // One read for every role (per-role reads took ~37 s cold on a 24k-folder project).
          const byRole = new Map<string, CrawlPerm[]>();
          for (const row of await deps.index.crawlProjectPerms(p.projectId)) {
            const list = byRole.get(row.roleId);
            if (list) list.push(row);
            else byRole.set(row.roleId, [row]);
          }
          for (const r of roles) if (r.active && byRole.has(r.id)) results.push({ name: r.name, id: r.id, reach: roleReach(folders, byRole.get(r.id)!) });
          skipped = roles.filter((r) => r.active && !byRole.has(r.id)).map((r) => r.name);
        } else {
          const withRows = deps.index.crawlRoleIds ? new Set(await deps.index.crawlRoleIds(p.projectId).catch(() => [] as string[])) : null;
          const active = roles.filter((r) => r.active && (!withRows || !withRows.size || withRows.has(r.id)));
          skipped = withRows?.size ? roles.filter((r) => r.active && !withRows.has(r.id)).map((r) => r.name) : [];
          for (let i = 0; i < active.length; i += 4) {
            results.push(...(await Promise.all(active.slice(i, i + 4).map(async (r) => ({ name: r.name, id: r.id, reach: roleReach(folders, await deps.index.crawlRolePerms(p.projectId, r.id)) })))));
          }
        }
      } catch (e) {
        return text(`The Dashboard folder crawl could not be read (${errorText(e)}). Check one role live with role_reach (checkLive).`);
      }
      const opening = results
        .filter((x) => x.reach.reached)
        .sort((a, b) => b.reach.sensitive.length - a.reach.sensitive.length || b.reach.reached - a.reach.reached || a.name.localeCompare(b.name));
      const none = [...results.filter((x) => !x.reach.reached).map((x) => x.name), ...skipped].sort((a, b) => a.localeCompare(b));
      const total = opening[0]?.reach.total ?? folders.length;
      const synced = syncedLabel(crawlDates(folders));
      // Latent access: a role nobody holds still opens its folders to whoever gets it next.
      const latent = opening.filter((x) => !holders.get(x.id));
      // The roles people hold: a role nobody holds is not "in the project" for anyone yet — it is named apart (latent).
      const held = opening.filter((x) => holders.get(x.id));
      // Roles with exactly the same direct grants (folder and level): one could stand for the others.
      const bySig = new Map<string, string[]>();
      for (const x of opening) {
        const sig = x.reach.direct.map((d) => `${d.urn}:${canonTier(d.tier)}`).sort().join("|");
        if (sig) bySig.set(sig, [...(bySig.get(sig) ?? []), x.name]);
      }
      const same = [...bySig.values()].filter((g) => g.length > 1).sort((a, b) => b.length - a.length || a[0].localeCompare(b[0]));
      deps.observe?.("rolemap", {
        project: { id: p.projectId, name: info.name },
        synced,
        total,
        roles: held.map(({ name, id, reach }) => ({ name, members: holders.get(id) ?? 0, reached: reach.reached, sensitive: reach.sensitive.map((x) => x.name) })),
        none,
        latent: latent.map((x) => ({ name: x.name, reached: x.reach.reached })),
        same,
      });
      const lines = [
        `ROLE MAP · ${info.name} · Dashboard folder crawl, ${synced} (not live); members live`,
        `Roles people hold that open folders (${held.length}), most sensitive-looking folders first:`,
        ...held.map(({ name, id, reach }) => {
          const s = reach.sensitive;
          const names = s.length ? ` · ${s.length} sensitive-looking: ${s.slice(0, 4).map((x) => x.name).join(", ")}${s.length > 4 ? `, … ${s.length - 4} more` : ""}` : "";
          return `  - ${name} — ${plural(holders.get(id) ?? 0, "member")} · opens ${reach.reached} of ${total} folders${names}`;
        }),
      ];
      if (latent.length) lines.push(`Held by nobody but open folders (whoever gets one opens all of it): ${latent.slice(0, 15).map((x) => `${x.name} (${x.reach.reached})`).join(", ")}${latent.length > 15 ? `, … ${latent.length - 15} more` : ""}.`);
      if (same.length) lines.push(`Same grants (one could stand for the others): ${same.slice(0, 8).map((g) => g.join(" = ")).join("; ")}${same.length > 8 ? `; … ${same.length - 8} more groups` : ""}.`);
      const noneNames = nameCounts(none);
      if (noneNames.length) lines.push(`No folder rows in the crawl: ${noneNames.slice(0, 20).join(", ")}${noneNames.length > 20 ? `, … ${noneNames.length - 20} more` : ""}.`);
      lines.push("Not live: the crawl can miss folders and keep deleted ones. Check a role now with role_reach (checkLive) before acting.");
      return text(lines.join("\n"));
    },
  );
}
