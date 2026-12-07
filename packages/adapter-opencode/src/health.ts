export interface OpenCodeEndpoint {
  readonly port: number;
  readonly username: string;
  readonly password: string;
}

export async function waitForOpenCodeHealth(
  endpoint: OpenCodeEndpoint,
  timeoutMilliseconds: number,
  signal: AbortSignal,
  request: typeof fetch = fetch,
): Promise<void> {
  validateEndpoint(endpoint, timeoutMilliseconds);
  const deadline = Date.now() + timeoutMilliseconds;
  const authorization = `Basic ${Buffer.from(`${endpoint.username}:${endpoint.password}`).toString('base64')}`;
  while (!signal.aborted && Date.now() < deadline) {
    const controller = new AbortController();
    const remaining = Math.max(1, Math.min(1_000, deadline - Date.now()));
    const timer = setTimeout(() => {
      controller.abort();
    }, remaining);
    const onAbort = (): void => {
      controller.abort();
    };
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      const response = await request(`http://127.0.0.1:${String(endpoint.port)}/global/health`, {
        headers: { authorization },
        redirect: 'error',
        signal: controller.signal,
      });
      if (response.ok) return;
      if (response.status !== 401 && response.status !== 503) {
        throw new Error('OpenCode health endpoint returned an incompatible response.');
      }
    } catch (error) {
      if (error instanceof Error && error.message.includes('incompatible')) throw error;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
    }
    await new Promise((resolve) => setTimeout(resolve, Math.min(100, remaining)));
  }
  if (signal.aborted) throw new Error('OpenCode health wait was cancelled.');
  throw new Error('Timed out waiting for authenticated OpenCode health.');
}

function validateEndpoint(endpoint: OpenCodeEndpoint, timeoutMilliseconds: number): void {
  if (!Number.isSafeInteger(endpoint.port) || endpoint.port < 1 || endpoint.port > 65_535) {
    throw new Error('OpenCode loopback port is invalid.');
  }
  for (const value of [endpoint.username, endpoint.password]) {
    if (value.length < 16 || value.length > 256 || value.includes('\0')) {
      throw new Error('OpenCode credential is invalid.');
    }
  }
  if (
    !Number.isSafeInteger(timeoutMilliseconds) ||
    timeoutMilliseconds < 1 ||
    timeoutMilliseconds > 60_000
  ) {
    throw new Error('OpenCode health timeout is invalid.');
  }
}
