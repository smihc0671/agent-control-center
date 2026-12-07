export interface OpenCodePendingPermission {
  readonly nativeId: string;
  readonly nativeSessionId: string;
  readonly action: string;
  readonly resources: readonly string[];
  readonly metadataPresent: boolean;
}

export function translateOpenCodePermission(
  value: unknown,
  expectedSessionId: string,
): OpenCodePendingPermission {
  if (!validText(expectedSessionId, 256)) {
    throw new Error('Expected OpenCode session identity is invalid.');
  }
  const permission = record(value);
  const nativeId = string(permission?.['id']);
  const nativeSessionId = string(permission?.['sessionID']);
  const action = string(permission?.['permission']);
  const patterns = permission?.['patterns'];
  if (
    nativeId === undefined ||
    nativeSessionId !== expectedSessionId ||
    action === undefined ||
    !Array.isArray(patterns) ||
    patterns.length < 1 ||
    patterns.length > 100
  ) {
    throw new Error('Malformed or mismatched OpenCode pending permission.');
  }
  const resources: string[] = [];
  for (const pattern of patterns) {
    const resource = string(pattern, 512);
    if (resource === undefined) throw new Error('Malformed OpenCode permission resource.');
    resources.push(resource);
  }
  return {
    nativeId,
    nativeSessionId,
    action,
    resources,
    metadataPresent: record(permission?.['metadata']) !== undefined,
  };
}

function record(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : undefined;
}

function string(value: unknown, maximum = 256): string | undefined {
  return typeof value === 'string' && validText(value, maximum) ? value : undefined;
}

function validText(value: string, maximum: number): boolean {
  return value.length >= 1 && value.length <= maximum && !value.includes('\0');
}
