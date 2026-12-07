const REDACTED = '[REDACTED]';
const sensitiveKeyPattern =
  /(?:authorization|cookie|password|passwd|secret|token|api[-_]?key|credential|prompt|requestbody|responsebody)/iu;
const sensitiveValuePatterns = [
  /\bBearer\s+[A-Za-z0-9._~+/=-]+/giu,
  /\bBasic\s+[A-Za-z0-9+/=]+/giu,
  /\b(?:sk|ghp|github_pat)_[A-Za-z0-9_-]{12,}\b/gu,
];

export interface RedactionLimits {
  readonly maxDepth: number;
  readonly maxFields: number;
  readonly maxFieldBytes: number;
}

export function sanitizeLogFields(
  fields: Readonly<Record<string, unknown>>,
  limits: RedactionLimits,
): Record<string, unknown> {
  return sanitizeObject(fields, limits, 0, new WeakSet<object>());
}

function sanitizeObject(
  input: Readonly<Record<string, unknown>>,
  limits: RedactionLimits,
  depth: number,
  seen: WeakSet<object>,
): Record<string, unknown> {
  if (depth >= limits.maxDepth) return { truncated: '[MAX_DEPTH]' };
  if (seen.has(input)) return { circular: '[CIRCULAR]' };
  seen.add(input);

  const result: Record<string, unknown> = {};
  const entries = Object.entries(input).slice(0, limits.maxFields);
  for (const [key, value] of entries) {
    result[key] = sensitiveKeyPattern.test(key)
      ? REDACTED
      : sanitizeValue(value, limits, depth + 1, seen);
  }
  if (Object.keys(input).length > entries.length) result['truncatedFields'] = true;
  return result;
}

function sanitizeValue(
  value: unknown,
  limits: RedactionLimits,
  depth: number,
  seen: WeakSet<object>,
): unknown {
  if (typeof value === 'string') return truncate(redactString(value), limits.maxFieldBytes);
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) return value;
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Error)
    return {
      name: value.name,
      message: truncate(redactString(value.message), limits.maxFieldBytes),
    };
  if (Array.isArray(value)) {
    return value
      .slice(0, limits.maxFields)
      .map((item) => sanitizeValue(item, limits, depth + 1, seen));
  }
  if (typeof value === 'object') {
    return sanitizeObject(value as Record<string, unknown>, limits, depth, seen);
  }
  return `[${typeof value}]`;
}

function redactString(value: string): string {
  return sensitiveValuePatterns.reduce(
    (current, pattern) => current.replace(pattern, REDACTED),
    value,
  );
}

function truncate(value: string, maximumBytes: number): string {
  if (Buffer.byteLength(value, 'utf8') <= maximumBytes) return value;
  let end = Math.min(value.length, maximumBytes);
  while (Buffer.byteLength(value.slice(0, end), 'utf8') > maximumBytes) end -= 1;
  return `${value.slice(0, end)}[TRUNCATED]`;
}
