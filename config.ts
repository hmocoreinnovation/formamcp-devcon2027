import path from "node:path";

export const APS_BASE = "https://developer.api.autodesk.com";
export const ACC_WEB_BASE = "https://acc.autodesk.com";
/** Hermosillo hub (ACC account). */
export const ACCOUNT_ID = process.env.ACC_ACCOUNT_ID ?? "";
export const REGION = "US";

/** Playwright storageState written by scripts/accds-login.cjs (password-equivalent; never logged). */
export function sessionPath(): string {
  return process.env.ACC_SESSION_PATH || path.join(process.cwd(), "scratch", "acc-session.json");
}

/** The people the assistant works for (spec: nobody else), from ACC_ALLOWED_USERS (comma-separated emails). */
export const ALLOWED_USERS: readonly string[] = (process.env.ACC_ALLOWED_USERS ?? "")
  .split(",")
  .map((e) => e.trim().toLowerCase())
  .filter(Boolean);
export function isAllowedUser(email: string): boolean {
  return (ALLOWED_USERS as readonly string[]).includes(email.trim().toLowerCase());
}

/** How a human approves: MCP dialog, own terminal, or the card in the ACC Assistant window. */
export type GateMode = "elicit" | "terminal" | "app";

/** Terminal approval is the default until V2 proves the dialog reaches the user in their real setup. */
export function gateMode(): "elicit" | "terminal" {
  return process.env.ACC_MCP_GATE === "elicit" ? "elicit" : "terminal";
}

/** Safety switches may only come from the shell that launched the process, never from .env. */
export const SAFETY_FLAGS = ["ACC_MCP_WRITES", "ACC_MCP_GATE", "ACC_MCP_ROLE_REPLACE_VERIFIED"] as const;
export function scrubDotenvSafetyFlags(env: Record<string, string | undefined>, shellBefore: Record<string, string | undefined>): void {
  for (const key of SAFETY_FLAGS) if (shellBefore[key] === undefined) delete env[key];
}
export function snapshotSafetyFlags(): Record<string, string | undefined> {
  return Object.fromEntries(SAFETY_FLAGS.map((k) => [k, process.env[k]]));
}

/** Role replacement is offered only after its behaviour is verified on a scratch member (V4). */
export function roleReplaceVerified(): boolean {
  return process.env.ACC_MCP_ROLE_REPLACE_VERIFIED === "1";
}

/** ACC writes stay off unless explicitly enabled (Milestone 2, after the Write-Enable Checklist). */
export function writesEnabled(): boolean {
  return process.env.ACC_MCP_WRITES === "1";
}
