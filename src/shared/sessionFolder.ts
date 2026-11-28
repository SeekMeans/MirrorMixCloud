/**
 * The folder name a user types when creating a session: one folder directly inside their own folder. Browser-safe,
 * so the dialog and the server check it the same way.
 *
 * Returns the cleaned name, "" for "no folder" (the session goes into the user's own folder), or null when the
 * name cannot be used: a path, `.`/`..`, characters Windows refuses, or a reserved device name such as CON.
 */
export function cleanFolderName(value: unknown): string | null {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string") return null;
  const name = value.trim();
  if (!name) return "";
  if (name.length > 64) return null;
  // Slashes would reach outside the one level asked for; the rest are refused by Windows itself.
  if (/[\\/:*?"<>|\u0000-\u001f]/.test(name)) return null;
  // Windows drops a trailing dot or space, so "a." and "a" would be the same folder under two names.
  if (/[. ]$/.test(name) || name === "." || name === "..") return null;
  if (/^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i.test(name)) return null;
  return name;
}
