# Local workspaces implementation plan

Keep cloud projects as the default. Use the existing MirrorMixCloud sign-in and one Windows account for a small trusted group. Enforce account ownership in the HTTP, WebSocket and file APIs. Windows processes still share OS privileges.

1. Test separate member and administrator data scopes, stale connections and account recreation. Apply the checks in `userStore.ts` and `app.ts`.
2. Add opt-in settings, account-scoped browser folder handles and selectable projects in the existing catalog. Verify the default cloud workflow.
3. Test bidirectional synchronization with temporary roots, two writers, deletions, exclusions and expired copies. Use an authenticated browser connection for on-demand tools.
4. Pair a visible Windows client to a single project with a one-use code. Test cross-user rejection, reconnect and revocation.
5. Add local command, Git, project launch and preview controls. Verify device confirmation, offline behavior, MCP routing, TypeScript, production build and regression suite.
