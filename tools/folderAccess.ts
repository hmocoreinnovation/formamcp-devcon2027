import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { AccDeps } from "../deps";
import { parseAccLink } from "../acc/link";
import { memberEffective } from "../acc/effective";
import { rankOf, tierOf, type PermTier } from "../acc/levels";
import type { Member, PermRow } from "../acc/types";
import { folderStandardViolations } from "../audit/members";
import { text } from "../text";
import { allProjectFirst, resolveProject } from "./project";

/** People listed per call (a tool result over Claude Code's size limit is refused); the counts are complete. */
const MAX_LISTED = 150;
const isFolderUrn = (s: string) => /^urn:adsk\.wipprod:fs\.folder:/i.test(s);
const day = (d: Date) => new Date(d).toISOString().slice(0, 10);

/** How a member gets their access here, in words: a role, their own row, their company, or project admin. */
function how(m: Member, rows: PermRow[], via: { subjectType: string; name: string }[]): string {
  return via
    .map((v) => {
      if (v.subjectType === "ROLE") return `role ${v.name}`;
      if (v.subjectType === "COMPANY") return `company ${v.name}`;
      const own = rows.find((r) => r.subjectType === "USER" && (r.subjectId === m.id || (r.email !== null && r.email === m.email) || (r.autodeskId !== null && r.autodeskId === m.autodeskId)));
      // A project admin's automatic full control shows as an inherited-only user row: not a grant.
      if (m.projectAdmin) return own?.direct.length ? "project admin, own row (direct)" : "project admin (automatic)";
      return own?.direct.length ? "own row (direct)" : "own row (inherited)";
    })
    .join(", ");
}

/** Who can open a folder now: every member's effective level (roles, own row, company row), read live. Read-only. */
export function registerFolderAccessTool(server: McpServer, deps: AccDeps): void {
  server.registerTool(
    "folder_access",
    {
      title: "Who can open a folder now (read-only, live)",
      description:
        "Lists everyone in the project who can open a folder now, read live from ACC: each member's level and how they get it (a role, their own row, their company's row, or a project admin's automatic access), the members who cannot, and any person or company rows (the standard is roles only). Use it only for 'who (which people) can see folder X'. For whether one role or one person has some access to a folder, use close_request_report (or assess_folder_request) instead. Takes the folder's ACC link, or its name or id (urn:…) with the project. Never writes.",
      inputSchema: {
        folder: z.string().min(2).describe("Folder ACC link, name, or id (urn:…)"),
        project: z.string().optional().describe("Project id, name or ACC link (needed with a folder name or id)"),
      },
    },
    async ({ folder, project }) => {
      const f = folder.trim();
      let projectId: string;
      let folderUrn: string;
      let source: string;
      if (/^https?:\/\//i.test(f)) {
        const link = parseAccLink(f);
        if (!link.ok) return text(`Stopped: ${link.reason}`);
        if (!link.folderUrn) return text("Stopped: that link points to a file — give the folder's link");
        projectId = link.projectId;
        folderUrn = link.folderUrn;
        source = "the ACC link given";
      } else {
        if (!project) return text(`Question: Which project is ${isFolderUrn(f) ? "that folder" : `"${f}"`} in? Give the project id or name, or the folder's ACC link.`);
        const p = await resolveProject(project, deps);
        if (!p.ok) return text(p.message);
        projectId = p.projectId;
        if (isFolderUrn(f)) {
          folderUrn = f;
          source = "the folder id given";
        } else {
          const hits = await deps.index.findFolders(f, [projectId]);
          if (!hits.length) return text(`Stopped: no folder named like "${f}" in the Dashboard crawl of that project — paste the folder's ACC link.`);
          if (hits.length > 1) return text([`Question: "${f}" matches ${hits.length} folders — which one?${hits.length > 15 ? " (the first 15 are listed; give more of the path or the folder's ACC link)" : ""}`, ...hits.slice(0, 15).map((h, i) => `${i + 1}. ${h.fullPath ?? h.name} · ${h.urn}`)].join("\n"));
          folderUrn = hits[0].urn;
          source = `the Dashboard folder crawl (synced ${day(hits[0].syncedAt)}), then read live`;
        }
      }
      // A project this login cannot open gets the plain reason, not a raw API error.
      const [info, members] = await allProjectFirst([deps.acc.getProject(projectId), deps.acc.listProjectMembers(projectId)]);
      let rows: PermRow[];
      try {
        rows = await deps.acc.getFolderPermissions(projectId, folderUrn);
      } catch (e) {
        return text(`Stopped: the folder could not be read live (${e instanceof Error ? e.message : String(e)}) — it may have been deleted or moved, or this login cannot open it.`);
      }
      const here = await deps.acc.getFolder(projectId, folderUrn).catch(() => null);
      const people = members.filter((x) => x.status !== "deleted");
      const access = people.map((m) => {
        const eff = memberEffective(m, rows);
        // Opening a folder needs VIEW: an upload-only grant adds files but cannot see them.
        return { m, eff, tier: eff.actions.includes("VIEW") ? ((tierOf(eff.actions) ?? "custom") as PermTier | "custom") : null };
      });
      const can = access.filter((x) => x.tier);
      const cannot = access.filter((x) => !x.tier);
      const uploadOnly = cannot.filter((x) => x.eff.actions.length);
      const pending = can.filter((x) => x.m.status === "pending").length;
      const out = [
        `FOLDER ACCESS NOW · ${here ? here.path.join(" / ") : folderUrn} · ${info.name} (live ACC, read ${new Date().toISOString().slice(11, 16)} UTC; folder from ${source})`,
        `${can.length} of ${people.length} members can open it${pending ? ` (${pending} of them a pending invitation)` : ""}; ${cannot.length} cannot.`,
      ];
      if (can.length) out.push("By level (highest first):");
      const tiers = [...new Set(can.map((x) => x.tier!))].sort((a, b) => (b === "custom" ? -1 : a === "custom" ? 1 : rankOf(b as PermTier) - rankOf(a as PermTier)));
      let listed = 0;
      for (const t of tiers) {
        const group = can.filter((x) => x.tier === t).sort((a, b) => a.m.name.localeCompare(b.m.name));
        out.push(`  ${t} (${group.length}):`);
        for (const x of group) {
          if (listed++ >= MAX_LISTED) continue;
          out.push(`    - ${x.m.name}${x.m.email ? ` <${x.m.email}>` : ""}${x.m.status === "pending" ? " (pending invitation)" : ""} — ${how(x.m, rows, x.eff.via)}`);
        }
      }
      if (listed > MAX_LISTED) out.push(`  … ${listed - MAX_LISTED} more people not listed (the counts above are complete).`);
      if (cannot.length) out.push(`Cannot open it (${cannot.length}): ${cannot.slice(0, 10).map((x) => `${x.m.name}${x.m.email ? ` <${x.m.email}>` : ""}`).join("; ")}${cannot.length > 10 ? `; … ${cannot.length - 10} more` : ""}`);
      if (uploadOnly.length) out.push(`Upload only, cannot view (${uploadOnly.length}): ${uploadOnly.slice(0, 10).map((x) => `${x.m.name}${x.m.email ? ` <${x.m.email}>` : ""} — ${how(x.m, rows, x.eff.via)}`).join("; ")}${uploadOnly.length > 10 ? `; … ${uploadOnly.length - 10} more` : ""}`);
      // A person or company row at its own (direct) grant: a project admin's automatic access is not part of it.
      const nonRole = folderStandardViolations(rows);
      if (nonRole.length) out.push(`Person or company rows here (the standard is roles only): ${nonRole.map((r) => `${r.name}${r.email ? ` <${r.email}>` : ""} (${tierOf(r.direct) ?? "custom"})`).join("; ")}.`);
      out.push("Read-only — nothing is written to ACC.");
      // The window gets everyone (no cap): it lists them with "Show all".
      deps.observe?.("access", {
        project: { id: projectId, name: info.name },
        folder: { urn: folderUrn, path: here ? here.path : [folderUrn] },
        source,
        total: people.length,
        can: can.length,
        pending,
        levels: tiers.map((t) => ({
          tier: t,
          people: can
            .filter((x) => x.tier === t)
            .sort((a, b) => a.m.name.localeCompare(b.m.name))
            .map((x) => ({ name: x.m.name, email: x.m.email, companyName: x.m.companyName, how: how(x.m, rows, x.eff.via), pending: x.m.status === "pending" })),
        })),
        cannot: cannot.map((x) => ({ name: x.m.name, email: x.m.email, companyName: x.m.companyName })),
        uploadOnly: uploadOnly.map((x) => ({ name: x.m.name, email: x.m.email, how: how(x.m, rows, x.eff.via) })),
        nonRole: nonRole.map((r) => ({ name: r.name, email: r.email, tier: tierOf(r.direct) ?? "custom" })),
      });
      return text(out.join("\n"));
    },
  );
}
