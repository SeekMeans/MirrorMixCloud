import path from "node:path";
import type { GitFileChange } from "../shared/git";

function formatStats(additions: number, deletions: number): string {
  if (additions > 0 && deletions > 0) return `+${additions}/-${deletions}`;
  if (additions > 0) return `+${additions}`;
  if (deletions > 0) return `-${deletions}`;
  return "";
}

function baseName(filePath: string): string {
  return path.posix.basename(filePath.replaceAll("\\", "/")) || filePath;
}

function dominantDirectory(files: GitFileChange[]): string {
  const counts = new Map<string, number>();
  for (const file of files) {
    const normalized = file.path.replaceAll("\\", "/");
    const dir = path.posix.dirname(normalized);
    if (!dir || dir === ".") continue;
    const parts = dir.split("/").filter(Boolean);
    const key = parts.length >= 2 ? `${parts[0]}/${parts[1]}` : parts[0];
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  let best = "";
  let bestCount = 0;
  for (const [dir, count] of counts) {
    if (count > bestCount) {
      best = dir;
      bestCount = count;
    }
  }
  return bestCount >= 2 ? best : "";
}

/**
 * Generates a readable, deterministic commit message from changed files without calling AI
 * and without appending the computer name.
 */
export function buildAutoCommitMessage(files: GitFileChange[], locale: "zh-CN" | "en" = "zh-CN"): string {
  if (files.length === 0) return "";

  // If the user explicitly staged some files, summarize only the staged subset.
  const staged = files.filter((file) => file.staged);
  const target = staged.length > 0 ? staged : files;

  let additions = 0;
  let deletions = 0;
  let added = 0;
  let modified = 0;
  let deleted = 0;

  for (const file of target) {
    additions += file.additions ?? 0;
    deletions += file.deletions ?? 0;
    if (file.kind === "added" || file.kind === "untracked") added += 1;
    else if (file.kind === "deleted") deleted += 1;
    else modified += 1;
  }

  const stat = formatStats(additions, deletions);
  const statParens = stat ? ` (${stat})` : "";
  const isEn = locale === "en";

  if (target.length === 1) {
    const file = target[0];
    const name = baseName(file.path);
    if (file.kind === "added" || file.kind === "untracked") {
      return isEn ? `Add ${name}${statParens}` : `新增 ${name}${statParens}`;
    }
    if (file.kind === "deleted") {
      return isEn ? `Delete ${name}${statParens}` : `删除 ${name}${statParens}`;
    }
    if (file.kind === "renamed") {
      return isEn ? `Rename ${name}${statParens}` : `重命名 ${name}${statParens}`;
    }
    return isEn ? `Update ${name}${statParens}` : `修改 ${name}${statParens}`;
  }

  if (target.length <= 3) {
    const names = target.map((file) => baseName(file.path)).join(isEn ? ", " : "、");
    if (added === target.length) {
      return isEn ? `Add ${names}${statParens}` : `新增 ${names}${statParens}`;
    }
    if (deleted === target.length) {
      return isEn ? `Delete ${names}${statParens}` : `删除 ${names}${statParens}`;
    }
    if (modified === target.length) {
      return isEn ? `Update ${names}${statParens}` : `修改 ${names}${statParens}`;
    }
    return isEn ? `Update ${names}${statParens}` : `更新 ${names}${statParens}`;
  }

  const scope = dominantDirectory(target);
  const parts: string[] = [];
  if (added > 0) parts.push(isEn ? `${added} added` : `新增 ${added}`);
  if (modified > 0) parts.push(isEn ? `${modified} modified` : `修改 ${modified}`);
  if (deleted > 0) parts.push(isEn ? `${deleted} deleted` : `删除 ${deleted}`);
  const breakdown = parts.join(isEn ? ", " : "、");
  const details = [breakdown, stat].filter(Boolean).join(isEn ? ", " : "，");

  if (isEn) {
    const head = scope ? `Update ${target.length} files in ${scope} and more` : `Update ${target.length} files`;
    return details ? `${head} (${details})` : head;
  }
  const head = scope ? `更新 ${scope} 等 ${target.length} 个文件` : `更新 ${target.length} 个文件`;
  return details ? `${head}（${details}）` : head;
}
