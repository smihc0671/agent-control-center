import { ConfigurationError } from './config.js';

export class StartupDiagnosticError extends Error {
  override readonly name = 'StartupDiagnosticError';
}

export function formatStartupFailure(error: unknown): string {
  const detail = safeStartupDetail(error);
  return `Agent Control Center startup failed: ${detail}\n`;
}

function safeStartupDetail(error: unknown): string {
  if (error instanceof ConfigurationError || error instanceof StartupDiagnosticError) {
    return error.message;
  }

  const code = systemErrorCode(error);
  if (code === 'EADDRINUSE') return 'The configured loopback port is already in use.';
  if (code === 'EACCES' || code === 'EPERM') {
    return 'Access was denied while initializing a configured local resource.';
  }
  if (code === 'ENOENT') return 'A required configured file or directory was not found.';

  return 'An unexpected initialization error occurred. Check the configured paths, local data permissions, and runtime availability.';
}

function systemErrorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined;
  const code = error.code;
  return typeof code === 'string' ? code : undefined;
}
