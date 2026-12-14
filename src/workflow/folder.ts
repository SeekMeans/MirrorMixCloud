// Browser-safe: the workflow page shows the folder a workflow will get before it is saved.

/** Names Windows keeps for devices: a folder may not be called that, whatever follows the dot. */
const RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;

/**
 * A workflow's folder name: its name, with what Windows does not allow in a file name (`\ / : * ? " < > |`, control
 * characters) made a dash, and no trailing dot or space, which Windows would drop. Full-width punctuation stays.
 */
export function folderNameOf(name: string): string {
  let folder = name
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, "-")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[. ]+$/, "");
  if (!folder) folder = "workflow";
  if (RESERVED.test(folder)) folder = `${folder}_`;
  return folder;
}

/** `<root>\<folder name>` as Windows writes it, or "" while there is no root. */
export function folderPathOf(root: string, name: string): string {
  if (!root) return "";
  return `${root.replace(/[\\/]+$/, "")}\\${folderNameOf(name)}`;
}
