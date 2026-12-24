// The tree a commit would hold now, for `diff --staged`: the map of the
// working tree would name code that is not staged (a renamed function, a
// private draft) and place the staged hunks on the wrong lines.
//
// Only when the working tree holds more than what is staged: the tracked files
// go into a temporary folder (unchanged ones copied, the others read from
// git's index), the map is built there with the scan options of the real one,
// and the folder is removed.

import { constants, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { buildMap } from "./build.js";
import { codeindex, indexExists, loadManifest } from "./engine.js";
import { fileAt } from "./git.js";
import { MODEL_FILE } from "./model/load.js";
import { INDEX_DIR_NAME, VIEW_DIR, viewPaths } from "./paths.js";

const isOurs = (p: string) => [VIEW_DIR, INDEX_DIR_NAME].some((d) => p === d || p.startsWith(`${d}/`));

/** A `git … -z` listing, or a thrown error: an unread list is not an empty one. */
function listing(repo: string, args: string[]): string[] {
  const r = codeindex.sh("git", ["-C", repo, ...args]);
  if (!r.ok) throw new Error(`git ${args[0]} failed: ${r.stderr.trim().split("\n")[0] || `exit ${r.status}`}`);
  return r.stdout.split("\0").filter((p) => p && !isOurs(p));
}

/** The staged blob of each file (`path` → object id), relative to `repo`. */
export function stagedBlobs(repo: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const row of listing(repo, ["ls-files", "--stage", "-z"])) {
    const m = /^(\d+) ([0-9a-f]+) (\d)\t([\s\S]+)$/.exec(row);
    if (m && !isOurs(m[4]!)) out.set(m[4]!, m[2]!);
  }
  return out;
}

export interface StagedTree {
  /** The folder holding the staged tree and its map: `repo` itself when nothing else is in the working tree. */
  tree: string;
  cleanup: () => void;
}

/** The staged tree of `repo` with a fresh map. `repo`'s own index, when there is one, gives the scan options and the cache. */
export async function stagedTree(repo: string, opts: { ast?: boolean } = {}): Promise<StagedTree> {
  const unstaged = new Set(listing(repo, ["diff", "--name-only", "--relative", "--no-renames", "--ignore-submodules", "-z"]));
  const paths = viewPaths(repo);
  const onDisk = existsSync(paths.model) ? readFileSync(paths.model, "utf8") : undefined;
  const model = fileAt(repo, "", MODEL_FILE) ?? onDisk; // staged, or never added to git
  if (!unstaged.size && model === onDisk && !listing(repo, ["ls-files", "--others", "--exclude-standard", "-z"]).length)
    return { tree: repo, cleanup: () => {} };

  const root = mkdtempSync(join(realpathSync(tmpdir()), "ultraview-staged-"));
  const cleanup = () => rmSync(root, { recursive: true, force: true });
  try {
    const tree = join(root, basename(repo) || "repo");
    mkdirSync(tree);
    const max = loadManifest(paths.index)?.scan?.maxBytes ?? 1024 * 1024;
    for (const [rel, blob] of stagedBlobs(repo)) {
      const from = join(repo, rel);
      const to = join(tree, rel);
      const st = unstaged.has(rel) ? undefined : lstatSync(from, { throwIfNoEntry: false });
      // A submodule is a folder; the scan reads neither links nor files past its size limit.
      if (st ? !st.isFile() || st.size > max : Number(codeindex.sh("git", ["-C", repo, "cat-file", "-s", blob]).stdout) > max) continue;
      mkdirSync(dirname(to), { recursive: true });
      if (st) copyFileSync(from, to, constants.COPYFILE_FICLONE);
      else {
        const text = fileAt(repo, "", rel);
        if (text === undefined) throw new Error(`cannot read the staged content of ${rel} (an unresolved merge?)`);
        writeFileSync(to, text);
      }
    }
    if (indexExists(paths.index)) cpSync(paths.index, join(tree, INDEX_DIR_NAME), { recursive: true });
    if (model !== undefined) {
      mkdirSync(join(tree, VIEW_DIR));
      writeFileSync(join(tree, MODEL_FILE), model);
    }
    await buildMap({ repo: tree, ...(opts.ast !== undefined ? { ast: opts.ast } : {}) });
    return { tree, cleanup };
  } catch (e) {
    cleanup();
    throw e;
  }
}
