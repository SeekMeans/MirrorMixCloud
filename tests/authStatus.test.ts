import { describe, expect, it } from "vitest";
import { readAuthStatus } from "../client/src/authStatus";

describe("login status response compatibility", () => {
  it("keeps the login page visible for a successful anonymous status response", async () => {
    expect(await readAuthStatus(new Response(JSON.stringify({ ok: true, authenticated: false, signedIn: false, passwordSet: false })))).toMatchObject({ authenticated: false, signedIn: false, passwordSet: false });
    expect(await readAuthStatus(new Response(JSON.stringify({ ok: true, authenticated: true, signedIn: true })))).toMatchObject({ authenticated: true, signedIn: true, passwordSet: true });
  });

  it("understands the old 401 status and earlier authenticated responses", async () => {
    expect(await readAuthStatus(new Response('{"username":"Ada"}', { status: 401 }))).toMatchObject({ authenticated: false, signedIn: false, passwordSet: true });
    expect(await readAuthStatus(new Response('{"ok":true}'))).toMatchObject({ authenticated: true, signedIn: false, passwordSet: true });
    expect(await readAuthStatus(new Response(null, { status: 404 }))).toMatchObject({ authenticated: true, signedIn: false, passwordSet: true });
  });

  it("keeps the name of whoever the desk belongs to", async () => {
    const body = (extra: object) => new Response(JSON.stringify({ ok: true, authenticated: true, signedIn: true, ...extra }));
    // A member and an admin are both signed in as themselves, so both keep their display name.
    expect(await readAuthStatus(body({ role: "member", user: { slug: "yufan", name: "余帆" } }))).toMatchObject({ user: { slug: "yufan", name: "余帆" } });
    expect(await readAuthStatus(body({ role: "admin", user: { slug: "songsong", name: "成松松" } }))).toMatchObject({ user: { slug: "songsong", name: "成松松" } });
    // Without a display name of their own, the identifier stands in.
    expect(await readAuthStatus(body({ role: "member", user: { slug: "yufan" } }))).toMatchObject({ user: { slug: "yufan", name: "yufan" } });
    // On this PC nobody is signed in; the user it is named after comes separately.
    const local = await readAuthStatus(body({ role: "local", owner: { slug: "songsong", name: "成松松" } }));
    expect(local.user).toBeNull();
    expect(local.owner).toEqual({ slug: "songsong", name: "成松松" });
    // An earlier server sends neither.
    expect(await readAuthStatus(body({ role: "local" }))).toMatchObject({ user: null, owner: null });
  });

  it("keeps an error or malformed response out of the authenticated app", async () => {
    expect((await readAuthStatus(new Response('{"authenticated":true}', { status: 500 }))).authenticated).toBe(false);
    expect((await readAuthStatus(new Response('invalid'))).authenticated).toBe(false);
    expect((await readAuthStatus(new Response('{}'))).authenticated).toBe(false);
  });
});
