import type { MemberInfo, Role } from "./role";

/** A status check can succeed while reporting no login. Also understands earlier servers. */
export async function readAuthStatus(
  response: Response,
): Promise<{ authenticated: boolean; signedIn: boolean; passwordSet: boolean; role: Role; user: MemberInfo | null }> {
  if (response.status === 404) return { authenticated: true, signedIn: false, passwordSet: true, role: "local", user: null };
  const body = (await response.json().catch(() => ({}))) as {
    authenticated?: boolean;
    ok?: boolean;
    signedIn?: boolean;
    passwordSet?: boolean;
    role?: unknown;
    user?: { slug?: unknown; name?: unknown };
  };
  // An earlier server says nothing of roles: whoever is let in is the owner.
  const role: Role = body.role === "member" || body.role === "admin" || body.role === "local" ? body.role : body.signedIn === true ? "admin" : "local";
  const user =
    role === "member" && body.user && typeof body.user.slug === "string"
      ? { slug: body.user.slug, name: typeof body.user.name === "string" && body.user.name ? body.user.name : body.user.slug }
      : null;
  return {
    authenticated: response.ok && (body.authenticated === true || (body.authenticated === undefined && body.ok === true)),
    // Only a visit through the public address signs in; on this PC there is nothing to sign out of.
    signedIn: body.signedIn === true,
    passwordSet: body.passwordSet !== false,
    role,
    user,
  };
}
