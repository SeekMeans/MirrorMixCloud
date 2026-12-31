// Fills skills-library/ from skills-library/library.json: each skill at the commit written there, with its
// repository's licence beside it. To take a newer version, change the commit, read what changed, and run
//   npx tsx scripts/fetch-skill-library.mts [id…]
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createGithubSkills } from "../src/skills/githubSkills";

const root = path.resolve(import.meta.dirname, "..", "skills-library");
const { skills } = JSON.parse(readFileSync(path.join(root, "library.json"), "utf8")) as { skills: { id: string; repo: string; commit: string; path: string; license: string }[] };
const wanted = process.argv.slice(2);
const github = createGithubSkills();
for (const skill of skills.filter((item) => !wanted.length || wanted.includes(item.id))) {
  const temp = mkdtempSync(path.join(os.tmpdir(), "mm-skill-"));
  const [got] = await github.download(skill.repo, skill.commit, [skill.path], temp);
  const target = path.join(root, skill.id);
  rmSync(target, { recursive: true, force: true });
  cpSync(got.dir, target, { recursive: true });
  if (!["LICENSE", "LICENSE.txt", "LICENSE.md"].some((name) => existsSync(path.join(target, name)))) {
    const license = await github.license(skill.repo, skill.commit);
    if (license) writeFileSync(path.join(target, "LICENSE"), license);
    else console.log(`${skill.id}: no licence file in ${skill.repo}, add one by hand (${skill.license})`);
  }
  rmSync(temp, { recursive: true, force: true });
  console.log(skill.id);
}
