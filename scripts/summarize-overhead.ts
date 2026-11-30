/**
 * Unit 1.8: summarize a direct-vs-gateway run.
 * Usage: npm run overhead:summary [-- results/baseline_gateway.jsonl]
 * Reads <name>.jsonl, <name>.server.json and <name>.meta.json; writes <name>.summary.md.
 * Logic: scripts/lib/overhead-summary.ts.
 */
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { relative, resolve } from "node:path";
import {
  parseOverheadRows,
  renderOverheadMarkdown,
  type ServerRow,
  summarizeOverhead,
} from "./lib/overhead-summary.js";

const input = resolve(process.argv[2] ?? "results/baseline_gateway.jsonl");
const base = input.replace(/\.jsonl$/, "");
const rows = parseOverheadRows(await readFile(input, "utf8"));
const server: ServerRow[] = existsSync(`${base}.server.json`)
  ? (JSON.parse(await readFile(`${base}.server.json`, "utf8")) as ServerRow[])
  : [];

const ctx: { source: string; command?: string; startedAt?: string; gitCommit?: string } = {
  source: relative(process.cwd(), input).replaceAll("\\", "/"),
};
if (existsSync(`${base}.meta.json`)) {
  const meta = JSON.parse(await readFile(`${base}.meta.json`, "utf8")) as Record<string, unknown>;
  if (typeof meta.command === "string") ctx.command = meta.command;
  if (typeof meta.startedAt === "string") ctx.startedAt = meta.startedAt;
  if (typeof meta.gitCommit === "string") {
    ctx.gitCommit = meta.gitDirty === true ? `${meta.gitCommit} (dirty)` : meta.gitCommit;
  }
  if (meta.finishedAt === null) console.warn("warning: meta says this run never finished");
}

const md = renderOverheadMarkdown(summarizeOverhead(rows, server), ctx);
await writeFile(`${base}.summary.md`, md);
console.log(md);
console.log(`written: ${base}.summary.md`);
