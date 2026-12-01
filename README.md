# llm-gateway

An OpenAI-compatible LLM gateway in front of Gemini, Groq and Ollama, with model-alias routing, client API keys, streaming, and per-request logging of tokens, latency and cost.

> **Status: Phase 1 complete.** `POST /v1/chat/completions` routes to Groq, Gemini or Ollama by alias, streaming (OpenAI-format SSE ending with `data: [DONE]`) or not, with OpenAI-format responses and errors. `GET /v1/models` lists what can be used. Every `/v1` request needs a gateway-issued API key. Every chat request is logged to Postgres with tokens, latency and cost. Gateway overhead is measured (see Results). The official OpenAI SDK works against it by changing only `baseURL` and the API key.

## Status

| Phase | Scope                                                                                                    | State                               |
| ----- | -------------------------------------------------------------------------------------------------------- | ----------------------------------- |
| 0     | Setup, Postgres, connectivity, direct latency baseline                                                   | Done                                |
| 1     | `/v1/chat/completions` (stream and non-stream), aliases, client keys, logging and cost, gateway overhead | Done                                |
| 2+    | Retries, failover, rate limiting, caching, evals, dashboards, deployment                                 | Future work, not in this engagement |

## Quick start

Requires Node 24+, npm, and Docker.

```bash
npm ci
cp .env.example .env    # fill in provider keys (never commit .env)
docker compose up -d    # Postgres on 127.0.0.1:5433
npm run migrate         # creates api_keys and request_logs; safe to re-run
npm run create-key -- --name "my laptop"   # prints a gw_... key once: save it
npm run dev             # http://127.0.0.1:8080/health
```

| Script                     | What it does                                                               |
| -------------------------- | -------------------------------------------------------------------------- |
| `npm run build`            | Compile `src/` to `dist/`                                                  |
| `npm run typecheck`        | Type-check src, tests and scripts                                          |
| `npm run lint`             | ESLint plus a Prettier check                                               |
| `npm test`                 | Vitest (never calls real providers)                                        |
| `npm run test:live`        | Opt-in smoke test: one tiny real call per provider                         |
| `npm run test:db`          | Tests against the local Postgres (needs `docker compose up -d`)            |
| `npm run create-key`       | Create a client API key (`-- --name "label"`), shown once                  |
| `npm run migrate`          | Apply pending SQL migrations                                               |
| `npm run connectivity`     | One direct call to each provider (2 free-tier calls + local Ollama)        |
| `npm run baseline`         | Direct streaming latency baseline (303 calls, see Results)                 |
| `npm run baseline:summary` | p50/p95 tables from a baseline `.jsonl`                                    |
| `npm run overhead`         | Direct vs gateway pairs (gateway must be running; see Results)             |
| `npm run overhead:join`    | Join a run's gateway calls to `request_logs` (for interrupted runs)        |
| `npm run overhead:summary` | Direct vs gateway tables from an overhead `.jsonl`                         |
| `npm run example:sdk`      | The official OpenAI SDK against the running gateway (`GATEWAY_KEY=gw_...`) |

## Using the gateway

With `npm run dev` running, send OpenAI-format requests with your key as `Authorization: Bearer <key>` (what OpenAI SDKs send as `apiKey`). A missing, wrong or revoked key gets 401; `/health` needs no key. `model` is an alias or an exact `<provider>/<model>` id from [config/models.yaml](config/models.yaml):

| Alias   | Provider and model                                       |
| ------- | -------------------------------------------------------- |
| `fast`  | Groq `openai/gpt-oss-20b`                                |
| `smart` | Gemini `gemini-3.1-flash-lite` (the other hosted option) |
| `local` | Ollama `qwen2.5-coder:7b` on this machine                |

```bash
export GATEWAY_KEY=gw_...   # from npm run create-key

curl http://127.0.0.1:8080/v1/models -H "Authorization: Bearer $GATEWAY_KEY"

curl http://127.0.0.1:8080/v1/chat/completions \
  -H "Authorization: Bearer $GATEWAY_KEY" \
  -H "content-type: application/json" \
  -d '{"model": "fast", "messages": [{"role": "user", "content": "Reply with exactly: pong"}]}'

# streaming: add "stream": true (and -N so curl prints events as they arrive)
curl -N http://127.0.0.1:8080/v1/chat/completions \
  -H "Authorization: Bearer $GATEWAY_KEY" \
  -H "content-type: application/json" \
  -d '{"model": "fast", "stream": true, "messages": [{"role": "user", "content": "Reply with exactly: pong"}]}'
```

Streaming sends `chat.completion.chunk` events (`delta.role` first, then `delta.content` pieces, then `finish_reason`) and ends with `data: [DONE]`. If the provider fails before the first chunk, you get a normal JSON error with the right HTTP status. If it fails mid-stream, you get one `data: {"error": {...}}` event and **no** `[DONE]`, so a cut-off answer never looks complete. If the client disconnects, the gateway cancels the provider request.

The response's `model` field names the provider and model that actually answered. Supported request fields: `model`, `messages` (system/user/assistant, text only), `temperature`, `top_p`, `max_tokens`, `stop`, `stream`. Any other field, including `tools`, returns 400 naming the field. Client keys are stored only as SHA-256 hashes (the raw key is shown once at creation); provider keys stay in environment variables and are scrubbed from every log line. Errors use OpenAI's `{"error": {...}}` shape, with these types: `invalid_request`, `auth_error`, `provider_rate_limited`, `provider_unavailable`, `provider_timeout`, `provider_bad_response`, `internal_error`.

## Using the official OpenAI SDK

An unmodified OpenAI SDK client works against the gateway. Only these two settings change:

```ts
import OpenAI from "openai";

const client = new OpenAI({
  baseURL: "http://127.0.0.1:8080/v1", // was: default (api.openai.com)
  apiKey: process.env.GATEWAY_KEY, // was: OPENAI_API_KEY (now a gw_... key from npm run create-key)
});

const completion = await client.chat.completions.create({
  model: "fast", // any alias or exact id from GET /v1/models
  messages: [{ role: "user", content: "Reply with exactly: pong" }],
});

const stream = await client.chat.completions.create({
  model: "fast",
  messages: [/* ... */],
  stream: true,
});
for await (const chunk of stream) process.stdout.write(chunk.choices[0]?.delta.content ?? "");
```

The full program is [examples/openai-sdk.ts](examples/openai-sdk.ts) (`GATEWAY_KEY=gw_... npm run example:sdk`). [tests/openai-sdk.test.ts](tests/openai-sdk.test.ts) runs the real SDK (`openai` 7.66.0) against the real server on every `npm test`. It covers:

- non-streaming completions, with usage and the `x-request-id` header;
- streaming to the end;
- `models.list()`;
- gateway errors arriving as the SDK's own classes (`AuthenticationError`, `BadRequestError`, `RateLimitError`);
- a provider failing mid-stream making the SDK throw, rather than ending quietly.

Known limitation: the SDK now marks `max_tokens` as deprecated in favour of `max_completion_tokens`. The gateway supports only `max_tokens`, and rejects `max_completion_tokens` with a 400 that names the field.

## Request logging and cost

Every `POST /v1/chat/completions`, including rejected ones (400, 401), becomes one row in the Postgres `request_logs` table:

- **identity and routing:** request id (also returned as the `x-request-id` header), API key id, requested model, provider, answering model, stream flag;
- **outcome:** status and error type;
- **usage and timing:** input and output tokens, time to first byte, total latency, gateway overhead (total minus time waiting on the provider);
- **cost and prompt:** the cost, and a SHA-256 hash of the prompt.

Prompt and answer text are never stored.

- **Tokens** come from the provider. If a provider reports none, they are estimated at about 4 characters per token and marked `token_source = estimated`. On errors they are left NULL (unknown), not 0.
- **Cost** comes from [config/prices.yaml](config/prices.yaml), which records each price's source URL and the date it was checked. It is computed exactly, in integer units, not floating point. This project runs on free tiers, so the real bill is $0. **`cost_usd` is what the same traffic would cost at paid standard-tier prices.** Ollama is 0.
- **Logging never slows or breaks a response.** Rows are written in the background. If Postgres is down, requests still succeed: client keys are cached briefly, and failed log writes are counted in `GET /health` (`log_writes.failed`), never retried. A key checked within the last 60 s needs no database lookup. During an outage, a key checked within the last hour keeps working. The trade-off: a revoked key can keep working for up to 60 s, or up to an hour during an outage.

## Providers

| Provider | Endpoint                             | Model                   |
| -------- | ------------------------------------ | ----------------------- |
| Gemini   | native `generateContent`             | `gemini-3.1-flash-lite` |
| Groq     | OpenAI-compatible `chat/completions` | `openai/gpt-oss-20b`    |
| Ollama   | native `/api/chat` (local)           | `qwen2.5-coder:7b`      |

## Results

### Direct baseline (no gateway)

Streaming calls straight to each provider: 20 frozen prompts ([data/baseline_prompts.json](data/baseline_prompts.json)) x 5 reps, temperature 0, all three providers interleaved with rotating order, after one warm-up call each. No retries.

- Command: `npm run baseline` then `npm run baseline:summary`
- Run: `direct-2026-11-28T12-55-14-557Z` (2026-11-28, git `af54dd9`), from one machine and network, single concurrency
- Raw rows: [results/baseline_direct.jsonl](results/baseline_direct.jsonl) · run settings: [results/baseline_direct.meta.json](results/baseline_direct.meta.json) · full tables incl. per category: [results/baseline_direct.summary.md](results/baseline_direct.summary.md)

| Provider (model)                   | OK / attempted | TTFB p50 | TTFB p95 | TTFT p50   | TTFT p95    | Total p50 | Total p95 |
| ---------------------------------- | -------------- | -------- | -------- | ---------- | ----------- | --------- | --------- |
| Gemini (`gemini-3.1-flash-lite`)   | 78 / 100       | 2403     | 51284    | 2403       | 51284       | 2587      | 51667     |
| Groq (`openai/gpt-oss-20b`)        | 100 / 100      | 532      | 1289     | 693 (n=93) | 3684 (n=93) | 815       | 1789      |
| Ollama (`qwen2.5-coder:7b`, local) | 100 / 100      | 265      | 1501     | 265        | 1501        | 9328      | 30543     |

All times in ms, nearest-rank percentiles over successful calls only. TTFB = first response body byte; TTFT = first visible answer text (hidden reasoning excluded); Total = end of stream.

What the numbers mean, plainly:

- **Gemini was degraded during this run:** 22 of 100 calls failed (19x HTTP 503 "high demand", 2x 180 s timeout, 1x network error), and its p95 is dominated by very slow successful calls. It also delivers the answer almost all at once (median 191 ms from first byte to end of stream), so its TTFB and TTFT are the same. This is one run on one day; Gemini numbers in particular should not be read as typical.
- **Groq's reasoning sometimes used the whole token budget:** 21 calls stopped at the 512-token cap (`finishReason: "length"`), and 7 of them (long prompts `l02` and `l06`) produced no visible answer at all, which is why TTFT has n=93. They are HTTP successes but not useful answers.
- **Ollama runs on local hardware**, so its numbers are not comparable to the hosted providers. It sends nothing until the first token is ready, so its TTFB is its TTFT; long prompts are slow to read locally.

### Gateway overhead

Every frozen prompt went to each provider twice, back to back: once directly, and once through the gateway running as its own process. The order inside each pair alternated. Both sides were streamed and measured the same way, using the same pacing as the direct baseline.

- Command: `npm run overhead` (gateway started separately), then `npm run overhead:join` and `npm run overhead:summary`
- Run: `overhead-2026-11-30T12-01-54-305Z` (2026-11-30, git `c5107c0`), one machine and network, single concurrency
- **The run was interrupted at 546 of 606 calls** (the session ended): repetitions 1–4 are complete, plus 90 of repetition 5's 150 pairs. That gives 270 complete pairs and no half pairs. The meta file says `finishedAt: null`, which is accurate. The request_logs join was then written by `npm run overhead:join`.
- Raw rows: [results/baseline_gateway.jsonl](results/baseline_gateway.jsonl) · gateway-side rows: [results/baseline_gateway.server.json](results/baseline_gateway.server.json) · settings: [results/baseline_gateway.meta.json](results/baseline_gateway.meta.json) · full tables: [results/baseline_gateway.summary.md](results/baseline_gateway.summary.md)

| Provider | Gateway's own overhead p50 / p95 | Paired total delta p50 / p95 | Pairs | TTFT p50, direct → gateway | Total p50, direct → gateway | OK direct / gateway |
| -------- | -------------------------------- | ---------------------------- | ----- | -------------------------- | --------------------------- | ------------------- |
| Groq     | 0.6 / 29.8 ms (n=90)             | +16 / +269 ms                | 90    | 656 → 629 ms               | 748 → 749 ms                | 90 / 90             |
| Gemini   | 0.6 / 26.0 ms (n=71)             | +29 / +29,774 ms             | 62    | 1,556 → 1,359 ms           | 1,839 → 1,895 ms            | 75 / 90 · 71 / 90   |
| Ollama   | 0.6 / 15.6 ms (n=90)             | +14 / +2,093 ms              | 89    | 195 → 172 ms               | 8,252 → 8,208 ms            | 89 / 90 · 90 / 90   |

"Gateway's own overhead" is `request_logs.gateway_overhead_ms`, measured inside the gateway: total time minus time spent waiting on the provider. "Paired delta" is gateway minus direct for each back-to-back pair where both calls succeeded. It includes the provider's own variation between two identical calls, so it is noisier, and its p95 mostly reflects the provider.

What the numbers mean, plainly:

- **The gateway itself adds well under a millisecond at the median** (0.6 ms for every provider) and tens of milliseconds at p95. That is small next to provider latency, which runs from hundreds of milliseconds to seconds.
- **For Groq, compare time to first visible token (TTFT) and total time, not TTFB.** Groq's direct stream sends bytes (hidden reasoning, an empty role chunk) before any visible text. The gateway deliberately does not forward hidden reasoning, so its first byte _is_ the first visible text. In the full table its TTFB p50 is 169 ms higher for that reason alone, while TTFT and total match. Groq's TTFT covers 76 of 90 calls on each side; the other 14 answers had no visible text, because reasoning used the whole token budget (as in the direct baseline).
- **Gemini was degraded again,** with HTTP 503 "high demand" on about 15% of calls on both sides. Its tails are not comparable between sides: direct calls waited up to 180 s, but the gateway's configured Gemini timeout is 60 s ([config/models.yaml](config/models.yaml)), so it ended 7 very slow calls with a 504. That makes the gateway's p95 look _better_ (33 s vs 66 s); it is not faster.
- **Ollama caches the prompt it just processed,** so whichever call of a pair goes second skips reading the prompt (seen in the trial run: 13.8 s vs 0.16 s to first byte on a long prompt). Alternating the order within pairs balances this across the run. For Ollama, the gateway's own measured overhead is the reliable number.

## Limitations

- Latency was measured from one machine and network at single concurrency. This is a baseline, not a load test, and provider latency varies by time of day.
- Some token counts may be estimated where a provider does not report usage while streaming (marked `token_source = estimated`).
- Ollama latency depends on local hardware and is not comparable to the hosted providers.
- Free-tier rate limits may affect the measurements.
- No reliability features yet: retries, failover, rate limiting and caching are Phase 2+ work.
- API subset only: text messages, no tool calling, no `max_completion_tokens` and no `stream_options`. Unsupported fields get a 400 that names the field.
