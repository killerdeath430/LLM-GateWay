/**
 * Unit 1.8: gateway overhead. Every prompt goes to each provider twice, back to back: once
 * directly (scripts/lib/direct-stream.ts) and once through the running gateway
 * (scripts/lib/gateway-stream.ts), so the two can be compared pair by pair.
 *
 * Usage (gateway already running, e.g. `npm run dev`, and Postgres up):
 *   npm run overhead                         full run: 6 warm-ups + 600 calls
 *   npm run overhead -- --reps 1 --prompts s01,l01 --out results/trial-gw.jsonl   small trial
 * then: npm run overhead:summary
 *
 * What it does:
 *   1. Checks the gateway answers /health, creates a dedicated API key for this run.
 *   2. Runs buildPairSchedule (scripts/lib/baseline-plan.ts) with the same per-provider pacing
 *      as Unit 0.4 (every call that reaches a provider counts, through the gateway or not).
 *   3. Appends one JSON line per call to --out (crash-safe), like the 0.4 runner.
 *   4. Reads request_logs for its gateway calls (gateway_overhead_ms, joined by x-request-id)
 *      into <name>.server.json, then revokes the run's key.
 * No retries; failures are recorded. Refuses to overwrite existing results.
 */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { parseArgs } from "node:util";
import { PgKeyStore } from "../src/auth/key-store.js";
import { checkDatabase, createPool } from "../src/db.js";
import { buildPairSchedule, Pacer } from "./lib/baseline-plan.js";
import { type DirectConfig, type Provider, PROVIDERS, streamDirect } from "./lib/direct-stream.js";
import { streamGateway } from "./lib/gateway-stream.js";
import type { ServerRow } from "./lib/overhead-summary.js";
import { loadFrozenPromptSet } from "./lib/prompt-set.js";

// Same models as the 0.4 baseline and config/models.yaml; the gateway is asked for the exact
// "<provider>/<model>" id so both sides hit the same model.
const MODELS: Record<Provider, string> = {
  gemini: "gemini-3.1-flash-lite",
  groq: "openai/gpt-oss-20b",
  ollama: "qwen2.5-coder:7b",
};

const { values: args } = parseArgs({
  options: {
    reps: { type: "string", default: "5" },
    prompts: { type: "string" },
    out: { type: "string", default: "results/baseline_gateway.jsonl" },
    gateway: { type: "string", default: "http://127.0.0.1:8080" },
    "gap-groq": { type: "string", default: "10000" },
    "gap-gemini": { type: "string", default: "5000" },
    "gap-ollama": { type: "string", default: "0" },
    cooldown: { type: "string", default: "60000" },
    timeout: { type: "string", default: "180000" },
  },
});

function intArg(name: string, raw: string | undefined, min: number): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min) {
    throw new Error(`--${name} must be an integer >= ${String(min)}, got ${String(raw)}`);
  }
  return n;
}

function git(...a: string[]): string {
  try {
    return execFileSync("git", a, { encoding: "utf8" }).trim();
  } catch {
    return "unknown";
  }
}

async function main(): Promise<number> {
  const reps = intArg("reps", args.reps, 1);
  const gaps: Record<Provider, number> = {
    gemini: intArg("gap-gemini", args["gap-gemini"], 0),
    groq: intArg("gap-groq", args["gap-groq"], 0),
    ollama: intArg("gap-ollama", args["gap-ollama"], 0),
  };
  const cooldownMs = intArg("cooldown", args.cooldown, 0);
  const timeoutMs = intArg("timeout", args.timeout, 1000);
  const gatewayUrl = args.gateway.replace(/\/+$/, "");
  const outPath = resolve(args.out);
  const base = outPath.replace(/\.jsonl$/, "");
  const metaPath = `${base}.meta.json`;
  const serverPath = `${base}.server.json`;

  if ([outPath, metaPath, serverPath].some((p) => existsSync(p))) {
    console.error(
      `refusing to overwrite ${outPath} (or its .meta/.server files). Use a new --out.`,
    );
    return 1;
  }
  if (!process.env.GEMINI_API_KEY || !process.env.GROQ_API_KEY) {
    console.error("missing GEMINI_API_KEY or GROQ_API_KEY (see .env.example)");
    return 1;
  }
  try {
    const h = await fetch(`${gatewayUrl}/health`, { signal: AbortSignal.timeout(5000) });
    if (!h.ok) throw new Error(`HTTP ${String(h.status)}`);
  } catch (err) {
    console.error(
      `gateway not reachable at ${gatewayUrl} (${(err as Error).message}). Start it: npm run dev`,
    );
    return 1;
  }

  const { set, sha256 } = await loadFrozenPromptSet();
  const wanted = args.prompts?.split(",").map((s) => s.trim());
  const prompts = wanted ? set.prompts.filter((p) => wanted.includes(p.id)) : set.prompts;
  const unknown = wanted?.filter((id) => !set.prompts.some((p) => p.id === id)) ?? [];
  if (unknown.length > 0 || prompts.length === 0) {
    console.error(`unknown or empty --prompts: ${unknown.join(", ") || "(none selected)"}`);
    return 1;
  }
  const byId = new Map(prompts.map((p) => [p.id, p]));
  const schedule = buildPairSchedule(
    prompts.map((p) => p.id),
    reps,
    PROVIDERS,
  );

  const dbUrl = process.env.DATABASE_URL;
  const pool = createPool(dbUrl);
  await checkDatabase(pool, dbUrl);
  const keys = new PgKeyStore(pool);

  const startedAt = new Date().toISOString();
  const runId = `overhead-${startedAt.replace(/[:.]/g, "-")}`;
  const { key, stored } = await keys.create(runId);

  const direct: DirectConfig = {
    models: MODELS,
    geminiApiKey: process.env.GEMINI_API_KEY,
    groqApiKey: process.env.GROQ_API_KEY,
    ollamaBaseUrl: process.env.OLLAMA_BASE_URL ?? "http://127.0.0.1:11434",
    ollamaKeepAlive: "30m", // same as the gateway's Ollama adapter
    timeoutMs,
  };
  const gateway = { baseUrl: gatewayUrl, apiKey: key, timeoutMs };

  const meta = {
    runId,
    kind: "direct-vs-gateway",
    startedAt,
    finishedAt: null as string | null,
    command: ["npm run overhead --", ...process.argv.slice(2)].join(" "),
    gitCommit: git("rev-parse", "HEAD"),
    gitDirty: git("status", "--porcelain") !== "",
    node: process.version,
    platform: `${process.platform}-${process.arch}`,
    gatewayUrl,
    models: MODELS,
    gatewayModels: Object.fromEntries(PROVIDERS.map((p) => [p, `${p}/${MODELS[p]}`])),
    promptSetVersion: set.version,
    promptSetSha256: sha256,
    temperature: set.temperature,
    reps,
    promptIds: prompts.map((p) => p.id),
    plannedCalls: schedule.length,
    gapsMs: gaps,
    cooldownMs,
    timeoutMs,
    completedCalls: 0,
    failedCalls: 0,
  };
  await mkdir(dirname(outPath), { recursive: true });
  await writeFile(metaPath, JSON.stringify(meta, null, 2) + "\n");
  await writeFile(outPath, "");
  console.log(`run ${runId}: ${String(schedule.length)} calls -> ${outPath}`);

  const requestIds: string[] = [];
  const pacer = new Pacer(gaps);
  try {
    for (const entry of schedule) {
      const prompt = byId.get(entry.promptId);
      if (!prompt) throw new Error(`schedule references unknown prompt ${entry.promptId}`);
      const chat = {
        messages: prompt.messages,
        maxTokens: prompt.max_tokens,
        temperature: set.temperature,
      };
      await pacer.acquire(entry.provider);
      const rowStart = new Date().toISOString();
      const m =
        entry.side === "direct"
          ? { ...(await streamDirect(entry.provider, chat, direct)), requestId: null }
          : await streamGateway(
              entry.provider,
              `${entry.provider}/${MODELS[entry.provider]}`,
              chat,
              gateway,
            );
      if (m.httpStatus === 429) pacer.coolDown(entry.provider, cooldownMs);
      if (m.requestId) requestIds.push(m.requestId);

      const row = {
        runId,
        seq: entry.seq,
        warmup: entry.warmup,
        rep: entry.rep,
        promptId: entry.promptId,
        category: prompt.category,
        startedAt: rowStart,
        side: entry.side,
        pair: entry.pair,
        ...m,
      };
      await appendFile(outPath, JSON.stringify(row) + "\n");
      meta.completedCalls++;
      if (!m.ok) meta.failedCalls++;

      const t = (v: number | null) => (v === null ? "-" : `${String(Math.round(v))}ms`);
      console.log(
        `[${String(entry.seq + 1)}/${String(schedule.length)}] ` +
          `${entry.warmup ? "warmup" : `rep ${String(entry.rep)}`} ${entry.promptId} ` +
          `${entry.provider.padEnd(6)} ${entry.side.padEnd(7)} ` +
          (m.ok
            ? `ok   ttfb ${t(m.ttfbMs)} total ${t(m.totalMs)}`
            : `FAIL ${m.errorKind ?? "?"} ${m.errorMessage?.slice(0, 100) ?? ""}`),
      );
    }

    // The gateway writes request_logs in the background; give it a moment, then join.
    await new Promise((r) => setTimeout(r, 3000));
    const res = await pool.query<{
      request_id: string;
      status: number;
      gateway_overhead_ms: number | null;
    }>(
      "SELECT request_id, status, gateway_overhead_ms FROM request_logs WHERE request_id = ANY($1::uuid[])",
      [requestIds],
    );
    const server: ServerRow[] = res.rows.map((r) => ({
      requestId: r.request_id,
      status: r.status,
      gatewayOverheadMs: r.gateway_overhead_ms,
    }));
    await writeFile(serverPath, JSON.stringify(server, null, 2) + "\n");
    console.log(
      `request_logs rows found for ${String(server.length)} of ${String(requestIds.length)} gateway calls`,
    );
  } finally {
    await keys.revoke(stored.id);
    meta.finishedAt = new Date().toISOString();
    await writeFile(metaPath, JSON.stringify(meta, null, 2) + "\n");
    await pool.end();
  }
  console.log(
    `done: ${String(meta.completedCalls)} calls, ${String(meta.failedCalls)} failed. ` +
      `Next: npm run overhead:summary -- ${args.out}`,
  );
  return 0;
}

process.exitCode = await main();
