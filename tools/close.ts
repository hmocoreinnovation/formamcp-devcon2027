import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { AccDeps } from "../deps";
import { assessFolderRequest, type ImpactReport } from "../request/assess";
import { verifySubtree, type SubtreeReport } from "../request/subtree";
import { renderCloseReport } from "../request/closeReport";
import { compareCrawlWithLive, crawlRoleEffective, crawlSubtree, goneState, renderGraphReuse, type CrawlFolder } from "../graph/baseline";
import { z } from "zod";
import { text } from "../text";
import { progressFor } from "./progress";
import { assessInputShape, renderAskOrStop } from "./assess";

const GONE_CHECK_LIMIT = 25;
/**
 * Subfolders checked live by default. Measured 2026-12-01: 5,000 subfolders took 844 s (~6 a second, 8 reads
 * in flight, folder listings rate-limited per minute). Top-level folders hold 11 subfolders at the median,
 * 152 at p90 and 1,455 at p99, so 1,000 (about 3 minutes) covers nearly every request.
 */
const DEFAULT_SUBFOLDERS = 1000;
/** The most one check reads: about 28 minutes, inside the window's 45-minute tool timeout. */
const MAX_SUBFOLDERS = 10_000;
const PER_SECOND = 6;
const minutes = (n: number) => (n / PER_SECOND < 60 ? `about ${Math.max(1, Math.round(n / PER_SECOND))} s` : `about ${Math.round(n / PER_SECOND / 60)} min`);

/** Compare the folder-crawl graph with the live walk; gone folders are checked live (deleted vs moved). */
async function graphReuseSection(deps: AccDeps, report: ImpactReport, subtree: SubtreeReport, crawled?: CrawlFolder[] | null): Promise<string> {
  const projectId = report.project.id;
  try {
    const [folders, perms, membership] = await Promise.all([
      crawled ?? deps.index.crawlFolders(projectId),
      deps.index.crawlRolePerms(projectId, report.role.id),
      report.requester?.email ? deps.index.membershipOf(report.requester.email, projectId) : Promise.resolve(null),
    ]);
    const crawl = crawlSubtree(folders, report.folder.urn);
    const compare = compareCrawlWithLive(crawl, crawlRoleEffective(folders, perms, report.folder.urn), subtree);
    const gone = await Promise.all(
      compare.goneFromLive.slice(0, GONE_CHECK_LIMIT).map(async (g) => {
        try {
          const now = await deps.acc.getFolder(projectId, g.urn);
          return { path: g.path, state: goneState(report.folder.path.join(" / "), now.path.join(" / ")) };
        } catch (error) {
          const msg = (error as Error).message;
          return { path: g.path, state: /deleted/i.test(msg) ? "deleted in ACC" : `unreadable live (${msg})` };
        }
      }),
    );
    return renderGraphReuse({ crawl, compare, roleName: report.role.name, gone, membership, liveDiscovered: subtree.descendants.discovered });
  } catch (error) {
    return `SPATIAL GRAPH REUSE\n  Unavailable: ${(error as Error).message}. The report above is from live ACC only.`;
  }
}

export function registerCloseTool(server: McpServer, deps: AccDeps): void {
  server.registerTool(
    "close_request_report",
    {
      title: "Report everything needed to close a folder-access request (read-only)",
      description:
        "Assess the request (requester, role, folder, who shares the role, who would really gain access), then verify the root and every descendant live. Reports: who has access, through which role, which folder, descendants discovered/verified by group, what still needs a decision, and how the existing folder-crawl graph compares with live ACC. Never writes.",
      inputSchema: {
        ...assessInputShape,
        subfolders: z.number().int().min(1).max(MAX_SUBFOLDERS).optional().describe(`How many subfolders to check live (default ${DEFAULT_SUBFOLDERS}, ${minutes(DEFAULT_SUBFOLDERS)}; about ${PER_SECOND} a second)`),
      },
    },
    async ({ requestText: _requestText, subfolders, ...input }, extra) => {
      const r = await assessFolderRequest(input, deps);
      if (r.kind !== "impact") return text(renderAskOrStop(r));
      const max = subfolders ?? DEFAULT_SUBFOLDERS;
      // How big the subtree is, from the crawl (dated): said up front when only part of it is checked.
      const crawled = await deps.index.crawlFolders(r.report.project.id).catch(() => null);
      const known = crawled ? crawlSubtree(crawled, r.report.folder.urn).descendants.length : null;
      // Verify the subtree whether or not the root grant is already in place.
      const walk = progressFor(extra, deps);
      const subtree = await verifySubtree(deps.acc, r.report.project.id, r.report.folder, r.report.role.id, r.report.requestedTier, { maxFolders: max, onProgress: walk.onProgress, signal: walk.signal }).finally(walk.done);
      deps.observe?.("impact", { report: r.report, subtree });
      const fmt = (n: number) => n.toLocaleString("en-US");
      // Never suggest more than one check reads (the tool would refuse it).
      const beyond = `one check reads at most ${fmt(MAX_SUBFOLDERS)}, so check its subfolders for the rest`;
      const next = (n: number) =>
        n <= MAX_SUBFOLDERS
          ? `ask for subfolders: ${n} to check all (${minutes(n)})`
          : max < MAX_SUBFOLDERS
            ? `ask for subfolders: ${MAX_SUBFOLDERS} to check the first ${fmt(MAX_SUBFOLDERS)} (${minutes(MAX_SUBFOLDERS)}); ${beyond}`
            : beyond;
      const large = !subtree.truncated
        ? ""
        : known && known > max
          ? `Large folder: about ${fmt(known)} subfolders in the Dashboard crawl. Checked the first ${fmt(max)} live (${minutes(max)} at ~${PER_SECOND} a second); the rest are not verified — ${next(known)}.\n\n`
          : `Large folder: more than ${fmt(max)} subfolders. Checked the first ${fmt(max)} live; the rest are not verified — ${max < MAX_SUBFOLDERS ? `ask for more subfolders (up to ${fmt(MAX_SUBFOLDERS)}, ~${PER_SECOND} a second) to check them` : beyond}.\n\n`;
      return text(`${large}${renderCloseReport(r.report, subtree)}\n\n${await graphReuseSection(deps, r.report, subtree, crawled)}`);
    },
  );
}
