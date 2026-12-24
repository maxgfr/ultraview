// What a command must not lose, leak or claim: options it does not support,
// files it did not write, private files git could commit, credentials, answers
// `check` would refuse, and evidence that is missing or corrupt.

import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { askAgent } from "../src/ask.js";
import { buildMap } from "../src/build.js";
import { chatNew } from "../src/chat.js";
import { diffMap, mapIsStale, readGitDiff, recordChange } from "../src/changes.js";
import { checkMap } from "../src/check.js";
import { main } from "../src/cli.js";
import { httpsRemote } from "../src/git.js";
import { installHook, uninstallHook } from "../src/hook.js";
import { writeFileAtomic } from "../src/json.js";
import { indexStaleness } from "../src/refresh.js";
import { renderMap } from "../src/render.js";
import { saveFlow, saveLens } from "../src/save.js";
import { startServe } from "../src/serve.js";
import { readStatus } from "../src/status.js";
import { builtShop, captureIo, git, gitShop, MODELS, readModelFile, touch, writeView } from "./helpers.js";

let cleanups: (() => void)[] = [];
beforeEach(() => {
  // This machine's git settings (a global ignore file) must not decide a test.
  const home = tempDir();
  vi.stubEnv("GIT_CONFIG_GLOBAL", join(home, "gitconfig"));
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  vi.stubEnv("XDG_CONFIG_HOME", home);
});
afterEach(() => {
  vi.unstubAllEnvs();
  for (const c of cleanups) c();
  cleanups = [];
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "ultraview-safety-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function run(argv: string[]) {
  const cap = captureIo();
  const code = await main(argv, cap.io);
  return { code, out: cap.out(), err: cap.err() };
}

const read = (repo: string, rel: string) => readFileSync(join(repo, rel), "utf8");
const edit = (repo: string, rel: string, from: string, to: string) => writeFileSync(join(repo, rel), read(repo, rel).replace(from, to));
const mode = (abs: string) => (statSync(abs).mode & 0o777).toString(8);
/** What `git add -A` would take, repo-relative. */
const committable = (repo: string) =>
  git(repo, ["status", "--porcelain", "-uall", "-z"])
    .split("\0")
    .filter(Boolean)
    .map((l) => l.slice(3));
/** Every file of a directory with its bytes. */
function snapshot(dir: string): Record<string, string> {
  if (!existsSync(dir)) return {};
  return Object.fromEntries(
    readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((e) => e.isFile())
      .map((e) => [join(e.parentPath, e.name), readFileSync(join(e.parentPath, e.name), "utf8")]),
  );
}
const posix = process.platform !== "win32";
/** Permission checks mean nothing to root. */
const unprivileged = posix && process.getuid?.() !== 0;

describe("an option a command does not support", () => {
  it("is refused with exit 2 before anything is read, written or deleted", async () => {
    const repo = await gitShop(cleanups);
    edit(repo, "src/services/orders.ts", 'status: "PENDING"', 'status: "CANCELLED"');
    const notes = join(repo, "notes.md");
    writeFileSync(notes, "mine\n");
    const before = snapshot(repo);
    for (const argv of [
      ["export", "--md", "--out", notes, "--dry-run"],
      ["diff", "--worktree", "--record", "--dry-run"],
      ["build", "--dry-run"],
      ["render", "--dry-run"],
      ["timeline", "add", "--title", "T", "--summary", "S. [src/db.ts:1]", "--dry-run"],
      ["lens", "save", join(MODELS, "shop.lens.json"), "--dry-run"],
      ["flow", "save", join(MODELS, "shop.flow.json"), "--dry-run"],
      ["chat", "new", "--title", "Orders", "--dry-run"],
      ["build", "--out", join(repo, "elsewhere")],
      ["hook", "uninstall", "--shared"],
    ]) {
      const r = await run([...argv, "--repo", repo, "--no-ast"].filter((a) => a !== "--no-ast" || argv[0] === "diff" || argv[0] === "build"));
      expect(r.code, argv.join(" ")).toBe(2);
      expect(r.err, argv.join(" ")).toContain(
        `does not take ${argv.find((a) => ["--dry-run", "--out", "--shared"].includes(a) && argv[0] !== "export") ?? "--dry-run"}`,
      );
      expect(r.out).toBe("");
    }
    expect(snapshot(repo)).toEqual(before);
  });

  it("does not refuse the command lines the docs and the hook use", async () => {
    const root = join(import.meta.dirname, "..");
    const docs = [
      "README.md",
      "docs/design.md",
      "src/hook.ts",
      "skills/ultraview/SKILL.md",
      ...readdirSync(join(root, "skills/ultraview/references")).map((f) => `skills/ultraview/references/${f}`),
    ];
    const lines = docs.flatMap((f) =>
      [
        ...readFileSync(join(root, f), "utf8")
          .replaceAll("\\\n", " ")
          .matchAll(/ultraview ((?:[a-z]+ )[^`\n]*--[a-z][^`\n]*)/g),
      ].map((m) => m[1]!),
    );
    expect(lines.length).toBeGreaterThan(10);
    for (const line of lines) {
      const words = line.split(/\s+/);
      const flags = [...new Set(line.match(/--[a-z][a-z-]*/g))];
      const command = words[0]!;
      const actions = ["lens", "flow", "chat", "hook", "timeline"].includes(command) ? words[1]!.split(/[|\\]+/).filter(Boolean) : [""];
      for (const action of actions)
        for (const flag of flags) {
          // An unknown value or a missing file fails later; the option itself is accepted.
          const r = await run([command, ...(action ? [action] : []), flag, "x", "--repo", "/definitely/not/here"].filter(Boolean));
          expect(r.err, `${line}\n${flag}`).not.toContain("does not take");
        }
    }
  });
});

describe("private files stay out of commits", () => {
  it("build keeps the rules people added to .ultraview/.gitignore, and ignores only our own files", async () => {
    const repo = await gitShop(cleanups);
    const ignore = join(repo, ".ultraview/.gitignore");
    appendFileSync(ignore, "lenses/\n");
    expect(saveLens(repo, readModelFile("shop.lens.json")).ok).toBe(true);
    await buildMap({ repo, ast: false });
    expect(readFileSync(ignore, "utf8")).toMatch(/\nlenses\/\n$/);
    expect(committable(repo)).toEqual([".ultraview/.gitignore"]);
    const once = readFileSync(ignore, "utf8");
    await buildMap({ repo, ast: false });
    expect(readFileSync(ignore, "utf8")).toBe(once);
  });

  it("brings an older .gitignore up to date in place, whatever people wrote around it", async () => {
    const repo = await gitShop(cleanups);
    const ignore = join(repo, ".ultraview/.gitignore");
    const ours = "# Written by `ultraview build`: regenerable files, never committed.\n";
    writeFileSync(
      ignore,
      `# mine\nconversations/\n${ours}facts.json\nview.json\nindex.html\nhook.log\nask.log\nconversations/*.draft.json\n\n# and mine\n!index.html`,
    );
    await buildMap({ repo, ast: false });
    const text = readFileSync(ignore, "utf8");
    expect(text.startsWith(`# mine\nconversations/\n${ours}/facts.json\n/view.json\n`)).toBe(true);
    expect(text.endsWith("/conversations/*.draft.json\n\n# and mine\n!index.html")).toBe(true);
    // A file of people's own, without our block, keeps every line too.
    writeFileSync(ignore, "lenses/\n");
    await buildMap({ repo, ast: false });
    expect(readFileSync(ignore, "utf8")).toMatch(/\/facts\.json\n[\s\S]*\nlenses\/\n$/);
  });

  it("render and serve keep the page and the view out of git when .ultraview/.gitignore is gone", async () => {
    const repo = await gitShop(cleanups);
    git(repo, ["rm", "-q", "--cached", ".ultraview/.gitignore"]);
    const start = async () => (await startServe({ repo, port: 0, ask: "none" })).close();
    for (const command of [async () => void renderMap({ repo }), start]) {
      rmSync(join(repo, ".ultraview/.gitignore"), { force: true });
      await command();
      expect(committable(repo).filter((f) => /index\.html|view\.json/.test(f))).toEqual([]);
    }
  });

  it("a conversation named like a generated file is committed like the others", async () => {
    const repo = await gitShop(cleanups);
    for (const title of ["View", "Facts", "Index"]) chatNew(repo, { title });
    writeView(repo, "conversations/view.draft.json", {});
    expect(committable(repo).filter((f) => f.includes("conversations/"))).toEqual([
      ".ultraview/conversations/facts.json",
      ".ultraview/conversations/index.json",
      ".ultraview/conversations/view.json",
    ]);
    expect(committable(repo).filter((f) => /\.ultraview\/(facts|view|index)\./.test(f))).toEqual([]);
  });

  it("the hook's error log is ignored even when no build ever ran", async () => {
    const repo = await gitShop(cleanups);
    git(repo, ["rm", "-rq", "--cached", ".ultraview"]);
    rmSync(join(repo, ".ultraview"), { recursive: true });
    rmSync(join(repo, ".ultraindex"), { recursive: true });
    expect((await run(["diff", "--worktree", "--record", "--quiet", "--source", "agent", "--hook", "--repo", repo])).code).toBe(0);
    expect(read(repo, ".ultraview/hook.log")).toContain("no ultraindex index");
    expect(committable(repo)).not.toContain(".ultraview/hook.log");
  });

  it("hook install keeps the personal settings out of git, in this clone only", async () => {
    const repo = await gitShop(cleanups);
    const exclude = join(repo, ".git/info/exclude");
    const dry = await run(["hook", "install", "--dry-run", "--repo", repo]);
    expect(dry.out).toContain("would be added to .git/info/exclude");
    const untouched = existsSync(exclude) ? readFileSync(exclude, "utf8") : "";
    expect(untouched).not.toContain("settings.local.json");

    const r = await run(["hook", "install", "--repo", repo]);
    expect(r).toMatchObject({ code: 0, err: "" });
    expect(r.out).toContain("added to .git/info/exclude (this clone only)");
    expect(existsSync(join(repo, ".claude/settings.local.json"))).toBe(true);
    expect(committable(repo)).toEqual([]);
    expect(readFileSync(exclude, "utf8")).toBe(`${untouched}/.claude/settings.local.json\n`);
    // Once is enough, and what is left of the file after uninstall stays private.
    expect(installHook(repo, "/x/ultraview.mjs")).not.toHaveProperty("excluded");
    expect(uninstallHook(repo).ok).toBe(true);
    expect(committable(repo)).toEqual([]);
  });

  it("hook install covers a package of a monorepo, says when the file is tracked, and leaves --shared alone", async () => {
    const top = tempDir();
    git(top, ["init", "-q"]);
    const pkg = join(top, "packages/my app [x]");
    mkdirSync(pkg, { recursive: true });
    expect(installHook(pkg, "/x/ultraview.mjs").ok).toBe(true);
    expect(committable(top)).toEqual([]);

    const tracked = await gitShop(cleanups);
    mkdirSync(join(tracked, ".claude"));
    writeFileSync(join(tracked, ".claude/settings.local.json"), "{}\n");
    git(tracked, ["add", "-Af"]);
    git(tracked, ["commit", "-qm", "settings"]);
    expect(installHook(tracked, "/x/ultraview.mjs").warning).toContain("is tracked by git");

    const shared = await gitShop(cleanups);
    installHook(shared, "/x/ultraview.mjs", { shared: true });
    expect(committable(shared)).toEqual([".claude/settings.json"]);
  });
});

describe.runIf(posix)("a file written over another keeps its permissions", () => {
  it("hook install and uninstall leave a 0600 settings file 0600", () => {
    const repo = tempDir();
    const settings = join(repo, ".claude/settings.local.json");
    mkdirSync(join(repo, ".claude"));
    writeFileSync(settings, '{ "model": "x" }\n');
    chmodSync(settings, 0o600);
    expect(installHook(repo, "/x/ultraview.mjs").action).toBe("installed");
    expect(mode(settings)).toBe("600");
    expect(uninstallHook(repo).action).toBe("removed");
    expect(mode(settings)).toBe("600");
  });

  it("so do conversations, lenses and the page; a link stays a link; a failed write loses nothing", async () => {
    const repo = await builtShop(cleanups, { views: true });
    await run(["render", "--repo", repo]);
    const files = ["index.html", "view.json", "facts.json", "lenses/how-cancel-works.json"].map((f) => join(repo, ".ultraview", f));
    for (const f of files) chmodSync(f, 0o600);
    touch(repo, "src/db.ts");
    await buildMap({ repo, ast: false });
    expect(saveLens(repo, readModelFile("shop.lens.json")).ok).toBe(true);
    await run(["render", "--repo", repo]);
    expect(files.map(mode)).toEqual(files.map(() => "600"));

    const dir = tempDir();
    writeFileSync(join(dir, "real.json"), "old");
    symlinkSync(join(dir, "real.json"), join(dir, "link.json"));
    writeFileAtomic(join(dir, "link.json"), "new");
    expect(lstatSync(join(dir, "link.json")).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(dir, "real.json"), "utf8")).toBe("new");
    expect(readdirSync(dir).sort()).toEqual(["link.json", "real.json"]);
    expect(() => writeFileAtomic(dir, "x")).toThrow();
    expect(readdirSync(dir).sort()).toEqual(["link.json", "real.json"]);
  });
});

describe("credentials of the remote", () => {
  it("never leave the git configuration, wherever they sit in the URL", async () => {
    const url = "https://example.invalid/org/shop";
    for (const raw of [
      `${url}.git?token=FAKE_EXAMPLE`,
      `${url}?private_token=FAKE_EXAMPLE&x=1`,
      `${url}.git#FAKE_EXAMPLE`,
      `${url}/?FAKE_EXAMPLE`,
      "https://user:FAKE_EXAMPLE@example.invalid/org/shop.git?token=FAKE_EXAMPLE",
      "https://user:p@FAKE_EXAMPLE@example.invalid/org/shop.git",
    ])
      expect(httpsRemote(raw), raw).toBe(url);
    expect(httpsRemote("user:p@FAKE_EXAMPLE@example.invalid:org/shop.git") ?? "").not.toContain("FAKE_EXAMPLE");
    expect(httpsRemote("https://host/scm/@scope/r.git")).toBe("https://host/scm/@scope/r");

    const repo = await gitShop(cleanups);
    git(repo, ["remote", "add", "origin", `${url}.git?token=FAKE_EXAMPLE`]);
    await buildMap({ repo, ast: false });
    expect((await run(["render", "--repo", repo])).code).toBe(0);
    expect(JSON.parse(read(repo, ".ultraview/view.json")).repo.remote).toBe(url);
    for (const dir of [".ultraview", ".ultraindex"])
      for (const [file, text] of Object.entries(snapshot(join(repo, dir)))) expect(text.includes("FAKE_EXAMPLE"), file).toBe(false);
  });
});

/** An agent CLI that always answers `answer`. */
function agentSaying(answer: object): { name: "claude"; path: string } {
  const path = join(tempDir(), "claude");
  writeFileSync(path, `#!/usr/bin/env node\nprocess.stdin.resume().on("end", () => console.log(${JSON.stringify(JSON.stringify(answer))}));\n`);
  chmodSync(path, 0o755);
  return { name: "claude", path };
}

describe("a saved answer is not lost to one `check` refuses", () => {
  const UNPROVEN = "The shop supports refunds on all orders [Node.js].";

  it.runIf(posix)("ask keeps the validated lens, and never saves a first answer that fails", async () => {
    const repo = await builtShop(cleanups, { views: true });
    const saved = read(repo, ".ultraview/lenses/how-cancel-works.json");
    const lens = readModelFile("shop.lens.json");
    const agent = agentSaying({ ...lens, answer: UNPROVEN });
    const again = await askAgent({ repo, question: lens.question, agent, env: process.env });
    expect(again.ok).toBe(false);
    expect(again.problems!.map((p) => p.message).join()).toContain("uncited sentence");
    expect(read(repo, ".ultraview/lenses/how-cancel-works.json")).toBe(saved);

    const first = await askAgent({ repo, question: "Are refunds supported?", agent, env: process.env });
    expect(first.ok).toBe(false);
    expect(readdirSync(join(repo, ".ultraview/lenses"))).toEqual(["how-cancel-works.json"]);
    const unknown = await askAgent({
      repo,
      question: "Are refunds supported?",
      agent: agentSaying({ ...lens, nodes: ["route:GET /refunds"] }),
      env: process.env,
    });
    expect(unknown.problems!.map((p) => p.message).join()).toContain('unknown node "route:GET /refunds"');
    expect(checkMap(repo).errors).toEqual([]);

    // An answer that passes still replaces it.
    const good = await askAgent({ repo, question: lens.question, agent: agentSaying(lens), env: process.env });
    expect(good).toMatchObject({ ok: true, replaced: true });
  });

  it("lens save and flow save replace a file only with one that passes; a first draft still saves", async () => {
    const repo = await builtShop(cleanups, { views: true });
    const lens = readModelFile("shop.lens.json");
    const flow = readModelFile("shop.flow.json");
    const before = snapshot(join(repo, ".ultraview"));
    expect(saveLens(repo, { ...lens, answer: UNPROVEN }).errors[0]!.message).toContain("uncited sentence");
    const steps = flow.steps.map((s: object) => ({ ...s, node: "route:GET /nope" }));
    expect(saveFlow(repo, { ...flow, steps }, { force: true }).errors[0]!.message).toContain('unknown node "route:GET /nope"');
    expect(snapshot(join(repo, ".ultraview"))).toEqual(before);
    // The documented loop (save, check, correct) starts as before, and ends with a save that passes.
    expect(saveLens(repo, { ...lens, id: "draft", answer: UNPROVEN }).ok).toBe(true);
    expect(checkMap(repo).ok).toBe(false);
    expect(saveLens(repo, { ...lens, id: "draft" })).toMatchObject({ ok: true, replaced: true });
    expect(checkMap(repo).errors).toEqual([]);
  });
});

describe("diff --staged describes what is staged", () => {
  const STAGED = 'export async function stagedOnly() {\n  return "staged";\n}\n\n';

  it("names the staged symbols and routes, not the unstaged ones, and leaves the working tree alone", async () => {
    const repo = await gitShop(cleanups);
    const orders = "src/services/orders.ts";
    writeFileSync(join(repo, orders), STAGED + read(repo, orders));
    edit(repo, "src/server.ts", 'app.get("/health"', 'app.get("/staged", (_req, res) => {\n  res.send("1");\n});\n\napp.get("/health"');
    git(repo, ["add", "-A"]);
    writeFileSync(join(repo, orders), `// a private note\n\n\n${read(repo, orders).replaceAll("stagedOnly", "privateDraft")}`);
    edit(repo, "src/server.ts", "/staged", "/private-draft");
    writeFileSync(join(repo, "src/private-draft.ts"), 'import { listOrders } from "./services/orders.js";\nexport const secretPlan = listOrders;\n');
    const work = git(repo, ["status", "--porcelain"]);

    const r = await run(["diff", "--staged", "--record", "--json", "--repo", repo, "--no-ast"]);
    expect(r).toMatchObject({ code: 0, err: "" });
    const { change, file } = JSON.parse(r.out);
    const ids = change.nodes.map((n: { id: string }) => n.id);
    expect(ids).toContain("sym:src/services/orders.ts#stagedOnly");
    expect(ids).toContain("route:GET /staged");
    expect(change.nodes.find((n: { id: string }) => n.id === "route:GET /health").status).toBe("impacted");
    const recorded = r.out + read(repo, file) + read(repo, ".ultraview/timeline.jsonl");
    expect(recorded).not.toMatch(/private-?draft|secretPlan|ultraview-staged-/i);
    expect(git(repo, ["status", "--porcelain"]).replace(/.*\.ultraview\/.*\n/g, "")).toBe(work);

    // The same staged state is one record, whatever happens on disk; a new one is another.
    const args = ["diff", "--staged", "--record", "--repo", repo, "--no-ast"];
    touch(repo, orders);
    expect((await run(args)).out).toContain("already recorded");
    git(repo, ["add", orders]);
    expect((await run(args)).out).toContain("timeline entry appended");
  });

  it("gives the same change set with and without unstaged work on top", async () => {
    const repo = await gitShop(cleanups);
    writeFileSync(join(repo, "src/services/orders.ts"), STAGED + read(repo, "src/services/orders.ts"));
    rmSync(join(repo, "src/routes/orders.ts"));
    git(repo, ["add", "-A"]);
    const now = new Date("2026-02-03T04:05:06.000Z");
    const clean = await diffMap(repo, { staged: true, ast: false, now });
    touch(repo, "src/db.ts");
    rmSync(join(repo, "src/server.ts"));
    writeFileSync(join(repo, "src/untracked.ts"), "export const x = 1;\n");
    expect(await diffMap(repo, { staged: true, ast: false, now })).toEqual(clean);
    expect(clean.broken).toHaveLength(1);
    expect(readGitDiff(repo, { staged: true }).fingerprint).toBe(clean.fingerprint);
  });

  it("names the capabilities of the staged model, not of the one being written", async () => {
    const repo = await gitShop(cleanups);
    const model = readModelFile("shop.model.json");
    const relabel = (label: string) =>
      writeView(repo, "model.json", { ...model, capabilities: [{ ...model.capabilities[0], label }, ...model.capabilities.slice(1)] });
    writeFileSync(join(repo, "src/services/orders.ts"), STAGED + read(repo, "src/services/orders.ts"));
    relabel("Staged name");
    git(repo, ["add", "-A"]);
    relabel("Private draft");
    for (const other of ["nothing else unstaged", "another file unstaged"]) {
      if (other.startsWith("another")) touch(repo, "src/db.ts");
      const r = await run(["diff", "--staged", "--json", "--repo", repo, "--no-ast"]);
      expect(r.code).toBe(0);
      expect(r.out, other).toContain("Staged name");
      expect(r.out, other).not.toContain("Private draft");
    }
  });

  it("works from a package of a monorepo", async () => {
    const top = tempDir();
    const pkg = join(top, "packages/api");
    mkdirSync(pkg, { recursive: true });
    writeFileSync(join(top, "root.ts"), "export const root = 1;\n");
    writeFileSync(join(pkg, "a.ts"), "export function first() {\n  return 1;\n}\n");
    git(top, ["init", "-q", "-b", "main"]);
    git(top, ["add", "-A"]);
    git(top, ["commit", "-qm", "init"]);
    appendFileSync(join(pkg, "a.ts"), "\nexport function stagedOnly() {\n  return 2;\n}\n");
    git(top, ["add", "-A"]);
    writeFileSync(join(pkg, "a.ts"), "export function privateDraft() {}\n");
    const c = await diffMap(pkg, { staged: true, ast: false });
    expect(c.nodes.filter((n) => n.kind === "sym").map((n) => n.id)).toEqual(["sym:a.ts#stagedOnly"]);
  });
});

describe("recording", () => {
  it.runIf(unprivileged)("leaves nothing behind when the timeline cannot be written, so a retry records", async () => {
    const repo = await gitShop(cleanups);
    const timeline = join(repo, ".ultraview/timeline.jsonl");
    writeFileSync(timeline, "");
    chmodSync(timeline, 0o400);
    edit(repo, "src/services/orders.ts", 'status: "PENDING"', 'status: "CANCELLED"');
    const args = ["diff", "--worktree", "--record", "--repo", repo, "--no-ast"];
    const failed = await run(args);
    expect(failed.code).toBe(1);
    expect(failed.err).toContain("nothing was recorded");
    expect(readdirSync(join(repo, ".ultraview/changes"))).toEqual([]);
    chmodSync(timeline, 0o600);
    expect((await run(args)).out).toContain("timeline entry appended");
    expect(readFileSync(timeline, "utf8").trim().split("\n")).toHaveLength(1);
  });

  it("finishes a change set whose timeline entry was never written, under its own id", async () => {
    const repo = await gitShop(cleanups);
    edit(repo, "src/services/orders.ts", 'status: "PENDING"', 'status: "CANCELLED"');
    const args = ["diff", "--worktree", "--record", "--repo", repo, "--no-ast"];
    await run(args);
    const [file] = readdirSync(join(repo, ".ultraview/changes"));
    writeFileSync(join(repo, ".ultraview/timeline.jsonl"), "");
    expect((await run(args)).out).toContain("timeline entry appended");
    expect(readdirSync(join(repo, ".ultraview/changes"))).toEqual([file]);
    expect(`${JSON.parse(read(repo, ".ultraview/timeline.jsonl")).change}.json`).toBe(file);
    expect((await run(args)).out).toContain("already recorded");
  });

  it("finishes it without rewriting the change set", async () => {
    const repo = await gitShop(cleanups);
    edit(repo, "src/services/orders.ts", 'status: "PENDING"', 'status: "CANCELLED"');
    const change = await diffMap(repo, { worktree: true, ast: false, depth: 0, now: new Date("2026-02-03T04:05:06.000Z") });
    const { file } = recordChange(repo, change);
    const recorded = read(repo, file!);
    writeFileSync(join(repo, ".ultraview/timeline.jsonl"), "");
    expect((await run(["diff", "--worktree", "--record", "--depth", "2", "--repo", repo, "--no-ast"])).out).toContain("timeline entry appended");
    expect(read(repo, file!)).toBe(recorded);
    expect(JSON.parse(read(repo, ".ultraview/timeline.jsonl"))).toMatchObject({ at: change.at, change: change.id });
  });

  it("refuses a timeline entry whose citations nothing can verify yet", async () => {
    const repo = await builtShop(cleanups);
    for (const d of [".ultraindex", ".ultraview/facts.json"]) rmSync(join(repo, d), { recursive: true });
    const args = ["timeline", "add", "--repo", repo, "--title", "Refunds", "--summary"];
    const r = await run([...args, "Refunds are supported. [refunds.ts:12]"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("run `ultraview build` first");
    expect(existsSync(join(repo, ".ultraview/timeline.jsonl"))).toBe(false);
    await buildMap({ repo, ast: false });
    expect((await run([...args, "Refunds are supported. [refunds.ts:12]"])).err).toContain("dead citation");
    expect((await run([...args, "Cancelling sets the status back. [src/services/orders.ts:26]"])).code).toBe(0);
    expect(checkMap(repo).errors).toEqual([]);
  });
});

describe("corrupt generated files", () => {
  it("facts.json: every reader says so and fails, status and diff repair it", async () => {
    for (const bad of ["{", "[]", "null", "{}", '{ "routes": 5 }']) {
      const repo = await builtShop(cleanups);
      writeView(repo, "facts.json", bad);
      for (const argv of [["render"], ["show", "cap:ordering"], ["export", "--md"], ["explain", "cap:ordering"], ["lens", "new", "How are orders placed?"]]) {
        const r = await run([...argv, "--repo", repo]);
        expect(r.code, `${argv[0]} over ${bad}`).toBe(1);
        expect(r.err).toMatch(/facts\.json is .*run `ultraview build`/);
      }
      expect(checkMap(repo).errors.map((e) => e.file)).toContain(".ultraview/facts.json");
      expect(readStatus(repo).situation).toBe("index-stale");
      await buildMap({ repo, ast: false });
      expect(checkMap(repo).errors).toEqual([]);
    }
  });

  it("facts.json of an older version, without a family added since, still loads", async () => {
    const repo = await builtShop(cleanups);
    const { links: _links, infra: _infra, ...older } = JSON.parse(read(repo, ".ultraview/facts.json"));
    writeView(repo, "facts.json", older);
    expect((await run(["render", "--repo", repo])).code).toBe(0);
    expect(checkMap(repo).errors).toEqual([]);
  });

  it("the index manifest: check does not pass over an index it cannot compare", async () => {
    const repo = await builtShop(cleanups);
    for (const bad of [undefined, "{"]) {
      const manifest = join(repo, ".ultraindex/manifest.json");
      if (bad === undefined) rmSync(manifest);
      else writeFileSync(manifest, bad);
      expect(checkMap(repo).errors).toEqual([{ file: ".ultraindex", path: "", message: expect.stringMatching(/manifest\.json.*run `ultraview build`/) }]);
      expect(indexStaleness(repo).index).toBe(true);
      expect(mapIsStale(repo)).toBe(true);
      await buildMap({ repo, ast: false });
      expect(checkMap(repo).errors).toEqual([]);
    }
  });

  it("a change set: said, not dropped in silence", async () => {
    const repo = await gitShop(cleanups);
    edit(repo, "src/services/orders.ts", 'status: "PENDING"', 'status: "CANCELLED"');
    await run(["diff", "--worktree", "--record", "--repo", repo, "--no-ast"]);
    const [file] = readdirSync(join(repo, ".ultraview/changes"));
    writeView(repo, `changes/${file}`, "{");
    expect(checkMap(repo).warnings).toContainEqual({ file: `.ultraview/changes/${file}`, path: "", message: expect.stringContaining("not a change set") });
  });
});

describe("evals/run.mjs", () => {
  it("fails on a case that does not exist instead of passing 0 of 0", () => {
    const evals = (args: string[]) => spawnSync(process.execPath, [join(import.meta.dirname, "../evals/run.mjs"), ...args], { encoding: "utf8" });
    for (const args of [["--case", "missing-case"], ["--case"], ["--cases", "x"]]) {
      const r = evals(args);
      expect(r.status, args.join(" ")).toBe(2);
      expect(r.stdout).not.toContain("passed");
    }
    expect(evals(["--case", "missing-case"]).stderr).toContain("shop-place-order");
  });
});
