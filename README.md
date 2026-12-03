<a id="readme-top"></a>
<div align="center">

<picture><source media="(prefers-reduced-motion: reduce)" srcset="docs/media/banner.jpg"><img src="docs/media/banner.webp" alt="Implementing an MCP for Autodesk FORMA: Automating users’ requests in seconds. Forma MCP, DevCon 2027 class evidence, Pedro Bermea, Grupo Hermosillo." width="100%"></picture>

**Imagine we could fulfill those requests in a matter of seconds by just chatting with an AI assistant that can execute those requests for us.**

<a href="#what-the-class-teaches"><img src="docs/media/readme/btn-objectives.png" alt="What the class teaches" height="44"></a>&nbsp;&nbsp;<a href="#demo"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/media/readme/btn-walk-dark.png"><img src="docs/media/readme/btn-walk-light.png" alt="Watch the walkthrough" height="44"></picture></a>

[How it works](#how-it-works) · [Requests and tools](#requests-and-tools) · [Key code](#what-the-class-teaches) · [Design decisions](#design-decisions) · [Repository](#repository) · [References](#references)

</div>

<table align="center"><tr>
<td align="center" width="20%"><h3>3</h3><sub>LEARNING&nbsp;OBJECTIVES</sub></td>
<td align="center" width="20%"><h3>3</h3><sub>PROVEN&nbsp;IN&nbsp;CODE</sub></td>
<td align="center" width="20%"><h3>26</h3><sub>SOURCE&nbsp;FILES</sub></td>
<td align="center" width="20%"><h3>2,953</h3><sub>LINES&nbsp;OF&nbsp;CODE</sub></td>
<td align="center" width="20%"><h3>6</h3><sub>APS&nbsp;SERVICES</sub></td>
</tr></table>

## Overview

Autodesk Forma contains multiple tools that we use almost every day; those tools have a real impact across multiple departments, even on-site. Because of the nature of how unpredictable a project can be, and how many departments can interact with the platform, we could end up with multiple requests from different projects that require us to use different tools. And those requests can take quite some time to solve depending on the complexity of the issue. Imagine we could fulfill those requests in a matter of seconds by just chatting with an AI assistant that can execute those requests for us. That is exactly why we ended up developing this MCP, which everyone in our company can access, while the user's role determines which tools are available. This development helps us skip repetitive, time-consuming tasks and lets us focus on more important things. If you want to learn more about how we accomplish this, we will be thrilled to have you in our session.

- **Speaker:** Pedro Bermea, Hermosillo
- **Event:** Autodesk DevCon 2027, class proposal
- **Stack:** TypeScript on Node.js with the MCP TypeScript SDK; a local window that runs each user’s own Claude Code; Vitest tests

## Demo

<p align="center"><picture><source media="(prefers-reduced-motion: reduce)" srcset="docs/media/poster.jpg"><img src="docs/media/preview.webp" alt="A walkthrough of the ACC Assistant window: Sign in with Autodesk, the start screen with audits and everyday requests, a project audit scoring 53 of 100, the written scoring standard, an approved folder change from Full control to Edit, and an off-topic question answered without AI." width="100%"></picture></p>

<sub>Stills from the class recording on a live ACC project: sign-in, the start screen, a project audit and its scoring standard, an approved folder change and an off-topic question. Project and people names are hidden.</sub>

<div align="right"><sub><a href="#readme-top">Back to top</a></sub></div>

## Requests and tools

Each routine request maps to one tool. The window offers the same starts as recipes (MCP prompts): `close_request`, `add_person`, `audit_project`, `who_can_see` and `how_was_it_done`.

| Request | Tool | What it answers or prepares |
| --- | --- | --- |
| “Give this person access to this folder” | `close_request_report` | Who already has access and through which role, the folder’s subfolders checked live, and what needs a decision |
| “Who can see this folder?” | `folder_access` | Every member who can open it now, by level and how: a role, their own row, their company, or a project admin’s automatic access |
| “Audit the whole project” | `project_red_flags` | A 0–100 score from the written standard, with every red flag grouped by subject |
| “What does each role open?” | `role_map` | Every role held in the project, its live member count and the folders it opens |
| “Add a person”, “Change a role”, “Grant a folder” | `propose_add_member`, `propose_role_change`, `propose_folder_grant` | A stored preview of the exact change; nothing is written yet |
| “Undo that change” | `propose_revert` | A preview that puts the earlier state back |
| “Apply it” | `request_apply` | Asks the person to approve the exact preview; only then is ACC changed and read back |

<div align="right"><sub><a href="#readme-top">Back to top</a></sub></div>

## What the class teaches

| # | Learning objective | Evidence |
| :-: | --- | --- |
| 1 | Identify routine Forma requests the MCP can handle and match each request to the tool that carries it out. | <img src="docs/media/readme/pill-code.png" alt="Proven in code" height="20"><br>[`server.ts`](server.ts) · [`recipes.ts`](knowledge/recipes.ts) · [`close.ts`](tools/close.ts) · [`folderAccess.ts`](tools/folderAccess.ts) · [`redFlags.ts`](tools/redFlags.ts) · [`roleMap.ts`](tools/roleMap.ts) · [`propose.ts`](tools/propose.ts) |
| 2 | Determine how end users interact with MCP and how user permissions impact available tool scopes. | <img src="docs/media/readme/pill-code.png" alt="Proven in code" height="20"><br>[`signin.ts`](app/signin.ts) · [`config.ts`](config.ts) · [`claude.ts`](app/claude.ts) · [`approve.ts`](app/approve.ts) · [`gate.ts`](changes/gate.ts) |
| 3 | Evaluate data exposure risks when using AI agents with Forma and identify safeguards to protect your project data. | <img src="docs/media/readme/pill-code.png" alt="Proven in code" height="20"><br>[`scope.ts`](app/scope.ts) · [`claude.ts`](app/claude.ts) · [`preview.ts`](changes/preview.ts) · [`apply.ts`](changes/apply.ts) · [`instructions.ts`](knowledge/instructions.ts) |

Key code, from the files above:

<details>
<summary><b>Only a person approves: the exact stored preview, once.</b> <code>gate.ts</code>, lines 8-27</summary>

```typescript
/**
 * Ask the human — never the model — to approve the exact stored preview. Uses MCP elicitation
 * (a dialog the client shows the user) unless the gate is forced to the terminal or the client
 * cannot elicit. A recorded approval is bound to the preview hash and usable once.
 */
export async function askApproval(server: McpServer, history: History, p: Proposal, mode: GateMode): Promise<GateResult> {
  if (mode === "app") return "app"; // the window shows the card; only a click there approves
  if (mode === "terminal" || !server.server.getClientCapabilities()?.elicitation) return "terminal";
  const plan = p.payload as Plan; // kind and phrase from the hash-protected payload, not the editable columns
  const written = plan.approvalKind === "written";
  const res = await server.server.elicitInput({
    message: `${p.preview}\n\nProposal ${p.id}`,
    requestedSchema: written
      ? { type: "object", properties: { phrase: { type: "string", title: `Type exactly: ${plan.writtenPhrase}` } }, required: ["phrase"] }
      : { type: "object", properties: { apply: { type: "boolean", title: "Apply this change to ACC" } }, required: ["apply"] },
  }, { timeout: 10 * 60_000 }); // the SDK default (60 s) drops a slower click
  if (res.action !== "accept") return "declined";
  if (written ? res.content?.phrase !== plan.writtenPhrase : res.content?.apply !== true) return written ? "mismatch" : "declined";
  return (await history.recordApproval(p.id, p.previewHash, "elicitation")) ? "approved" : "already";
}
```

[View lines 8-27 on GitHub](changes/gate.ts#L8-L27)

</details>

<details>
<summary><b>Claude runs with no settings, no built-in tools and only this server’s ACC tools.</b> <code>claude.ts</code>, lines 35-52</summary>

```typescript
export function claudeArgs(o: ClaudeOptions): string[] {
  return [
    "-p",
    "--input-format", "stream-json",
    "--output-format", "stream-json",
    "--verbose",
    "--include-partial-messages",
    "--setting-sources", "",
    "--strict-mcp-config",
    "--mcp-config", o.mcpConfigPath,
    "--tools", "",
    "--allowedTools", "mcp__acc",
    "--disable-slash-commands",
    "--system-prompt", o.systemPrompt,
    "--model", o.model,
    ...(o.resume ? ["--resume", o.resume] : []),
  ];
}
```

[View lines 35-52 on GitHub](app/claude.ts#L35-L52)

</details>

<details>
<summary><b>Plainly off-topic requests never reach the model.</b> <code>scope.ts</code>, lines 17-20</summary>

```typescript
export function outOfScope(text: string): boolean {
  const t = plain(text);
  return OFF_TOPIC.some((re) => re.test(t)) && !ACC_WORDS.test(t);
}
```

[View lines 17-20 on GitHub](app/scope.ts#L17-L20)

</details>

<details>
<summary><b>The audit score: 100 minus each flag’s points, up to its cap.</b> <code>flags.ts</code>, lines 34-45</summary>

```typescript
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
```

[View lines 34-45 on GitHub](audit/flags.ts#L34-L45)

</details>

<div align="right"><sub><a href="#readme-top">Back to top</a></sub></div>

## How it works

<picture><source media="(prefers-color-scheme: dark)" srcset="docs/media/diagram-dark.png"><img src="docs/media/diagram-light.png" alt="How it works: The window (sign in with Autodesk; off-topic requests answered without AI), then Claude with ACC tools only (the user's own subscription, no built-in tools or other servers), then the ACC MCP server (tools read live ACC; a change becomes a stored preview), then APS live ACC data (Data Management, ACC Admin and folder permissions), then Human approval (a click or a typed phrase on the exact preview, then apply and re-read)." width="100%"></picture>

| APS API | Used for |
| --- | --- |
| Authentication API (OAuth 2.0, 3-legged with PKCE) | Sign in with Autodesk: confirms who sits at the window |
| User Profile API | The signed-in account’s name and email |
| Data Management API | The hub’s projects, each folder and its subfolders |
| ACC Admin API | Project members with their roles, companies and status |
| Account Admin API | A project’s industry roles and companies |
| Document Management API, folder permissions | Which roles, companies and people hold which level on a folder |

<div align="right"><sub><a href="#readme-top">Back to top</a></sub></div>

## Design decisions

- **Only a person approves.** Claude can prepare a change but cannot approve it: approval is a click on the window’s card, an MCP dialog or the terminal, bound to the preview’s hash and usable once. [`gate.ts`](changes/gate.ts) · [`approve.ts`](app/approve.ts) · [`preview.ts`](changes/preview.ts)
- **Writes stay off until the launching shell turns them on.** `ACC_MCP_WRITES`, the approval mode and role replacement are read only from the shell that started the process; the same names in `.env` are dropped. [`config.ts`](config.ts)
- **Claude sees only ACC tools.** The window runs the user’s own Claude Code with no settings, hooks, plugins, skills, project instructions, built-in tools or other MCP servers, and removes the environment keys that would move it off the user’s own subscription. [`claude.ts`](app/claude.ts)
- **The window knows who is there.** Sign in with Autodesk must return the account the assistant runs with; only the name and email are kept, for 30 days, and the access token is read once and dropped. [`signin.ts`](app/signin.ts)
- **Off topic stays local.** A request plainly about something else (weather, jokes, sports) that names nothing of ACC is answered by the window without starting a Claude turn. [`scope.ts`](app/scope.ts)
- **Re-check before writing.** Apply refuses when the role’s holders changed after the preview, so a grant cannot reach people the approver did not see. [`apply.ts`](changes/apply.ts)
- **A written standard.** The audit starts at 100 and each red flag costs its points per finding, up to its cap; grades run from A (90 and up) to F (below 60). The table in `flags.ts` is the standard. [`flags.ts`](audit/flags.ts)

<div align="right"><sub><a href="#readme-top">Back to top</a></sub></div>

## Repository

<details>
<summary>Folder tree</summary>

```text
__tests__/
├── app-scope.test.ts
├── audit-score.test.ts
└── gate.test.ts
acc/
└── read.ts
app/
├── approve.ts
├── claude.ts
├── scope.ts
└── signin.ts
aps/
├── client.ts
└── scopes.ts
audit/
└── flags.ts
changes/
├── apply.ts
├── gate.ts
├── plan.ts
└── preview.ts
knowledge/
├── instructions.ts
└── recipes.ts
tools/
├── apply.ts
├── close.ts
├── folderAccess.ts
├── propose.ts
├── redFlags.ts
└── roleMap.ts
config.ts
main.ts
server.ts
```

</details>

| File | Language | Lines | Role |
| --- | --- | --: | --- |
| [`main.ts`](main.ts) | TypeScript | 31 | Starts the MCP server over stdio, on the user’s own Autodesk login. |
| [`server.ts`](server.ts) | TypeScript | 81 | Builds the server: registers every tool and recipe, and `whoami`. |
| [`config.ts`](config.ts) | TypeScript | 48 | The allowed users, the approval mode and the safety switches that keep writes off. |
| [`instructions.ts`](knowledge/instructions.ts) | TypeScript | 55 | The house rules sent to the client on connect: reads first, a change only after the user approves its preview. |
| [`recipes.ts`](knowledge/recipes.ts) | TypeScript | 98 | The five workflows as MCP prompts (slash commands in Claude Code and Claude Desktop). |
| [`close.ts`](tools/close.ts) | TypeScript | 92 | `close_request_report`: closes an access request with the subfolders checked live. |
| [`folderAccess.ts`](tools/folderAccess.ts) | TypeScript | 135 | `folder_access`: who can open a folder now, by level and how. |
| [`redFlags.ts`](tools/redFlags.ts) | TypeScript | 218 | `project_red_flags`: the project audit, scored against the written standard. |
| [`roleMap.ts`](tools/roleMap.ts) | TypeScript | 109 | `role_map`: every held role with what it opens and its live member count. |
| [`propose.ts`](tools/propose.ts) | TypeScript | 319 | The `propose_*` tools: each change becomes a stored preview. |
| [`apply.ts`](tools/apply.ts) | TypeScript | 46 | `request_apply`: asks for approval of a stored preview. |
| [`flags.ts`](audit/flags.ts) | TypeScript | 84 | The red-flag table and the score: what each flag is, why it matters, its points and cap. |
| [`plan.ts`](changes/plan.ts) | TypeScript | 185 | Turns an assessment into a change plan; never drops an action without a written approval. |
| [`preview.ts`](changes/preview.ts) | TypeScript | 66 | The preview a person approves and its hash. |
| [`gate.ts`](changes/gate.ts) | TypeScript | 27 | Asks the human, never the model, to approve the exact preview. |
| [`apply.ts`](changes/apply.ts) | TypeScript | 306 | Applies an approved change, re-checks what changed since, and reads ACC back. |
| [`signin.ts`](app/signin.ts) | TypeScript | 150 | Sign in with Autodesk (3-legged, PKCE) for the window. |
| [`claude.ts`](app/claude.ts) | TypeScript | 297 | Runs the user’s own Claude Code headless with only the ACC tools. |
| [`scope.ts`](app/scope.ts) | TypeScript | 30 | Off-topic requests the window answers itself. |
| [`approve.ts`](app/approve.ts) | TypeScript | 44 | The approval card’s click: the only route to apply from the window. |
| [`read.ts`](acc/read.ts) | TypeScript | 130 | Live ACC reads: projects, folders, subfolders, permissions, members, roles and companies. |
| [`client.ts`](aps/client.ts) | TypeScript | 176 | The APS client: a token per operation, paging, retries on rate limits and server errors, and errors that keep their real cause. |
| [`scopes.ts`](aps/scopes.ts) | TypeScript | 18 | The Autodesk scopes each operation needs. |
| [`app-scope.test.ts`](__tests__/app-scope.test.ts) | TypeScript | 36 | Tests for the off-topic guard. |
| [`audit-score.test.ts`](__tests__/audit-score.test.ts) | TypeScript | 37 | Tests for the audit score. |
| [`gate.test.ts`](__tests__/gate.test.ts) | TypeScript | 135 | Tests for the approval gate. |

<div align="right"><sub><a href="#readme-top">Back to top</a></sub></div>

## Screenshots

<table>
<tr>
<td width="50%" valign="top"><img src="docs/media/readme/fig-1.jpg" alt="The ACC Assistant sign-in card: Sign in with Autodesk, reads ACC live with your account's access, nothing changes until you approve a slip, runs on this PC only." width="100%"><br><sub><b>Fig. 1</b> Sign in with Autodesk: reads with your own access; nothing changes until you approve.</sub></td>
<td width="50%" valign="top"><img src="docs/media/readme/fig-2.jpg" alt="The start screen: a project picker, an Audit section (audit a project, project facts) and Everyday requests (close an access request, who can see a folder)." width="100%"><br><sub><b>Fig. 2</b> The start screen: pick a project, then an audit or an everyday request.</sub></td>
</tr>
<tr>
<td width="50%" valign="top"><img src="docs/media/readme/fig-3.jpg" alt="A project audit scoring 53 of 100, with points lost by subject (permissions, roles, members, companies, folders, project) and the first red flags listed." width="100%"><br><sub><b>Fig. 3</b> A project audit: 53 of 100, points lost by subject, every red flag listed.</sub></td>
<td width="50%" valign="top"><img src="docs/media/readme/fig-4.jpg" alt="How the score works: the written standard, one row per red flag with its points per finding, its cap and the points this project lost." width="100%"><br><sub><b>Fig. 4</b> How the score works: the written standard, flag by flag.</sub></td>
</tr>
<tr>
<td width="50%" valign="top"><img src="docs/media/readme/fig-5.jpg" alt="An applied approval slip: the Compras role on the Estimaciones folder lowered from Full control to Edit, 9 members reached, 0 gain access, reversible, with warnings that the folder looks sensitive." width="100%"><br><sub><b>Fig. 5</b> An approved slip: Full control lowered to Edit for one role, reversible.</sub></td>
<td width="50%" valign="top"><img src="docs/media/readme/fig-6.jpg" alt="An off-topic question about the weather answered by the window: it only helps with ACC; answered by the window, no AI used." width="100%"><br><sub><b>Fig. 6</b> Off topic: answered by the window, no AI used.</sub></td>
</tr>
</table>

<sub>From the class recording on a live ACC project. Project and people names are hidden.</sub>

<div align="right"><sub><a href="#readme-top">Back to top</a></sub></div>

## References

1. [Model Context Protocol: introduction](https://modelcontextprotocol.io/docs/getting-started/intro), modelcontextprotocol.io
2. [Model Context Protocol: elicitation](https://modelcontextprotocol.io/specification/2025-06-18/client/elicitation), modelcontextprotocol.io
3. [The MCP TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk), GitHub
4. [Claude Code: run it programmatically (headless)](https://code.claude.com/docs/en/headless), Anthropic
5. [Get a 3-legged token with PKCE](https://aps.autodesk.com/en/docs/oauth/v2/tutorials/get-3-legged-token-pkce/), Autodesk Platform Services
6. [ACC Admin API: GET project users](https://aps.autodesk.com/en/docs/acc/v1/reference/http/admin-projectsprojectId-users-GET/), Autodesk Platform Services
7. [Data Management API developer’s guide](https://aps.autodesk.com/en/docs/data/v2/developers_guide/overview/), Autodesk Platform Services
8. [Document Management API: GET folder permissions](https://aps.autodesk.com/en/docs/acc/v1/reference/http/document-management-projects-project_id-folders-folder_id-permissions-GET/), Autodesk Platform Services

## Related classes

<table>
<tr>
<td width="50%" valign="top"><a href="https://github.com/hmocoreinnovation/qaqc-devcon2027"><img src="docs/media/readme/related-qaqc.jpg" alt="AI Plan Scan — Vector PDF Architectural Revision Comparator" width="100%"></a><br><b><a href="https://github.com/hmocoreinnovation/qaqc-devcon2027">AI Plan Scan — Vector PDF Architectural Revision Comparator</a></b><br><sub><a href="https://github.com/hmocoreinnovation/qaqc-devcon2027">Code on GitHub</a></sub></td>
<td width="50%" valign="top"><a href="https://github.com/hmocoreinnovation/revitmcp-devcon2027"><img src="docs/media/readme/related-revitmcp.jpg" alt="Revit MCP — BIM Model Health & Template Compliance Tool" width="100%"></a><br><b><a href="https://github.com/hmocoreinnovation/revitmcp-devcon2027">Revit MCP — BIM Model Health & Template Compliance Tool</a></b><br><sub><a href="https://github.com/hmocoreinnovation/revitmcp-devcon2027">Code on GitHub</a></sub></td>
</tr>
<tr>
<td width="50%" valign="top"><a href="https://formaspatialgraph-devcon2027.pages.dev"><img src="docs/media/readme/related-formasptialgraph.jpg" alt="Spot Red Flags in Autodesk Forma with 2D and 3D Activity Embeddings" width="100%"></a><br><b><a href="https://formaspatialgraph-devcon2027.pages.dev">Spot Red Flags in Autodesk Forma with 2D and 3D Activity Embeddings</a></b><br><sub><a href="https://github.com/hmocoreinnovation/formasptialgraph-devcon2027">Code on GitHub</a></sub></td>
<td width="50%" valign="top"><a href="https://immersiveviewer-devcon2027.pages.dev"><img src="docs/media/readme/related-immersiveviewer.jpg" alt="Immersive Viewer: Create Forma Issues Inside Unreal Engine with the Model Coordination API" width="100%"></a><br><b><a href="https://immersiveviewer-devcon2027.pages.dev">Immersive Viewer: Create Forma Issues Inside Unreal Engine with the Model Coordination API</a></b><br><sub><a href="https://github.com/hmocoreinnovation/immersiveviewer-devcon2027">Code on GitHub</a></sub></td>
</tr>
<tr>
<td width="50%" valign="top"><a href="https://formasequence-devcon2027.pages.dev"><img src="docs/media/readme/related-formasequence.jpg" alt="Forma Sequence: Build Your Construction Sequence in Revit. Play It Back with APS." width="100%"></a><br><b><a href="https://formasequence-devcon2027.pages.dev">Forma Sequence: Build Your Construction Sequence in Revit. Play It Back with APS.</a></b><br><sub><a href="https://github.com/hmocoreinnovation/formasequence-devcon2027">Code on GitHub</a></sub></td>
<td width="50%"></td>
</tr>
</table>

## Notice

<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/logo_core_dark.png">
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/logo_core_light.png">
    <img alt="Grupo Hermosillo — Core Innovation" src="docs/assets/logo_core_light.png" height="64">
  </picture>
</div>

This repository supports a class proposal for Autodesk DevCon 2027. It holds a curated selection of the source files behind the class, as built at Hermosillo, and does not build or run on its own. Account and project identifiers and the list of allowed users are read from environment variables or replaced with placeholders; credentials are never stored in code.

© 2026 Hermosillo. All rights reserved.
