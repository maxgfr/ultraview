// What the agent reads first. It reads all of SKILL.md on every run: a detail
// belongs in --help or in references/.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const skill = join(import.meta.dirname, "..", "skills", "ultraview");
const text = readFileSync(join(skill, "SKILL.md"), "utf8");

describe("SKILL.md", () => {
  it("stays under 10 KB, with a description under 500 characters", () => {
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(10_240);
    expect(/^description: (.*)$/m.exec(text)?.[1]?.length).toBeLessThanOrEqual(500);
  });

  it("links to every reference, and only to files that exist", () => {
    const files = readdirSync(join(skill, "references"));
    const linked = [...text.matchAll(/\]\(references\/([\w-]+\.md)\)/g)].map((m) => m[1]);
    expect(new Set(linked)).toEqual(new Set(files));
  });
});
