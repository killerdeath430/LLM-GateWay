/**
 * Direct vs gateway summary for Unit 1.8 (results/baseline_gateway.*).
 * Callers: scripts/summarize-overhead.ts; tested in tests/overhead-summary.test.ts.
 *
 * Three views, per provider (decision D32):
 *   1. Each side on its own: p50/p95 of TTFB, TTFT, total over successful non-warm-up calls,
 *      with failure counts (same rules as the 0.4 summary).
 *   2. Paired overhead: for each pair where BOTH sides succeeded, gateway minus direct, for TTFB
 *      and total; then p50/p95 of those differences. Pairing cancels most network and provider
 *      variance, which is why calls were interleaved. A difference can be negative (the gateway
 *      call happened to get a faster provider response).
 *   3. Server-measured overhead: request_logs.gateway_overhead_ms for the gateway calls (total
 *      minus time waiting on the provider, measured inside the gateway). Independent of the
 *      client-side pairing, so the two should roughly agree.
 * All percentiles are nearest-rank (scripts/lib/stats.ts): every value is an observed one.
 */
import { PROVIDERS, type Provider } from "./direct-stream.js";
import { percentile } from "./stats.js";
import { type BaselineRow, parseRows } from "./summary.js";

export type OverheadRow = BaselineRow & {
  side: "direct" | "gateway";
  pair: number | null;
  requestId: string | null;
};

/** One request_logs row for a gateway call, joined by request id (written by the runner). */
export interface ServerRow {
  requestId: string;
  status: number;
  gatewayOverheadMs: number | null;
}

export function parseOverheadRows(text: string): OverheadRow[] {
  return parseRows(text).map((r, i) => {
    const x = r as Partial<OverheadRow>;
    if (x.side !== "direct" && x.side !== "gateway") {
      throw new Error(`row ${String(i + 1)}: side must be direct or gateway`);
    }
    return r as OverheadRow;
  });
}

interface Pct {
  n: number;
  p50: number | undefined;
  p95: number | undefined;
}
const pct = (xs: number[]): Pct => ({
  n: xs.length,
  p50: percentile(xs, 50),
  p95: percentile(xs, 95),
});
const nums = (xs: (number | null)[]) => xs.filter((x): x is number => x !== null);

export interface SideStats {
  attempted: number;
  ok: number;
  failures: Record<string, number>;
  ttfb: Pct;
  ttft: Pct;
  total: Pct;
}

export interface ProviderOverhead {
  provider: Provider;
  direct: SideStats;
  gateway: SideStats;
  /** gateway - direct, over pairs where both succeeded */
  pairs: number;
  ttfbDelta: Pct;
  totalDelta: Pct;
  /** request_logs.gateway_overhead_ms over successful gateway calls */
  server: Pct;
}

function failureKey(r: BaselineRow): string {
  const kind = r.errorKind ?? "unknown";
  return kind === "http" && r.httpStatus !== null ? `http ${String(r.httpStatus)}` : kind;
}

function side(rows: OverheadRow[]): SideStats {
  const ok = rows.filter((r) => r.ok);
  const failures: Record<string, number> = {};
  for (const r of rows) if (!r.ok) failures[failureKey(r)] = (failures[failureKey(r)] ?? 0) + 1;
  return {
    attempted: rows.length,
    ok: ok.length,
    failures,
    ttfb: pct(nums(ok.map((r) => r.ttfbMs))),
    ttft: pct(nums(ok.map((r) => r.ttftMs))),
    total: pct(nums(ok.map((r) => r.totalMs))),
  };
}

export function summarizeOverhead(
  rows: readonly OverheadRow[],
  server: readonly ServerRow[] = [],
): { runId: string; providers: ProviderOverhead[] } {
  const runIds = [...new Set(rows.map((r) => r.runId))];
  if (runIds.length !== 1 || runIds[0] === undefined) {
    throw new Error(`expected rows from exactly one run, found ${String(runIds.length)}`);
  }
  const measured = rows.filter((r) => !r.warmup);
  const serverById = new Map(server.map((s) => [s.requestId, s]));

  const providers = PROVIDERS.filter((p) => measured.some((r) => r.provider === p)).map((p) => {
    const mine = measured.filter((r) => r.provider === p);
    const direct = mine.filter((r) => r.side === "direct");
    const gateway = mine.filter((r) => r.side === "gateway");

    const ttfbDelta: number[] = [];
    const totalDelta: number[] = [];
    let pairs = 0;
    for (const g of gateway) {
      const d = direct.find((x) => x.pair === g.pair);
      if (!d || !d.ok || !g.ok) continue;
      pairs++;
      if (g.ttfbMs !== null && d.ttfbMs !== null) ttfbDelta.push(g.ttfbMs - d.ttfbMs);
      if (g.totalMs !== null && d.totalMs !== null) totalDelta.push(g.totalMs - d.totalMs);
    }

    const serverOverhead = nums(
      gateway
        .filter((g) => g.ok && g.requestId !== null)
        .map((g) => serverById.get(g.requestId ?? "")?.gatewayOverheadMs ?? null),
    );

    return {
      provider: p,
      direct: side(direct),
      gateway: side(gateway),
      pairs,
      ttfbDelta: pct(ttfbDelta),
      totalDelta: pct(totalDelta),
      server: pct(serverOverhead),
    };
  });
  return { runId: runIds[0], providers };
}

const ms = (v: number | undefined): string => (v === undefined ? "-" : String(Math.round(v)));
const ms1 = (v: number | undefined): string => (v === undefined ? "-" : v.toFixed(1));
const fails = (f: Record<string, number>) => {
  const parts = Object.entries(f).map(([k, n]) => `${String(n)}x ${k}`);
  return parts.length === 0 ? "none" : parts.join(", ");
};

export function renderOverheadMarkdown(
  s: ReturnType<typeof summarizeOverhead>,
  ctx: { source: string; command?: string; startedAt?: string; gitCommit?: string },
): string {
  const lines = [
    "# Direct vs gateway summary",
    "",
    `- Run: \`${s.runId}\``,
    `- Source: \`${ctx.source}\``,
    ...(ctx.command ? [`- Command: \`${ctx.command}\``] : []),
    ...(ctx.startedAt ? [`- Started: ${ctx.startedAt}`] : []),
    ...(ctx.gitCommit ? [`- Git commit: \`${ctx.gitCommit}\``] : []),
    "",
    "All times in ms; nearest-rank percentiles over successful, non-warm-up calls.",
    "",
    "## Latency by side",
    "",
    "| Provider | Side | OK / attempted | TTFB p50 | TTFB p95 | TTFT p50 | TTFT p95 | Total p50 | Total p95 | Failures |",
    "|---|---|---|---|---|---|---|---|---|---|",
  ];
  for (const p of s.providers) {
    for (const [name, st] of [
      ["direct", p.direct],
      ["gateway", p.gateway],
    ] as const) {
      lines.push(
        `| ${p.provider} | ${name} | ${String(st.ok)} / ${String(st.attempted)} | ${ms(st.ttfb.p50)} | ${ms(st.ttfb.p95)} | ${ms(st.ttft.p50)} | ${ms(st.ttft.p95)} | ${ms(st.total.p50)} | ${ms(st.total.p95)} | ${fails(st.failures)} |`,
      );
    }
  }
  lines.push(
    "",
    "## Gateway overhead",
    "",
    "Paired: gateway minus direct for each back-to-back pair where both calls succeeded (can be",
    "negative). Server-measured: request_logs.gateway_overhead_ms, i.e. time inside the gateway",
    "minus time waiting on the provider.",
    "",
    "| Provider | Pairs | TTFB delta p50 | TTFB delta p95 | Total delta p50 | Total delta p95 | Server overhead p50 | Server overhead p95 |",
    "|---|---|---|---|---|---|---|---|",
  );
  for (const p of s.providers) {
    lines.push(
      `| ${p.provider} | ${String(p.pairs)} | ${ms(p.ttfbDelta.p50)} | ${ms(p.ttfbDelta.p95)} | ${ms(p.totalDelta.p50)} | ${ms(p.totalDelta.p95)} | ${ms1(p.server.p50)} (n=${String(p.server.n)}) | ${ms1(p.server.p95)} |`,
    );
  }
  lines.push("");
  return lines.join("\n");
}
