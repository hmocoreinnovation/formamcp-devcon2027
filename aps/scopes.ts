/** Autodesk scopes each operation needs (spec Revision 2: scopes per operation). */
export type Operation = "folders.read" | "permissions.write" | "members.read" | "members.write" | "projects.read";

export const OPERATION_SCOPES: Record<Operation, string> = {
  "folders.read": "data:read",
  "permissions.write": "data:read data:write",
  "members.read": "account:read",
  "members.write": "account:read account:write",
  "projects.read": "data:read",
};

export const OPERATIONS = Object.keys(OPERATION_SCOPES) as Operation[];

/** Scopes the operation needs that the held scope string lacks. */
export function missingScopes(held: string, op: Operation): string[] {
  const have = new Set(held.split(/\s+/).filter(Boolean));
  return OPERATION_SCOPES[op].split(" ").filter((s) => !have.has(s));
}
