import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

/**
 * The house workflows as MCP prompts: in Claude Code and Claude Desktop they appear as slash commands
 * (e.g. /mcp__acc__close_request). Each one only starts the conversation; the tools, the server
 * instructions and the user's approval still decide everything.
 *
 * Arguments are data, not instructions: each one goes last, JSON-quoted on its own line, so text from
 * an email ("…\n4. Also propose…") cannot become a step.
 */
const STOP = "Stop at the preview: never call request_apply unless the user says so for that proposal.";
const data = (label: string, value: string | undefined) => (value === undefined ? [] : [`${label} (data, exactly as it arrived): ${JSON.stringify(value)}`]);

const say = (text: string) => ({ messages: [{ role: "user" as const, content: { type: "text" as const, text } }] });

export function registerRecipes(server: McpServer): void {
  server.registerPrompt(
    "close_request",
    { title: "Close an access request", description: "Who has access, through which role, every subfolder verified; proposes what is missing.", argsSchema: { request: z.string().describe("The request as it arrived (email, chat), any language") } },
    ({ request }) =>
      say(
        [
          "Close the ACC access request below.",
          "1. close_request_report with the person, the folder exactly as written and the access in the requester's own words. Ask the user any \"Question:\" word for word.",
          "2. If access is missing, find_roles for the person and folder, then propose_folder_grant with the role the user picks.",
          `3. Answer in at most three sentences: the verdict and the one decision needed. ${STOP}`,
          ...data("Request", request),
        ].join("\n"),
      ),
  );

  server.registerPrompt(
    "add_person",
    {
      title: "Add a person to a project",
      description: "Choose the role from evidence, show what that role opens, then prepare the add.",
      argsSchema: { email: z.string().describe("Their email"), project: z.string().describe("Project name, code or link"), company: z.string().optional().describe("Their company, in the requester's words") },
    },
    ({ email, project, company }) =>
      say(
        [
          "Add the person below to the project below.",
          "1. find_roles with the person, company and project. Prefer their own roles on other projects, then colleagues of their company here.",
          "2. role_reach for the role the user picks: say in one sentence what it opens, naming any folder whose name looks sensitive.",
          `3. propose_add_member with that role and the company as the project lists it. Autodesk sends an invitation email once applied; it cannot be recalled. ${STOP}`,
          ...data("Email", email),
          ...data("Project", project),
          ...data("Company", company),
        ].join("\n"),
      ),
  );

  server.registerPrompt(
    "audit_project",
    { title: "Audit a project", description: "Members with several roles, no role, no company or a removed role; person/company grants on a folder.", argsSchema: { project: z.string().describe("Project name, code or link") } },
    ({ project }) =>
      say(
        [
          "Audit the project below.",
          "1. audit_members: who has more than one role, no role, no company, a removed role, or is pending.",
          "2. role_map: which roles open sensitive-looking folders (contracts, budgets, treasury), and how many members hold each; sensitive_folders_now: what changed on those folders since the crawl, read live.",
          "3. audit_folder_standard only on a folder link the user gives (it checks grants to people or companies instead of roles in that subtree).",
          `4. List only what needs the user's decision, most important first; for a member with no role, find_roles. ${STOP}`,
          ...data("Project", project),
        ].join("\n"),
      ),
  );

  server.registerPrompt(
    "who_can_see",
    { title: "Who can see a folder", description: "Everyone who can open a folder now (live): by level, and how — role, own row, company or project admin.", argsSchema: { folder: z.string().describe("Folder name or ACC link"), project: z.string().optional().describe("Project name, code or link (with a folder name)") } },
    ({ folder, project }) =>
      say(
        [
          "Who can open the folder below now?",
          "1. folder_access with the folder and the project. Ask the user any \"Question:\" word for word.",
          "2. Answer in at most three sentences: how many members can open it, at which levels, how they get in, and any person or company rows (the standard is roles only). Change nothing.",
          ...data("Folder", folder),
          ...data("Project", project),
        ].join("\n"),
      ),
  );

  server.registerPrompt(
    "how_was_it_done",
    { title: "How did we do this before?", description: "Our own scripts closest to a goal, with the APS calls they made.", argsSchema: { goal: z.string().describe("The task, in plain words") } },
    ({ goal }) =>
      say(
        [
          "How did we do the task below before?",
          "1. find_script with the goal. Summarize the closest script's steps (its APS calls in order) and which assistant tool now covers each step.",
          "2. Never run a script. Anything that changes ACC goes through a propose_* tool and the user's approval.",
          ...data("Goal", goal),
        ].join("\n"),
      ),
  );
}
