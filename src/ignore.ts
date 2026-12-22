// What git must not offer to commit: `.ultraview/.gitignore` (the generated
// files) and, for the personal `.claude/settings.local.json`, this clone's
// `.git/info/exclude`. Both hold rules people add themselves: only our own
// lines are ever written or replaced.

import { existsSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { codeindex } from "./engine.js";
import { writeFileAtomic } from "./json.js";
import { GENERATED_FILES, viewPaths } from "./paths.js";

const HEADER = "# Written by `ultraview build`: regenerable files, never committed.";
/** One rule per generated file, anchored: `conversations/view.json` is a saved conversation, not our view.json. */
const RULES = GENERATED_FILES.map((f) => `/${f}`);
/** Lines of our block, the unanchored ones of earlier versions included. */
const OURS: ReadonlySet<string> = new Set([...RULES, ...GENERATED_FILES]);

export const GITIGNORE_BODY = `${HEADER}\n${RULES.join("\n")}\n`;

/** `text` with our block brought up to date where it stands (first when there is none); every other line is kept as it is. */
export function withGeneratedRules(text: string): string {
  if (!text) return GITIGNORE_BODY;
  const lines = text.split("\n");
  const at = lines.findIndex((l) => l.trimEnd() === HEADER);
  if (at === -1) return GITIGNORE_BODY + text;
  let end = at + 1;
  while (end < lines.length && OURS.has(lines[end]!.trimEnd())) end++;
  return [...lines.slice(0, at), HEADER, ...RULES, ...(end === lines.length ? [""] : lines.slice(end))].join("\n");
}

/** Write or update `.ultraview/.gitignore`, before any file it covers. */
export function ensureViewGitignore(repo: string): void {
  const abs = viewPaths(repo).gitignore;
  const before = existsSync(abs) ? readFileSync(abs, "utf8") : "";
  const after = withGeneratedRules(before);
  if (after !== before) writeFileAtomic(abs, after);
}

export type Privacy =
  /** Outside git, or already ignored. */
  | { state: "private" }
  /** Tracked: ignoring it would change nothing. */
  | { state: "tracked" }
  /** Git would offer it: `rule` belongs in `file` (this clone only, never committed). */
  | { state: "exposed"; file: string; rule: string };

/** Whether git could commit `<repo>/<file>`, asked where the file really is (`.claude` may be a link into another repository). */
export function privacyOf(repo: string, file: string): Privacy {
  const abs = join(repo, file);
  const [dir, rel] = existsSync(abs)
    ? [dirname(realpathSync(abs)), basename(realpathSync(abs))]
    : existsSync(dirname(abs))
      ? [realpathSync(dirname(abs)), basename(abs)]
      : [realpathSync(repo), file];
  if (!codeindex.isGitWorktree(dir)) return { state: "private" };
  const git = (args: string[]) => codeindex.sh("git", ["-C", dir, ...args]);
  if (git(["ls-files", "--error-unmatch", "--", `:(literal)${rel}`]).ok) return { state: "tracked" };
  const ignored = git(["check-ignore", "-q", "--", rel]);
  if (ignored.ok) return { state: "private" };
  const where = git(["rev-parse", "--show-prefix", "--git-path", "info/exclude"]);
  if (ignored.status !== 1 || !where.ok)
    throw new Error(`git cannot tell whether ${file} is ignored: ${(ignored.stderr || where.stderr).trim().split("\n")[0]}`);
  const [prefix = "", exclude = ""] = where.stdout.split("\n");
  // A path of a pattern: its special characters are taken literally.
  return { state: "exposed", file: resolve(dir, exclude), rule: `/${`${prefix}${rel}`.replace(/[\\*?[\]!# ]/g, "\\$&")}` };
}

/** Add the rule of an exposed file to this clone's exclude file. */
export function excludeFromGit(p: Extract<Privacy, { state: "exposed" }>): void {
  const before = existsSync(p.file) ? readFileSync(p.file, "utf8") : "";
  writeFileAtomic(p.file, `${before}${before && !before.endsWith("\n") ? "\n" : ""}${p.rule}\n`);
}

/** The exclude file as people name it: `.git/info/exclude`, absolute when it is not under `repo` (a worktree, a monorepo package). */
export function excludeName(repo: string, p: Extract<Privacy, { state: "exposed" }>): string {
  const rel = relative(realpathSync(repo), p.file);
  return rel.startsWith("..") ? p.file : rel;
}
