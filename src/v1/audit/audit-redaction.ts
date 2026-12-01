/** Keys whose values never reach the audit log. */
const SECRET_KEY =
  /(pass(word)?|secret|token|authorization|cookie|api[-_]?key|app[-_]?key|private[-_]?key|captcha|otp|signature|^code$)/i;
const MAX_DEPTH = 6;
const MAX_ARRAY = 200;
const MAX_STRING = 2_000;
export const MAX_DETAILS_BYTES = 16_384;

function scrub(value: unknown, depth: number): unknown {
  if (value === null || value === undefined) return value ?? null;
  if (typeof value === 'string') {
    return value.length > MAX_STRING
      ? `${value.slice(0, MAX_STRING)}… (${value.length} chars)`
      : value;
  }
  if (typeof value !== 'object') return value;
  if (depth >= MAX_DEPTH) return '[nested]';
  if (Buffer.isBuffer(value)) return `[${value.length} bytes]`;
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) {
    const items = value
      .slice(0, MAX_ARRAY)
      .map((item) => scrub(item, depth + 1));
    if (value.length > MAX_ARRAY)
      items.push(`… ${value.length - MAX_ARRAY} more`);
    return items;
  }
  const out: Record<string, unknown> = {};
  for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
    out[key] = SECRET_KEY.test(key) ? '[redacted]' : scrub(inner, depth + 1);
  }
  return out;
}

/**
 * A copy of a request body (or params / query) that is safe to keep for years:
 * secret-looking keys replaced by '[redacted]', long strings and arrays cut,
 * and the whole thing capped at {@link MAX_DETAILS_BYTES}.
 */
export function redactForAudit(value: unknown): unknown {
  const scrubbed = scrub(value, 0);
  const json = JSON.stringify(scrubbed) ?? 'null';
  if (Buffer.byteLength(json) <= MAX_DETAILS_BYTES) return scrubbed;
  return {
    truncated: true,
    bytes: Buffer.byteLength(json),
    preview: Buffer.from(json).subarray(0, MAX_DETAILS_BYTES).toString('utf8'),
  };
}
