import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildMap } from "../src/build.js";
import { checkMap, FILES_IN_SYSTEMS_MIN, MODULES_IN_CAPABILITIES_MIN } from "../src/check.js";
import { parseMarkdown } from "../viewer/lib/markdown.js";
import { CITATION_EXAMPLE, CITATION_RULE, splitSentences, uncitedSentences } from "../src/model/prose.js";
import { saveTurn } from "../src/chat.js";
import { main } from "../src/cli.js";
import { saveFlow, saveLens } from "../src/save.js";
import { readStatus } from "../src/status.js";
import { addTimelineEntry } from "../src/timeline.js";
import { builtShop, captureIo, FIXTURES, readModelFile, touch, writeView } from "./helpers.js";

let cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups) c();
  cleanups = [];
});

const model = () => readModelFile("shop.model.json");
const messages = (issues: { message: string }[]) => issues.map((i) => i.message);

describe("prose rules", () => {
  it("splits sentences, keeping trailing citations with their sentence", () => {
    expect(splitSentences("Turns a cart into an order. [a/b.ts:1] Then it pays! [a/c.ts:2-3]\n\n- One item [x/y.ts:1]\n- Two")).toEqual([
      "Turns a cart into an order. [a/b.ts:1]",
      "Then it pays! [a/c.ts:2-3]",
      "One item [x/y.ts:1]",
      "Two",
    ]);
    expect(splitSentences("# Title\n\n```ts\nconst x = 1. Nope\n```\nDone here.")).toEqual(["Done here."]);
  });

  it("checks a claim in an HTML comment, which the viewer shows as text", () => {
    const cited = "A job deletes expired carts [src/a.ts:3].";
    expect(parseMarkdown(`${cited}\n\n<!-- Carts never pile up. -->`)[1]).toEqual({ t: "p", c: [{ t: "text", v: "<!-- Carts never pile up. -->" }] });
    expect(uncitedSentences(`${cited}\n\n<!-- Carts never pile up. -->`)).toEqual(["Carts never pile up."]);
    expect(uncitedSentences(`${cited} <!-- carts never pile up -->`)).toEqual(["carts never pile up"]);
    expect(uncitedSentences(`<!--\nCarts never pile up.\nEvery payment is refunded.\n-->\n${cited}`)).toEqual([
      "Carts never pile up.",
      "Every payment is refunded.",
    ]);
    // `check` resolves no citation written in a comment: it proves nothing.
    expect(uncitedSentences("<!-- Carts never pile up [src/gone.ts:3]. -->")).toEqual(["Carts never pile up (src/gone.ts:3)."]);
    // A note too short to be a claim, and a comment that is code, are not checked.
    expect(uncitedSentences(`${cited} <!-- draft -->`)).toEqual([]);
    expect(uncitedSentences(`${cited}\n\n\`\`\`html\n<!-- Carts never pile up. -->\n\`\`\``)).toEqual([]);
    const quoted = "The banner opens with `<!--` in the page [src/a.ts:1]. The template closes it with `-->` [src/a.ts:2].";
    expect(uncitedSentences(quoted)).toEqual([]);
    expect(uncitedSentences(quoted.replace(" [src/a.ts:1]", ""))).toEqual(["The banner opens with <!-- in the page."]);
  });

  it("skips a code fence only, not the prose around a fence that is not one", () => {
    const claim = "Carts never pile up.";
    for (const before of [
      "```\nnpm test", // never closed
      "```txt\n~~~\n```", // the other marker inside a fence
      "````md\n```\n````", // a longer fence around a shorter one
      "- ```sh\n  npm test\n  ```\n", // in a list item
    ])
      expect(uncitedSentences(`${before}\n${claim}`).join(" "), before).toContain(claim);
    expect(uncitedSentences("```npm test``` deletes every cart of the shop.")).toHaveLength(1);
    expect(uncitedSentences("- ```npm test``` deletes every cart of the shop.")).toHaveLength(1);
    expect(uncitedSentences("```npm test``` deletes every cart of the shop [src/a.ts:3].")).toEqual([]);
    for (const fence of ["```ts\nconst carts = never.pile(up);\n```", "~~~\nCarts never pile up.\n~~~", "- ```\n  Carts never pile up.\n  ```"])
      expect(splitSentences(`${fence}\nDone here.`), fence).toEqual(["Done here."]);
  });

  it("reads a numbered list written `1)` as a list, one claim per item", () => {
    expect(uncitedSentences("1) carts never pile up in the shop\n2) a nightly job deletes them [src/a.ts:3]")).toEqual(["carts never pile up in the shop"]);
    expect(splitSentences("1) ```js\nconst x = 1. Nope\n```\nDone here.")).toEqual(["Done here."]);
  });

  it("does not take a shorter marker for the end of a tilde fence", () => {
    expect(uncitedSentences("~~~~js\nCarts never pile up.\n~~~").join(" ")).toContain("Carts never pile up.");
    expect(uncitedSentences("~~~~js\nCarts never pile up.\n~~~\nMore carts pile up.\n~~~~")).toEqual([]);
  });

  it("flags each substantive sentence without a citation", () => {
    expect(uncitedSentences("Places the order. [src/a.ts:3] It also emails a receipt to the customer.")).toEqual(["It also emails a receipt to the customer."]);
    expect(uncitedSentences("Short one. [src/a.ts:3] Ok.")).toEqual([]);
  });

  it("checks the summary, lead-ins, list intros and conclusions like any sentence", () => {
    expect(uncitedSentences("**In short:** a nightly job deletes expired carts.")).toEqual(["**In short:** a nightly job deletes expired carts."]);
    expect(uncitedSentences("A job deletes carts [src/a.ts:3]. In summary, carts never pile up.")).toEqual(["In summary, carts never pile up."]);
    expect(uncitedSentences("The job does three things:\n\n- reads the carts [src/a.ts:1]\n- deletes the old ones [src/a.ts:2]")).toEqual([
      "The job does three things:",
    ]);
  });

  it("joins a bold label to the sentence it introduces", () => {
    const body = "For each source, the job reads the table [src/a.ts:2].";
    for (const label of ["**How it works.**", "**How it works**.", "**How it works:**", "__How it works__"]) {
      expect(splitSentences(`${label} ${body}`), label).toEqual([`${label} ${body}`]);
      expect(uncitedSentences(`${label} ${body}`), label).toEqual([]);
      // On its own line or paragraph, as a heading of what follows.
      expect(splitSentences(`${label}\n\n${body}`), label).toEqual([`${label} ${body}`]);
      expect(uncitedSentences(`${label}\n\n${body}`), label).toEqual([]);
    }
    expect(splitSentences(`The job runs nightly [src/a.ts:1]. **How it works.** ${body}`)).toEqual([
      "The job runs nightly [src/a.ts:1].",
      `**How it works.** ${body}`,
    ]);
    // The sentence it introduces still needs its citation, and a label with nothing after it is checked.
    expect(uncitedSentences("**How it works.** For each source, the job reads the table.")).toEqual([
      "**How it works.** For each source, the job reads the table.",
    ]);
    expect(uncitedSentences("The job runs nightly [src/a.ts:1].\n\n**What to remember about it**")).toEqual(["**What to remember about it**"]);
  });

  it("stays strict on real claims: bold or accented sentences split like the others", () => {
    expect(uncitedSentences("It **deletes every cart.** Then it emails the owner [src/a.ts:4].")).toEqual(["It **deletes every cart.**"]);
    expect(uncitedSentences("Le job lit la table [src/a.ts:2]. À la fin, il supprime toutes les commandes.")).toEqual([
      "À la fin, il supprime toutes les commandes.",
    ]);
    expect(uncitedSentences("El job lee la tabla [src/a.ts:2]. ¿Y luego? Borra todos los pedidos antiguos.")).toEqual(["Borra todos los pedidos antiguos."]);
  });

  it("keeps bracketed citation paths with their sentence under the lead-in and capital rules", () => {
    expect(splitSentences("**In short:** the page loads one item [app/[id]/page.tsx:3]. À la fin, it renders it [app/[id]/page.tsx:9].")).toEqual([
      "**In short:** the page loads one item [app/[id]/page.tsx:3].",
      "À la fin, it renders it [app/[id]/page.tsx:9].",
    ]);
    expect(uncitedSentences("The page loads one item. [app/[id]/page.tsx:3] ¿Y luego? It renders every field of it.")).toEqual([
      "It renders every field of it.",
    ]);
  });

  it("shows the agents an example the gate agrees with", () => {
    expect(uncitedSentences(CITATION_EXAMPLE.correct)).toEqual([]);
    expect(uncitedSentences(CITATION_EXAMPLE.incorrect)).toEqual([...CITATION_EXAMPLE.uncited]);
    // The correct example's opening summary carries the citations of the facts it sums up, at its end.
    const summary = splitSentences(CITATION_EXAMPLE.correct)[0]!;
    expect(summary.startsWith("**In short:**")).toBe(true);
    expect(summary).toMatch(/(?:\s*\[[^\]]+\]){2}\.$/);
    const rule = CITATION_RULE.join("\n");
    for (const part of [
      "EVERY sentence",
      "lead-in",
      "transition",
      "conclusion",
      "list item",
      "introduces a list",
      "bold label",
      "dropped",
      "opening summary",
      CITATION_EXAMPLE.correct,
    ])
      expect(rule).toContain(part);
  });
});

describe("checkMap", () => {
  it("passes on the shop model with its lens and flow", async () => {
    const repo = await builtShop(cleanups, { views: true });
    const r = checkMap(repo);
    expect(r.errors).toEqual([]);
    expect(r.warnings).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.coverage).toEqual({ filesInSystems: 1, modulesInCapabilities: 1 });
    expect(r.thresholds).toEqual({ filesInSystems: FILES_IN_SYSTEMS_MIN, modulesInCapabilities: MODULES_IN_CAPABILITIES_MIN });
  });

  it("fails without a model, and on schema errors", async () => {
    const repo = await builtShop(cleanups, { model: false });
    expect(messages(checkMap(repo).errors)).toEqual(["missing: write it (systems first, then capabilities)"]);
    writeView(repo, "model.json", { schema: 1 });
    const r = checkMap(repo);
    expect(r.ok).toBe(false);
    expect(r.errors.map((e) => `${e.file} ${e.path}`)).toEqual([
      ".ultraview/model.json app",
      ".ultraview/model.json systems",
      ".ultraview/model.json capabilities",
    ]);
  });

  it("fails on a dead citation, an uncited sentence and an unresolved id", async () => {
    const m = model();
    m.capabilities[0].summary = "A customer orders a list of products. [src/services/orders.ts:999]";
    m.capabilities[1].summary += " It also emails a receipt to the customer.";
    m.capabilities[1].members.push("route:POST /api/nope");
    m.tour[0].node = "cap:checkout";
    m.edges[0].cite = "prisma/schema.prisma:200";
    m.glossary[0].meaning = "See [docs/missing.md:1].";
    const repo = await builtShop(cleanups, { model: m });
    const r = checkMap(repo);
    expect(r.ok).toBe(false);
    expect(r.errors.map((e) => `${e.path}: ${e.message}`)).toEqual([
      "capabilities[0].summary: dead citation [src/services/orders.ts:999]: line 999 out of range (1-27)",
      'capabilities[1].summary: uncited sentence: "It also emails a receipt to the customer."',
      'capabilities[1].members[5]: unknown node "route:POST /api/nope" (run `ultraview show <id>` on a known one, or see the build summary)',
      "edges[0].cite: dead citation [prisma/schema.prisma:200]: line 200 out of range (1-54)",
      'tour[0].node: unknown node "cap:checkout" (run `ultraview show <id>` on a known one, or see the build summary)',
      "glossary[0].meaning: dead citation [docs/missing.md:1]: no such file in the index",
    ]);
  });

  it("fails on a root file that does not exist, and on brackets that are no citation", async () => {
    const m = model();
    m.capabilities[0].summary = "Refunds go through a nightly job. [refunds.ts:12]";
    m.capabilities[1].summary = "Refunds go through a nightly job. [refunds.ts]";
    m.capabilities[2].summary = "It runs on a [Node.js] server today. [README.md:1]";
    m.tour[0].note = "Refunds run on this every night. [Node.js]";
    const repo = await builtShop(cleanups, { model: m });
    expect(checkMap(repo).errors.map((e) => `${e.path}: ${e.message}`)).toEqual([
      "capabilities[0].summary: dead citation [refunds.ts:12]: no such file in the index",
      'capabilities[1].summary: uncited sentence: "Refunds go through a nightly job. [refunds.ts]"',
      'tour[0].note: uncited sentence: "Refunds run on this every night. [Node.js]"',
    ]);
    const lens = { ...readModelFile("shop.lens.json"), answer: "Refunds go through a nightly job. [refunds.ts:12]" };
    expect(messages(saveLens(repo, lens).errors)).toEqual(["dead citation [refunds.ts:12]: no such file in the index"]);
    const turn = { question: "Refunds?", answer: "Refunds run on this every night. [Node.js]", nodes: ["entity:Order"], followUps: ["a?", "b?", "c?"] };
    expect(messages(saveTurn(repo, turn, { create: { id: "refunds" } }).errors)).toEqual(['uncited sentence: "Refunds run on this every night. [Node.js]"']);
    const entry = addTimelineEntry(repo, { title: "T", summary: "Refunds go through a nightly job. [refunds.ts:12]" });
    expect(messages(entry.errors)).toEqual(["dead citation [refunds.ts:12]: no such file in the index"]);
  });

  it("warns when a citation shows nothing of its sentence", async () => {
    const m = model();
    const blank = readFileSync(join(FIXTURES, "shop-express-prisma/src/services/orders.ts"), "utf8").split("\n").indexOf("") + 1;
    m.capabilities[0].summary = `A customer orders a list of products. [src/services/orders.ts:${blank}]`;
    m.capabilities[1].summary = "Cancelling calls `stripe.refunds.create(order)` at once. [src/services/orders.ts:1]";
    m.capabilities[2].summary = "It answers `GET /health` for the monitors. [src/server.ts]";
    const repo = await builtShop(cleanups, { model: m });
    const r = checkMap(repo);
    expect(r.errors).toEqual([]);
    expect(r.warnings.map((w) => `${w.path}: ${w.message}`)).toEqual([
      `capabilities[0].summary: [src/services/orders.ts:${blank}] shows only blank lines`,
      'capabilities[1].summary: `stripe.refunds.create(order)` is not in the file(s) its sentence cites (no "stripe", "refunds"): quote what the code says',
      "capabilities[2].summary: [src/server.ts] names a file, not the lines that show the claim: cite [path:line]",
    ]);
  });

  it("keeps history passing once the code it cites is gone (a line or a turn is never rewritten)", async () => {
    const repo = await builtShop(cleanups);
    const said = "Placing an order writes it in one step. [src/services/orders.ts:9]";
    expect(addTimelineEntry(repo, { title: "Reviewed", summary: said }).ok).toBe(true);
    const turn = { question: "How is it placed?", answer: said, nodes: ["file:src/services/orders.ts", "cap:ordering"], followUps: ["a?", "b?", "c?"] };
    expect(saveTurn(repo, turn, { create: { id: "orders" } }).ok).toBe(true);
    expect(checkMap(repo)).toMatchObject({ ok: true, warnings: [] });

    // A capability renamed in the model: the turn still names the old one.
    const m = model();
    m.capabilities[0].id = "checkout";
    m.tour = m.tour.filter((t: { node: string }) => t.node !== "cap:ordering");
    writeView(repo, "model.json", m);
    const renamed = checkMap(repo);
    expect(renamed.errors).toEqual([]);
    expect(messages(renamed.warnings)).toEqual([expect.stringContaining('unknown node "cap:ordering"')]);

    // The cited lines are gone.
    writeFileSync(join(repo, "src/services/orders.ts"), "export const placeOrder = () => {};\n");
    await buildMap({ repo, ast: false });
    const r = checkMap(repo);
    const history = (file: string) => r.errors.filter((e) => e.file.includes(file));
    expect([...history("timeline"), ...history("conversations")]).toEqual([]);
    expect(r.warnings.map((w) => `${w.file} ${w.message}`)).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/timeline\.jsonl dead citation .* out of range \(1-1\) \(the code changed since/),
        expect.stringMatching(/orders\.json dead citation .* out of range/),
      ]),
    );
  });

  it("fails below the coverage thresholds", async () => {
    const m = model();
    m.capabilities = m.capabilities.filter((c: { id: string }) => c.id !== "health");
    // Without its entities, no capability claims mod:prisma (a code module: the engine reads the schema as code).
    m.capabilities[0].members = m.capabilities[0].members.filter((id: string) => !id.startsWith("entity:"));
    m.systems = [{ ...m.systems[0], paths: ["src/routes/**", "src/services/**"] }];
    m.edges = [];
    m.tour = [m.tour[0]];
    const repo = await builtShop(cleanups, { model: m });
    const r = checkMap(repo);
    expect(r.coverage).toEqual({ filesInSystems: 0.3333, modulesInCapabilities: 0.5 });
    expect(r.errors.map((e) => e.path)).toEqual(["systems", "capabilities"]);
    expect(r.errors[0]!.message).toContain("systems hold 33.3% of code files, below 90.0%");
    expect(r.errors[1]!.message).toContain("capabilities claim 50.0% of non-test code modules, below 70.0%");
  });

  it("warns on a stale lens or flow after a cited file changes; --strict fails", async () => {
    const repo = await builtShop(cleanups, { views: true });
    touch(repo, "src/services/orders.ts");
    expect(messages(checkMap(repo).errors)[0]).toMatch(/^index is stale/);
    await buildMap({ repo, ast: false });
    const r = checkMap(repo);
    expect(r.ok).toBe(true);
    expect(r.stale).toEqual({ lenses: ["how-cancel-works"], flows: ["place-order"], prose: [], conversations: [] });
    expect(r.warnings.map((w) => w.file)).toEqual([".ultraview/lenses/how-cancel-works.json", ".ultraview/flows/place-order.json"]);
    const strict = checkMap(repo, { strict: true });
    expect(strict.ok).toBe(false);
    expect(strict.errors).toHaveLength(2);
    // Re-saving re-stamps the sources: fresh again.
    saveLens(repo, readModelFile("shop.lens.json"));
    saveFlow(repo, readModelFile("shop.flow.json"));
    expect(checkMap(repo, { strict: true }).ok).toBe(true);
  });

  it("reports invalid lens files and globs that match nothing", async () => {
    const m = model();
    m.capabilities[2].paths = ["src/helth/**"];
    const repo = await builtShop(cleanups, { model: m });
    writeView(repo, "lenses/oops.json", { ...readModelFile("shop.lens.json"), id: "other" });
    const r = checkMap(repo);
    expect(r.errors).toEqual([{ file: ".ultraview/lenses/oops.json", path: "id", message: '"other" must match the file name (oops.json)' }]);
    expect(r.warnings).toEqual([{ file: ".ultraview/model.json", path: "capabilities[2].paths[0]", message: 'glob "src/helth/**" matches no indexed file' }]);
  });
});

describe("lens save / flow save", () => {
  it("stamps the sha256 of every cited file and writes byte-stable JSON", async () => {
    const repo = await builtShop(cleanups);
    const input = { ...readModelFile("shop.lens.json"), sources: { "README.md": "forged" } };
    const r = saveLens(repo, JSON.stringify(input));
    expect(r).toMatchObject({ ok: true, file: ".ultraview/lenses/how-cancel-works.json", replaced: false, errors: [] });
    const sha = (rel: string) =>
      createHash("sha256")
        .update(readFileSync(join(repo, rel)))
        .digest("hex");
    expect(r.sources).toEqual({ "src/routes/orders.ts": sha("src/routes/orders.ts"), "src/services/orders.ts": sha("src/services/orders.ts") });
    const written = readFileSync(join(repo, r.file!), "utf8");
    expect(JSON.parse(written).sources).toEqual(r.sources);
    expect(written.endsWith("}\n")).toBe(true);
    expect(saveLens(repo, input).replaced).toBe(true);
    expect(readFileSync(join(repo, r.file!), "utf8")).toBe(written);

    const f = saveFlow(repo, readModelFile("shop.flow.json"));
    expect(Object.keys(f.sources)).toEqual(["src/routes/orders.ts", "src/server.ts", "src/services/orders.ts"]);
  });

  it("refuses a different question under the same id unless forced", async () => {
    const repo = await builtShop(cleanups);
    saveLens(repo, readModelFile("shop.lens.json"));
    const other = { ...readModelFile("shop.lens.json"), question: "Can a paid order be cancelled?" };
    const refused = saveLens(repo, other);
    expect(refused.ok).toBe(false);
    expect(refused.errors[0]!.message).toContain('already holds a different question ("How does cancelling an order work?")');
    const forced = saveLens(repo, other, { force: true });
    expect(forced).toMatchObject({ ok: true, replaced: true });
  });

  it("refuses invalid input and dead citations", async () => {
    const repo = await builtShop(cleanups);
    expect(saveLens(repo, "{").errors[0]!.message).toMatch(/^invalid JSON/);
    expect(saveLens(repo, { ...readModelFile("shop.lens.json"), id: "Bad Id" }).errors[0]!.path).toBe("id");
    const dead = saveFlow(repo, { ...readModelFile("shop.flow.json"), steps: [{ node: "entity:Order", note: "Written here. [src/nope.ts:1]" }] });
    expect(dead.ok).toBe(false);
    expect(messages(dead.errors)).toEqual(["dead citation [src/nope.ts:1]: no such file in the index", "cites src/nope.ts, which is not a file in the repo"]);
  });
});

describe("status", () => {
  it("routes no-model -> model-incomplete -> ready -> stale-views", async () => {
    const repo = await builtShop(cleanups, { model: false });
    expect(readStatus(repo).situation).toBe("no-model");

    const m = model();
    m.capabilities = m.capabilities.filter((c: { id: string }) => c.id !== "health");
    m.capabilities[0].members = m.capabilities[0].members.filter((id: string) => !id.startsWith("entity:"));
    m.capabilities[0].summary += " It also emails a receipt to the customer.";
    writeView(repo, "model.json", m);
    const incomplete = readStatus(repo);
    expect(incomplete.situation).toBe("model-incomplete");
    expect(incomplete.check).toMatchObject({ ok: false, errors: 2 });
    expect(incomplete.worklist).toEqual([
      '.ultraview/model.json capabilities[0].summary: uncited sentence: "It also emails a receipt to the customer."',
      expect.stringContaining(".ultraview/model.json capabilities: capabilities claim 50.0%"),
      "run `ultraview check` until it passes",
    ]);

    writeView(repo, "model.json", model());
    expect(readStatus(repo).situation).toBe("ready");

    saveLens(repo, readModelFile("shop.lens.json"));
    touch(repo, "src/routes/orders.ts");
    expect(readStatus(repo).situation).toBe("index-stale");
    await buildMap({ repo, ast: false });
    const stale = readStatus(repo);
    expect(stale.situation).toBe("stale-views");
    expect(stale.reasons).toEqual(["stale lenses: how-cancel-works"]);
    expect(stale.worklist[0]).toContain(".ultraview/lenses/how-cancel-works.json: stale");
  });

  it("lists stale conversation turns next to stale lenses, in the worklist and --json", async () => {
    const repo = await builtShop(cleanups);
    const turn = {
      question: "How does placing an order work?",
      answer: "POST /api/orders hands the request body to placeOrder. [src/routes/orders.ts:10-12]",
      nodes: ["route:POST /api/orders"],
      focus: "route:POST /api/orders",
      followUps: ["a?", "b?", "c?"],
    };
    expect(saveTurn(repo, turn, { create: { id: "orders" } }).ok).toBe(true);
    expect(saveTurn(repo, { ...turn, question: "And who calls it?" }, { thread: "orders" }).ok).toBe(true);
    saveLens(repo, readModelFile("shop.lens.json"));
    expect(readStatus(repo).situation).toBe("ready");

    touch(repo, "src/routes/orders.ts");
    await buildMap({ repo, ast: false });
    const stale = readStatus(repo);
    expect(stale.situation).toBe("stale-views");
    expect(stale.reasons).toEqual(["stale lenses: how-cancel-works", "stale conversation turns: orders (turns 1, 2)"]);
    expect(stale.worklist).toEqual([
      expect.stringContaining(".ultraview/lenses/how-cancel-works.json: stale"),
      expect.stringContaining(".ultraview/conversations/orders.json turns[0]: stale: a cited file changed since turn 1"),
      expect.stringContaining(".ultraview/conversations/orders.json turns[1]: stale: a cited file changed since turn 2"),
      "re-ask only what is stale, save it, then `ultraview check`",
    ]);
    expect(stale.check?.stale).toEqual({ lenses: ["how-cancel-works"], flows: [], prose: [], conversations: [{ id: "orders", turns: [0, 1] }] });

    // A stale turn alone is enough to route there.
    saveLens(repo, readModelFile("shop.lens.json"));
    const cap = captureIo();
    expect(await main(["status", "--json", "--repo", repo], cap.io)).toBe(0);
    const json = JSON.parse(cap.out());
    expect(json).toMatchObject({ situation: "stale-views", reasons: ["stale conversation turns: orders (turns 1, 2)"] });
    expect(json.check.stale.conversations).toEqual([{ id: "orders", turns: [0, 1] }]);
    const text = captureIo();
    await main(["status", "--repo", repo], text.io);
    expect(text.out()).toContain("  - stale conversation turns: orders (turns 1, 2)");
  });
});
