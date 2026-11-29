# Direct baseline summary

- Run: `direct-2026-11-28T12-55-14-557Z`
- Source: `results/baseline_direct.jsonl`
- Command: `npm run baseline --`
- Started: 2026-11-28T12:55:14.557Z
- Git commit: `af54dd9d9e12f8744da209657b88c0f2b35a98b5`
- Prompt set sha256: `590701c99514788e5145c37bb52bd34771b79887b8805ec64cbc50c5978b12b6`

All times in ms. Nearest-rank percentiles over successful, non-warm-up calls only.
TTFB = first response body byte; TTFT = first visible answer text (hidden reasoning
excluded); Total = end of stream.

## Per provider

| Provider (model) | OK / attempted | TTFB p50 | TTFB p95 | TTFT p50 | TTFT p95 | Total p50 | Total p95 | Failures |
|---|---|---|---|---|---|---|---|---|
| gemini (gemini-3.1-flash-lite) | 78 / 100 | 2403 | 51284 | 2403 | 51284 | 2587 | 51667 | 19x http 503, 2x timeout, 1x network |
| groq (openai/gpt-oss-20b) | 100 / 100 | 532 | 1289 | 693 (n=93) | 3684 (n=93) | 815 | 1789 | none |
| ollama (qwen2.5-coder:7b) | 100 / 100 | 265 | 1501 | 265 | 1501 | 9328 | 30543 | none |

## Per provider and prompt category

| Provider / category | OK / attempted | TTFB p50 | TTFB p95 | TTFT p50 | TTFT p95 | Total p50 | Total p95 | Failures |
|---|---|---|---|---|---|---|---|---|
| gemini / short | 25 / 35 | 3336 | 11915 | 3336 | 11915 | 3336 | 11931 | 8x http 503, 2x timeout |
| gemini / medium | 29 / 35 | 1806 | 51284 | 1806 | 51284 | 2117 | 51667 | 5x http 503, 1x network |
| gemini / long | 24 / 30 | 2247 | 52907 | 2247 | 52907 | 2429 | 53082 | 6x http 503 |
| groq / short | 35 / 35 | 531 | 3615 | 614 | 3684 | 666 | 3853 | none |
| groq / medium | 35 / 35 | 522 | 3897 | 666 | 3973 | 779 | 4530 | none |
| groq / long | 30 / 30 | 550 | 1289 | 1013 (n=23) | 1687 (n=23) | 1081 | 1789 | none |
| ollama / short | 35 / 35 | 570 | 900 | 570 | 900 | 1910 | 4551 | none |
| ollama / medium | 35 / 35 | 221 | 1067 | 221 | 1067 | 9670 | 21291 | none |
| ollama / long | 30 / 30 | 271 | 14724 | 271 | 14724 | 16084 | 59443 | none |
