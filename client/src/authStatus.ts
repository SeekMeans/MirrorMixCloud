import type { MemberInfo, Role } from "./role";

/** A status check can succeed while reporting no login. Also understands earlier servers. */
export async function readAuthStatus(
  response: Response,
): Promise<{ authenticated: boolean; signedIn: boolean; passwordSet: boolean; role: Role; user: MemberInfo | null; owner: MemberInfo | null }> {
  if (response.status === 404) return { authenticated: true, signedIn: false, passwordSet: true, role: "local", user: null, owner: null };
  const body = (await response.json().catch(() => ({}))) as {
    authenticated?: boolean;
    ok?: boolean;
    signedIn?: boolean;
    passwordSet?: boolean;
    role?: unknown;
    user?: { slug?: unknown; name?: unknown };
    owner?: { slug?: unknown; name?: unknown };
  };
  /** A user as the server names them: the display name where there is one, the identifier otherwise. */
  const named = (value: { slug?: unknown; name?: unknown } | undefined): MemberInfo | null =>
    value && typeof value.slug === "string" ? { slug: value.slug, name: typeof value.name === "string" && value.name ? value.name : value.slug } : null;
  // An earlier server says nothing of roles: whoever is let in is the owner.
  const role: Role = body.role === "member" || body.role === "admin" || body.role === "local" ? body.role : body.signedIn === true ? "admin" : "local";
  // An admin is signed in as themselves too, so their own name is kept; only 用户管理 itself asks for a member.
  const user = role === "member" || role === "admin" ? named(body.user) : null;
  return {
    authenticated: response.ok && (body.authenticated === true || (body.authenticated === undefined && body.ok === true)),
    // Only a visit through the public address signs in; on this PC there is nothing to sign out of.
    signedIn: body.signedIn === true,
    passwordSet: body.passwordSet !== false,
    role,
    user,
    owner: named(body.owner),
  };
}
