/**
 * Who is using the page, as /api/session says:
 * - "local": a browser on this PC itself.
 * - "admin": the owner, through the public address with the access password.
 * - "member": a 用户管理 user at their own address. They only see their own folder's sessions and none of the
 *   PC-wide tools (terminal, plugins, remote access, models).
 */
export type Role = "local" | "admin" | "member";

export interface MemberInfo {
  slug: string;
  name: string;
}

let current: Role = "local";
let member: MemberInfo | null = null;
let account: MemberInfo | null = null;
let owner: MemberInfo | null = null;

export function setRole(role: Role, user: MemberInfo | null = null, pcOwner: MemberInfo | null = null): void {
  current = role;
  member = user;
  account = user;
  owner = pcOwner;
  // The browser tab is named after whoever is signed in (their display name, else their user id), so several
  // people's tabs, or one person's tabs at several desks, can be told apart. With nobody signed in it is the user
  // this computer is named after, and failing that the product's name, as index.html has it.
  const person = account ?? owner;
  if (typeof document !== "undefined") document.title = (person ? person.name || person.slug : "").trim() || "MirrorMixCloud";
}

export const currentRole = (): Role => current;
/** Named admins manage accounts but still work in their own project space. */
export const isMember = (): boolean => current === "member" || account !== null;
export const isLocal = (): boolean => current === "local";
export const currentMember = (): MemberInfo | null => member;
/** Whoever is signed in at an address of their own, admin or not. Nobody, on this PC itself. */
export const currentUser = (): MemberInfo | null => account;
/** The 用户管理 user this computer is named after, when there is one: whose desk it is when nobody is signed in. */
export const currentOwner = (): MemberInfo | null => owner;
/**
 * The name settings shows for this desk: the signed-in user's display name, else the user this PC is named after,
 * else the computer's own name. Empty while none of them is known yet.
 */
export function deskName(host: string): string {
  const person = account ?? owner;
  return ((person ? person.name || person.slug : "") || host).trim();
}
