# Direct vs gateway summary

- Run: `overhead-2026-11-30T12-01-54-305Z`
- Source: `results/baseline_gateway.jsonl`
- Command: `npm run overhead --`
- Started: 2026-11-30T12:01:54.305Z
- Git commit: `c5107c06f66523b7d46b9e0624f83ec9f9970f5c`

All times in ms; nearest-rank percentiles over successful, non-warm-up calls.

## Latency by side

| Provider | Side | OK / attempted | TTFB p50 | TTFB p95 | TTFT p50 | TTFT p95 | Total p50 | Total p95 | Failures |
|---|---|---|---|---|---|---|---|---|---|
| gemini | direct | 75 / 90 | 1556 | 65903 | 1556 | 65903 | 1839 | 65905 | 14x http 503, 1x timeout |
| gemini | gateway | 71 / 90 | 1358 | 33287 | 1359 | 33287 | 1895 | 33768 | 12x http 503, 7x http 504 |
| groq | direct | 90 / 90 | 527 | 706 | 656 | 1138 | 748 | 1228 | none |
| groq | gateway | 90 / 90 | 658 | 1327 | 629 | 1140 | 749 | 1327 | none |
| ollama | direct | 89 / 90 | 195 | 1014 | 195 | 1014 | 8252 | 30274 | 1x timeout |
| ollama | gateway | 90 / 90 | 172 | 1036 | 172 | 1036 | 8208 | 30549 | none |

## Gateway overhead

Paired: gateway minus direct for each back-to-back pair where both calls succeeded (can be
negative). Server-measured: request_logs.gateway_overhead_ms, i.e. time inside the gateway
minus time waiting on the provider.

| Provider | Pairs | TTFB delta p50 | TTFB delta p95 | Total delta p50 | Total delta p95 | Server overhead p50 | Server overhead p95 |
|---|---|---|---|---|---|---|---|
| gemini | 62 | 16 | 29851 | 29 | 29774 | 0.6 (n=71) | 26.0 |
| groq | 90 | 169 | 840 | 16 | 269 | 0.6 (n=90) | 29.8 |
| ollama | 89 | -48 | 911 | 14 | 2093 | 0.6 (n=90) | 15.6 |
