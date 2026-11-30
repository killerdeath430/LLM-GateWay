/**
 * Last line of defence for secrets in logs: every log line is scrubbed before it is written.
 *
 * Why a stream filter and not only pino's field `redact`: field paths only cover places we
 * predicted (e.g. req.headers.authorization). A provider key can also turn up inside an error
 * message or a stack (say, an upstream library echoing a URL), and that is exactly the case that
 * leaks. Filtering the final text catches it wherever it is.
 *
 * What is masked:
 *   - the exact values of the provider keys (the Gemini key has no recognizable prefix, so exact
 *     matching is required)
 *   - anything shaped like a gateway client key (gw_ + 43 chars), Groq key (gsk_...) or Google
 *     key (AIza...)
 *
 * Caller: src/server.ts wraps the logger destination with this when logging is enabled.
 */

const PATTERNS: readonly [RegExp, string][] = [
  [/\bgw_[A-Za-z0-9_-]{43}/g, "gw_***"],
  [/\bgsk_\w{20,}/g, "***"],
  [/\bAIza[\w-]{20,}/g, "***"],
];

/** Secrets shorter than this are ignored: masking e.g. "a" would garble every log line. */
const MIN_SECRET_LENGTH = 8;

export function scrubSecrets(text: string, secrets: readonly (string | undefined)[]): string {
  let out = text;
  for (const s of secrets) {
    if (s !== undefined && s.length >= MIN_SECRET_LENGTH) out = out.replaceAll(s, "***");
  }
  for (const [re, mask] of PATTERNS) out = out.replace(re, mask);
  return out;
}

export interface LineSink {
  write(line: string): unknown;
}

/** A pino-compatible destination that scrubs each line, then forwards it to `dest`. */
export function redactingStream(
  dest: LineSink,
  secrets: readonly (string | undefined)[],
): { write(line: string): boolean } {
  return {
    write(line: string): boolean {
      dest.write(scrubSecrets(line, secrets));
      return true;
    },
  };
}
