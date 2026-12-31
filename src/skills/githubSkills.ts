import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { RepoSkill, SkillRepo } from "../shared/skills";
import { SkillError } from "./skillError";

type Fetch = typeof fetch;

const MAX_SKILLS = 200;
const MAX_FILES = 500;
const MAX_BYTES = 20 * 1024 * 1024;
const ATTEMPTS = 6;

interface Blob {
  path: string;
  sha: string;
  size: number;
  mode: string;
}

/** `owner/repo`, or a github.com address, which may point at a branch and a folder in it. */
export function parseRepo(text: string): { repo: string; ref: string; dir: string } {
  const value = text.trim().replace(/^(https?:\/\/)?(www\.)?github\.com\//i, "").replace(/[?#].*$/, "").replace(/\/+$/, "");
  const [owner, name, kind, ref, ...rest] = value.split("/");
  const repo = `${owner ?? ""}/${(name ?? "").replace(/\.git$/i, "")}`;
  if (!isRepo(repo) || (kind && kind !== "tree" && kind !== "blob")) throw new SkillError(400, "bad_repo");
  const decode = (part: string) => {
    try {
      return decodeURIComponent(part);
    } catch {
      return part;
    }
  };
  // A link to the SKILL.md itself means the folder it is in.
  const dir = rest.map(decode).join("/").replace(/(^|\/)SKILL\.md$/i, "");
  return { repo, ref: ref ? decode(ref) : "HEAD", dir };
}
const isRepo = (repo: string) => /^[A-Za-z0-9][A-Za-z0-9-]*\/[\w.-]+$/.test(repo) && !/\/\.{1,2}$/.test(repo);

/** A path from someone else's repository that is safe to write below a folder, on Windows as well. */
export function safePath(relative: string): boolean {
  return relative.split("/").every((part) => part !== "" && !/[<>:"\\|?*\x00-\x1f]/.test(part) && !/[. ]$/.test(part) && part.toLowerCase() !== ".git" && !/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(part));
}

const isScript = (file: string) => /\.(py|sh|bash|js|mjs|cjs|ts|ps1|bat|cmd|rb|pl|exe)$/i.test(file);

async function inParallel<T, R>(items: T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  let failed = false;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length && !failed) {
        const at = next++;
        try {
          out[at] = await work(items[at]);
        } catch (error) {
          failed = true;
          throw error;
        }
      }
    }),
  );
  return out;
}

/**
 * Skills in public GitHub repositories, read file by file instead of by `git clone`: from China a clone is often cut
 * off halfway and starts over, while a small file goes through and can be asked for again, from a mirror (jsDelivr)
 * when GitHub itself does not answer. What a file must contain comes from GitHub's listing (its git hash), so
 * neither a mirror nor a broken connection can hand over anything else.
 */
export function createGithubSkills(fetchImpl: Fetch = fetch, pauseMs = 400) {
  const pause = (attempt: number) => new Promise((resolve) => setTimeout(resolve, pauseMs * attempt));

  /** Listings by commit, which never change: installing asks for the one just looked at. */
  const seen = new Map<string, { commit: string; blobs: Blob[] }>();

  const listing = async (repo: string, ref: string): Promise<{ commit: string; blobs: Blob[] }> => {
    const known = seen.get(`${repo}@${ref}`);
    if (known) return known;
    for (let attempt = 1; ; attempt++) {
      let response: Response | null = null;
      let body: { sha?: string; truncated?: boolean; tree?: { path: string; type: string; sha: string; size?: number; mode: string }[] } | null = null;
      try {
        response = await fetchImpl(`https://api.github.com/repos/${repo}/git/trees/${encodeURIComponent(ref)}?recursive=1`, {
          headers: { accept: "application/vnd.github+json", "user-agent": "skill-manager" },
          signal: AbortSignal.timeout(12_000),
        });
        if (response.ok) body = await response.json();
      } catch {
        // Cut off, or no answer: asked again below.
      }
      if (body?.sha && Array.isArray(body.tree)) {
        // Links are left out: what one points at is outside the skill, or not known.
        const blobs = body.tree.filter((item) => item.type === "blob" && item.mode !== "120000");
        const found = { commit: body.sha, blobs: blobs.map(({ path: file, sha, size, mode }) => ({ path: file, sha, size: size ?? 0, mode })) };
        if (seen.size >= 20) seen.delete(seen.keys().next().value!);
        seen.set(`${repo}@${found.commit}`, found);
        return found;
      }
      if (response?.status === 404 || response?.status === 409 || response?.status === 422) throw new SkillError(404, "repo_not_found");
      if (response?.status === 403 || response?.status === 429) throw new SkillError(429, "github_limit");
      if (attempt >= ATTEMPTS) throw new SkillError(502, "github_unreachable");
      await pause(attempt);
    }
  };

  const download = async (repo: string, commit: string, blob: Blob): Promise<Buffer> => {
    const file = blob.path.split("/").map(encodeURIComponent).join("/");
    const from = [`https://raw.githubusercontent.com/${repo}/${commit}/${file}`, `https://cdn.jsdelivr.net/gh/${repo}@${commit}/${file}`];
    // A connection that hangs is given up on early for a small file: asking again is quicker than waiting.
    const patience = blob.size > 500_000 ? 60_000 : 8_000;
    for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
      try {
        const response = await fetchImpl(from[(attempt - 1) % from.length], { headers: { "user-agent": "skill-manager" }, signal: AbortSignal.timeout(patience) });
        if (response.ok) {
          const bytes = Buffer.from(await response.arrayBuffer());
          if (createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex") === blob.sha) return bytes;
        }
      } catch {
        // The other address next.
      }
      if (attempt < ATTEMPTS) await pause(attempt);
    }
    throw new SkillError(502, "github_unreachable");
  };

  const dirOf = (file: string) => (file.includes("/") ? file.slice(0, file.lastIndexOf("/")) : "");
  /** The files of the skill in `dir`; "" is the repository itself, for one that is a single skill. */
  const filesOf = (blobs: Blob[], dir: string) => (dir ? blobs.filter((blob) => blob.path.startsWith(`${dir}/`)) : blobs.filter((blob) => !blob.path.startsWith(".git")));
  const folderOf = (repo: string, dir: string) => (dir || repo).split("/").pop()!;

  return {
    async find(text: string, describe: (skillMd: string) => string): Promise<SkillRepo> {
      const { repo, ref, dir } = parseRepo(text);
      const { commit, blobs } = await listing(repo, ref);
      const inside = blobs.filter((blob) => /(^|\/)SKILL\.md$/.test(blob.path) && (!dir || blob.path.startsWith(`${dir}/`)));
      const heads = inside.filter((blob) => blob.size < 1_000_000).slice(0, MAX_SKILLS);
      const skills = await inParallel(heads, 8, async (head): Promise<RepoSkill> => {
        const at = dirOf(head.path);
        const files = filesOf(blobs, at);
        return {
          path: at,
          folder: folderOf(repo, at),
          description: describe((await download(repo, commit, head)).toString("utf8")),
          files: files.length,
          bytes: files.reduce((sum, blob) => sum + blob.size, 0),
          scripts: files.filter((blob) => isScript(blob.path)).length,
        };
      });
      return { repo, commit, skills };
    },

    /** Writes the skills' folders below `into`, and says where each is. Nothing is run. */
    async download(repo: string, commit: string, dirs: string[], into: string): Promise<{ folder: string; dir: string }[]> {
      if (!isRepo(repo) || !/^[0-9a-f]{40}$/.test(commit)) throw new SkillError(400, "bad_repo");
      const { blobs } = await listing(repo, commit);
      const out: { folder: string; dir: string }[] = [];
      for (const [index, dir] of dirs.entries()) {
        const files = filesOf(blobs, dir);
        if (!blobs.some((blob) => blob.path === (dir ? `${dir}/SKILL.md` : "SKILL.md"))) throw new SkillError(404, "skill_not_found");
        if (files.length > MAX_FILES || files.reduce((sum, blob) => sum + blob.size, 0) > MAX_BYTES) throw new SkillError(413, "skill_too_large");
        const target = path.join(into, String(index));
        await inParallel(files, 8, async (blob) => {
          const relative = dir ? blob.path.slice(dir.length + 1) : blob.path;
          if (!safePath(relative)) throw new SkillError(400, "skill_bad_path");
          const file = path.join(target, ...relative.split("/"));
          const bytes = await download(repo, commit, blob);
          mkdirSync(path.dirname(file), { recursive: true });
          writeFileSync(file, bytes);
          if (blob.mode === "100755" && process.platform !== "win32") chmodSync(file, 0o755);
        });
        out.push({ folder: folderOf(repo, dir), dir: target });
      }
      return out;
    },

    /** The repository's own licence file, for a skill that does not carry one. */
    async license(repo: string, commit: string): Promise<Buffer | null> {
      const blob = (await listing(repo, commit)).blobs.find((item) => /^licen[cs]e(\.(txt|md))?$/i.test(item.path));
      return blob ? download(repo, commit, blob) : null;
    },
  };
}
