import { chmodSync, existsSync, mkdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

// Byte-stable JSON for every generated file: object keys sorted recursively,
// two-space indent, `\n` line endings, trailing newline. Two runs over the same
// input must produce the same bytes, so a diff of a generated file is a diff of
// its meaning, never of key order.

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortValue);
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) out[key] = sortValue(v);
    }
    return out;
  }
  return value;
}

export function stableJson(value: unknown): string {
  return `${JSON.stringify(sortValue(value), null, 2)}\n`;
}

/** One line of byte-stable JSON (sorted keys, no indent) with a trailing newline: a JSONL record. */
export function stableLine(value: unknown): string {
  return `${JSON.stringify(sortValue(value))}\n`;
}

/**
 * Write via a temp file + rename, so a reader never sees half a file and a
 * failed write leaves the previous one. An existing file keeps its permissions
 * (a private 0600 file is never readable by others, not even for a moment) and,
 * when it is a symbolic link, stays one: the file it points to is replaced.
 */
export function writeFileAtomic(path: string, text: string): void {
  const link = resolve(path);
  const abs = existsSync(link) ? realpathSync(link) : link;
  mkdirSync(dirname(abs), { recursive: true });
  const mode = existsSync(abs) ? statSync(abs).mode & 0o777 : undefined;
  const tmp = `${abs}.${process.pid}.tmp`;
  try {
    rmSync(tmp, { force: true });
    writeFileSync(tmp, text, { flag: "wx", ...(mode !== undefined ? { mode } : {}) });
    if (mode !== undefined) chmodSync(tmp, mode);
    renameSync(tmp, abs);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}
