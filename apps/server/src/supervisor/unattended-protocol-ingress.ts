import { createHash, timingSafeEqual } from 'node:crypto';

export interface UnattendedProtocolIngressRequest {
  readonly authorization?: string;
  readonly workerSessionId: string;
  readonly nativeSessionId: string;
  readonly sequence: number;
  readonly message: unknown;
}

export class UnattendedProtocolIngress {
  readonly #credentialDigest: Buffer;
  readonly #ingest: (input: {
    readonly workerSessionId: string;
    readonly nativeSessionId: string;
    readonly sequence: number;
    readonly message: unknown;
  }) => void;

  constructor(
    credential: string,
    ingest: (input: {
      readonly workerSessionId: string;
      readonly nativeSessionId: string;
      readonly sequence: number;
      readonly message: unknown;
    }) => void,
  ) {
    if (credential.length < 32 || credential.length > 256 || /[\0\r\n]/u.test(credential)) {
      throw new Error('Unattended protocol ingress credential is invalid.');
    }
    this.#credentialDigest = digest(credential);
    this.#ingest = ingest;
  }

  receive(request: UnattendedProtocolIngressRequest): void {
    const credential = bearerCredential(request.authorization);
    const candidate = digest(credential ?? '');
    if (credential === undefined || !timingSafeEqual(candidate, this.#credentialDigest)) {
      throw new UnattendedProtocolIngressError('unauthorized');
    }
    if (
      !validIdentity(request.workerSessionId, 16, 128) ||
      !validIdentity(request.nativeSessionId, 1, 256) ||
      !Number.isSafeInteger(request.sequence) ||
      request.sequence < 1
    ) {
      throw new UnattendedProtocolIngressError('invalid_request');
    }
    const bytes = Buffer.byteLength(JSON.stringify(request.message), 'utf8');
    if (bytes < 2 || bytes > 262_144) {
      throw new UnattendedProtocolIngressError('invalid_request');
    }
    this.#ingest({
      workerSessionId: request.workerSessionId,
      nativeSessionId: request.nativeSessionId,
      sequence: request.sequence,
      message: request.message,
    });
  }
}

export class UnattendedProtocolIngressError extends Error {
  readonly code: 'unauthorized' | 'invalid_request';

  constructor(code: 'unauthorized' | 'invalid_request') {
    super(
      code === 'unauthorized'
        ? 'Unattended protocol authentication failed.'
        : 'Unattended protocol request is invalid.',
    );
    this.name = 'UnattendedProtocolIngressError';
    this.code = code;
  }
}

function bearerCredential(value: string | undefined): string | undefined {
  if (value === undefined || value.length > 300 || /[\0\r\n]/u.test(value)) return undefined;
  const match = /^Bearer ([A-Za-z0-9._~-]{32,256})$/u.exec(value);
  return match?.[1];
}

function digest(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

function validIdentity(value: string, minimum: number, maximum: number): boolean {
  return value.length >= minimum && value.length <= maximum && /^[A-Za-z0-9._:-]+$/u.test(value);
}
