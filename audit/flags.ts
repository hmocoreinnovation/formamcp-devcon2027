import { canonTier, rankOf, type PermTier } from "../acc/levels";
import { normalizeName } from "../index/normalize";
import type { CrawlFolder } from "../graph/baseline";

export type FlagTheme = "permissions" | "roles" | "members" | "companies" | "folders" | "project";

/**
 * Every red flag the project audit looks for — what it is, why it matters, where its data comes from (live ACC, the
 * Dashboard folder crawl, or other Dashboard tables) — and what it costs on the scorecard. This table IS the standard:
 * a project starts at 100 and each finding takes `points`, up to the flag's `cap`. Change the numbers here.
 */
export const RED_FLAGS: readonly { id: string; theme: FlagTheme; title: string; why: string; source: "live" | "crawl" | "dashboard"; points: number; cap: number }[] = [
  { id: "admins_outside_team", theme: "permissions", title: "Project admins outside VDC or Core", why: "Project admins get Full control on every folder automatically. Only the VDC and Core teams should hold it (counted when none of their roles here names VDC or Core).", source: "live", points: 5, cap: 20 },
  { id: "full_control_role", theme: "permissions", title: "Roles with Full control on folders", why: "Full control lets its people change who sees a folder and delete it. Usually only project admins need it.", source: "crawl", points: 4, cap: 16 },
  { id: "override_lower", theme: "permissions", title: "Less access inside a folder than above it", why: "A role's own row on a subfolder gives its people less than the folder above: they lose access one level down without noticing.", source: "crawl", points: 3, cap: 9 },
  { id: "override_raise", theme: "permissions", title: "Roles with more access inside some folders", why: "A role's own row on a subfolder gives its people more than the folder above. Normal when planned (View on the project, Edit in their discipline): check the ones you did not expect.", source: "crawl", points: 1, cap: 10 },
  { id: "latent_role", theme: "roles", title: "Role nobody holds still opens folders", why: "An empty role that still has folder rows: whoever gets it next opens all of it at once.", source: "crawl", points: 1, cap: 10 },
  { id: "removed_role", theme: "roles", title: "Role removed from the hub, still held", why: "People keep a role the hub no longer offers; it cannot be granted again the same way.", source: "live", points: 3, cap: 9 },
  { id: "duplicate_role_name", theme: "roles", title: "Two hub roles with one name", why: "A grant can land on the wrong one of the pair.", source: "live", points: 2, cap: 6 },
  { id: "no_role", theme: "members", title: "Member with no role", why: "Their folder access comes only from person or company rows, or they see nothing.", source: "live", points: 3, cap: 12 },
  { id: "multiple_roles", theme: "members", title: "Member with several roles", why: "They get the union of every role's folders — often more than intended.", source: "live", points: 1, cap: 5 },
  { id: "pending_invite", theme: "members", title: "Invitation never accepted", why: "The person was added but never joined; their roles wait unused.", source: "live", points: 1, cap: 5 },
  { id: "no_company", theme: "companies", title: "Member with no company", why: "Company rows and reports cannot place them.", source: "live", points: 2, cap: 6 },
  { id: "empty_company", theme: "companies", title: "Company with nobody in the project", why: "Listed on the project with no active member: leftover setup, or its people registered under another company.", source: "live", points: 1, cap: 5 },
  { id: "cross_company", theme: "companies", title: "Listed under different companies", why: "The same person appears under different companies across projects: a misregistration or a change to confirm.", source: "dashboard", points: 1, cap: 3 },
  { id: "duplicate_folder", theme: "folders", title: "Two folders with one name", why: "Files and grants split between twins; people upload to the wrong one.", source: "crawl", points: 2, cap: 8 },
  { id: "duplicate_file", theme: "folders", title: "Same file name in several places", why: "The same model or drawing uploaded more than once: people work on different copies. From activity records, so a copy may have been deleted since.", source: "dashboard", points: 1, cap: 8 },
  { id: "stale_crawl", theme: "project", title: "Folder crawl out of date", why: "Folder findings come from the Dashboard crawl; the older it is, the more it can miss. Costs no points: it says how far to trust the score.", source: "crawl", points: 0, cap: 0 },
];

export type Grade = "A" | "B" | "C" | "D" | "F";
const gradeOf = (score: number): Grade => (score >= 90 ? "A" : score >= 80 ? "B" : score >= 70 ? "C" : score >= 60 ? "D" : "F");

/** The scorecard: 100 minus each flag's points per finding (up to its cap), never below 0; most points lost first. */
export function scoreOf(found: { id: string; count: number }[]): { score: number; grade: Grade; lost: { id: string; points: number }[] } {
  const lost = found
    .map((f) => {
      const def = RED_FLAGS.find((r) => r.id === f.id);
      return { id: f.id, points: def ? Math.min(def.cap, def.points * f.count) : 0 };
    })
    .filter((x) => x.points > 0)
    .sort((a, b) => b.points - a.points);
  const score = Math.max(0, 100 - lost.reduce((n, x) => n + x.points, 0));
  return { score, grade: gradeOf(score), lost };
}

/** Folders that share a name (case, accents and spaces ignored) under one parent — in the crawl, to confirm live. */
export function duplicateFolderNames(folders: CrawlFolder[]): { parentId: string; parentPath: string; name: string; ids: string[] }[] {
  const groups = new Map<string, CrawlFolder[]>();
  for (const f of folders) {
    if (!f.parentId) continue;
    const key = `${f.parentId}|${normalizeName(f.name)}`;
    groups.set(key, [...(groups.get(key) ?? []), f]);
  }
  return [...groups.values()]
    .filter((g) => g.length > 1)
    .map((g) => ({ parentId: g[0].parentId!, parentPath: (g[0].fullPath ?? "").split("/").slice(0, -1).join("/"), name: g[0].name.trim(), ids: g.map((x) => x.id) }));
}

/**
 * A role's own row on a folder (direct actions) at a different level from what the same role gets on the folder
 * above: lowered or raised. A role the parent does not mention at all is a new grant, not an override.
 */
export function roleOverrides(
  folders: CrawlFolder[],
  perms: { folderId: string; roleId: string; permType: string; actionCount: number }[],
): { roleId: string; folderId: string; path: string; tier: string; parentTier: string; kind: "raise" | "lower" }[] {
  const byId = new Map(folders.map((f) => [f.id, f]));
  const row = new Map(perms.map((p) => [`${p.folderId}|${p.roleId}`, p]));
  const out: { roleId: string; folderId: string; path: string; tier: string; parentTier: string; kind: "raise" | "lower" }[] = [];
  for (const p of perms) {
    if (p.actionCount <= 0) continue;
    const parentId = byId.get(p.folderId)?.parentId;
    const up = parentId ? row.get(`${parentId}|${p.roleId}`) : undefined;
    if (!up) continue;
    const tier = canonTier(p.permType);
    const parentTier = canonTier(up.permType);
    const a = rankOf(tier as PermTier);
    const b = rankOf(parentTier as PermTier);
    if (a < 0 || b < 0 || a === b) continue;
    out.push({ roleId: p.roleId, folderId: p.folderId, path: byId.get(p.folderId)?.fullPath ?? p.folderId, tier, parentTier, kind: a > b ? "raise" : "lower" });
  }
  return out.sort((x, y) => x.path.localeCompare(y.path) || x.roleId.localeCompare(y.roleId));
}
