/**
 * Unit 1.8: write <name>.server.json for a run by joining its gateway calls to request_logs.
 * Usage: npm run overhead:join [-- results/baseline_gateway.jsonl]
 *
 * scripts/overhead.ts does this itself at the end of a run. This standalone version exists for
 * runs that were interrupted before that step (the 1.8 run stopped at 546/606 calls when the
 * machine restarted): it reads the x-request-ids recorded in the .jsonl and looks them up.
 * Refuses to overwrite an existing .server.json.
 */
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { checkDatabase, createPool } from "../src/db.js";
import { parseOverheadRows, type ServerRow } from "./lib/overhead-summary.js";

const input = resolve(process.argv[2] ?? "results/baseline_gateway.jsonl");
const serverPath = `${input.replace(/\.jsonl$/, "")}.server.json`;
if (existsSync(serverPath)) {
  console.error(`refusing to overwrite ${serverPath}`);
  process.exit(1);
}

const rows = parseOverheadRows(await readFile(input, "utf8"));
const ids = rows.filter((r) => r.side === "gateway" && r.requestId).map((r) => r.requestId);

const url = process.env.DATABASE_URL;
const pool = createPool(url);
try {
  await checkDatabase(pool, url);
  const res = await pool.query<{
    request_id: string;
    status: number;
    gateway_overhead_ms: number | null;
  }>(
    "SELECT request_id, status, gateway_overhead_ms FROM request_logs WHERE request_id = ANY($1::uuid[])",
    [ids],
  );
  const server: ServerRow[] = res.rows.map((r) => ({
    requestId: r.request_id,
    status: r.status,
    gatewayOverheadMs: r.gateway_overhead_ms,
  }));
  await writeFile(serverPath, JSON.stringify(server, null, 2) + "\n");
  console.log(
    `request_logs rows found for ${String(server.length)} of ${String(ids.length)} gateway calls`,
  );
  console.log(`written: ${serverPath}`);
} finally {
  await pool.end();
}
