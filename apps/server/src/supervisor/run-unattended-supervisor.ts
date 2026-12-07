import { randomBytes, randomUUID } from 'node:crypto';
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import { createServer } from 'node:net';
import path from 'node:path';

import {
  detectOpenCode,
  reconcileOpenCodeSession,
  verifyOpenCodeVersionEvidence,
} from '@agent-control-center/adapter-opencode';
import {
  ControllerProcessProtection,
  censusWorkerProcesses,
  initializeDataDirectories,
} from '@agent-control-center/platform-windows';

import { loadConfig } from '../config.js';
import { openDatabase } from '../persistence/database.js';
import { applyMigrations } from '../persistence/migrations.js';
import { ProjectService } from '../projects/project-service.js';
import { FileEmergencyPersistenceMarker } from '../safety/emergency-persistence-marker.js';
import { SafetyRepository } from '../safety/safety-repository.js';
import { ProviderCapabilityRepository } from '../execution/provider-capability-repository.js';
import { OpenCodePromptService } from '../sessions/opencode-prompt-service.js';
import { OpenCodeRuntimeService } from '../sessions/opencode-runtime-service.js';
import { OpenCodeSessionService } from '../sessions/opencode-session-service.js';
import { OpenCodeStopService } from '../sessions/opencode-stop-service.js';
import { ProcessSupervisor } from '../sessions/process-supervisor.js';
import { OpenCodeUnattendedWorker } from './opencode-unattended-worker.js';
import { UnattendedSupervisor } from './unattended-supervisor.js';
import { UnattendedSupervisorHost } from './unattended-supervisor-host.js';
import { DurableUnattendedQuotaPort } from './unattended-provider-quota.js';
import {
  UnattendedProtocolIngress,
  UnattendedProtocolIngressError,
} from './unattended-protocol-ingress.js';
import { UnattendedTaskRepository } from './unattended-task-repository.js';
import { UnattendedWorkerRepository } from './unattended-worker-repository.js';
import {
  isolatedWorkerEnvironment,
  resolveWindowsWorkerIsolation,
} from './windows-worker-isolation.js';

export async function runUnattendedSupervisor(
  environment: NodeJS.ProcessEnv = process.env,
  lifecycle: UnattendedSupervisorLifecycle = {},
): Promise<void> {
  const protocolCredential = environment['ACC_UNATTENDED_PROTOCOL_TOKEN'];
  const liveTestEnabled = environment['ACC_UNATTENDED_LIVE_TEST'] === 'true';
  if (environment['ACC_UNATTENDED_LIVE_TEST'] !== undefined && !liveTestEnabled) {
    throw new Error('ACC_UNATTENDED_LIVE_TEST must be omitted or true.');
  }
  const automaticWorkerStart = environment['ACC_UNATTENDED_AUTOMATIC_START'];
  if (automaticWorkerStart !== undefined && automaticWorkerStart !== 'true') {
    throw new Error('ACC_UNATTENDED_AUTOMATIC_START must be omitted or true.');
  }
  if (automaticWorkerStart === 'true') {
    throw new Error(
      'Unattended worker activation is blocked until controller thread-object isolation is implemented.',
    );
  }
  if (liveTestEnabled && protocolCredential === undefined) {
    throw new Error('A structured protocol credential is required for the unattended live test.');
  }
  const config = loadConfig(environment);
  const executablePath = requiredLocalPath(environment, 'ACC_OPENCODE_EXECUTABLE');
  const modelId = requiredModel(environment['ACC_OPENCODE_MODEL']);
  const isolation = resolveWindowsWorkerIsolation(environment, {
    required: liveTestEnabled,
    executablePath,
    dataRoot: path.win32.normalize(config.data.root),
  });
  const compatibilityEvidence =
    isolation === undefined
      ? undefined
      : verifyOpenCodeVersionEvidence(
          await detectOpenCode(executablePath, lifecycle.signal ?? new AbortController().signal),
          executablePath,
        );
  const controllerProtection =
    isolation === undefined
      ? undefined
      : ControllerProcessProtection.installCurrentProcess(isolation.alternateIdentity);
  if (isolation !== undefined) {
    const census = await censusWorkerProcesses(isolation.alternateIdentity.accountSid);
    if (census.status !== 'stable_observation' || census.workerProcessCount !== 0) {
      throw new Error('Complete worker process quiescence could not be established.');
    }
  }
  const directories = await initializeDataDirectories(config.data.root);
  const database = openDatabase(path.win32.join(directories.database, 'control-center.sqlite'));
  const processSupervisor = new ProcessSupervisor(
    new Map([
      [
        'opencode',
        {
          executablePath,
          arguments: [],
          workingDirectory: isolation?.scratchRoot ?? directories.root,
          environment: isolatedWorkerEnvironment(environment, executablePath, isolation),
          ...(isolation === undefined || controllerProtection === undefined
            ? {}
            : {
                alternateIdentity: isolation.alternateIdentity,
                controllerProtection,
              }),
        },
      ],
    ]),
  );
  const runtimeId = lifecycle.runtimeId?.() ?? randomUUID();
  const shutdownController = new AbortController();
  let host: UnattendedSupervisorHost | undefined;
  let protocolIngress: Awaited<ReturnType<typeof startProtocolIngress>> | undefined;
  let shutdown: Promise<void> | undefined;
  const onSignal = (): void => {
    shutdownController.abort(new Error('Supervisor host shutdown requested.'));
    shutdown ??= host?.shutdown() ?? Promise.resolve();
  };

  try {
    applyMigrations(database);
    const safety = new SafetyRepository(database);
    const marker = new FileEmergencyPersistenceMarker(
      path.win32.join(directories.root, 'emergency-latch-failed'),
    );
    safety.initializeExecutionGate(marker, processSupervisor, runtimeId, new Date().toISOString());
    const projects = new ProjectService(database);
    const endpoint = async () => ({
      port: await reserveLoopbackPort(),
      username: `acc-${randomBytes(18).toString('hex')}`,
      password: randomBytes(32).toString('base64url'),
    });
    let nextEndpoint: Awaited<ReturnType<typeof endpoint>> | undefined;
    const takeEndpoint = () => {
      if (nextEndpoint === undefined) {
        throw new Error('OpenCode endpoint was not prepared.');
      }
      const value = nextEndpoint;
      nextEndpoint = undefined;
      return value;
    };
    const runtime = new OpenCodeRuntimeService(database, processSupervisor, {
      definitionId: 'opencode',
      healthTimeoutMilliseconds: 15_000,
    });
    const nativeSessions = new OpenCodeSessionService(database, projects, {
      executablePath,
      providerId: 'omniroute',
      modelId,
      permissionRules: [{ permission: '*', pattern: '*', action: 'deny' }],
      ...(compatibilityEvidence === undefined ? {} : { compatibilityEvidence }),
    });
    const worker = new OpenCodeUnattendedWorker(
      new UnattendedWorkerRepository(database),
      {
        projects,
        runtime,
        nativeSessions,
        prompts: new OpenCodePromptService(database, projects, {
          providerId: 'omniroute',
          modelId,
        }),
        stops: new OpenCodeStopService(database, projects, processSupervisor),
        supervisor: processSupervisor,
        endpoint: takeEndpoint,
      },
      { reconcile: reconcileOpenCodeSession, denyAllPermissions: true },
    );
    if (protocolCredential !== undefined) {
      protocolIngress = await startProtocolIngress(
        new UnattendedProtocolIngress(protocolCredential, (input) => {
          worker.ingestProtocolMessage(input);
        }),
      );
      lifecycle.protocolIngressStarted?.(protocolIngress.port);
    }
    const supervisor = new UnattendedSupervisor(
      new UnattendedTaskRepository(database),
      {
        safety,
        worker: {
          start: async (input) => {
            nextEndpoint = await endpoint();
            return worker.start(input);
          },
          observe: (sessionId, signal) => worker.observe(sessionId, signal),
          requestCheckpoint: (sessionId, task, signal) =>
            worker.requestCheckpoint(sessionId, task, signal),
          reconcileStart: (task, attempt, signal) => worker.reconcileStart(task, attempt, signal),
          reconcileStop: (sessionId, signal) => worker.reconcileStop(sessionId, signal),
          stop: (sessionId, reason, signal) => worker.stop(sessionId, reason, signal),
        },
        quota: new DurableUnattendedQuotaPort(new ProviderCapabilityRepository(database), {
          sourceId: 'omniroute-cloud',
        }),
      },
      {
        automaticWorkerStartEnabled: false,
        executionAllowed: () => !processSupervisor.executionLocked() && !safety.getLatch().locked,
      },
    );
    host = new UnattendedSupervisorHost(supervisor, {
      emergencyLocked: () => safety.getLatch().locked,
    });
    const processSignals = lifecycle.processSignals ?? true;
    if (processSignals) {
      process.once('SIGINT', onSignal);
      process.once('SIGTERM', onSignal);
    }
    lifecycle.signal?.addEventListener('abort', onSignal, { once: true });
    if (lifecycle.signal?.aborted === true) onSignal();
    lifecycle.started?.();
    await Promise.race([
      host.start(),
      new Promise<void>((resolve) => {
        shutdownController.signal.addEventListener(
          'abort',
          () => {
            resolve();
          },
          { once: true },
        );
      }),
    ]);
    await (shutdown ?? host.shutdown());
    if (!safety.markExecutionRuntimeClean(runtimeId, processSupervisor, new Date().toISOString())) {
      throw new Error('Unattended supervisor process ownership was not cleanly released.');
    }
  } finally {
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
    lifecycle.signal?.removeEventListener('abort', onSignal);
    await protocolIngress?.close();
    database.close();
  }
}

export interface UnattendedSupervisorLifecycle {
  readonly processSignals?: boolean;
  readonly runtimeId?: () => string;
  readonly signal?: AbortSignal;
  readonly started?: () => void;
  readonly protocolIngressStarted?: (port: number) => void;
}

function requiredLocalPath(environment: NodeJS.ProcessEnv, name: string): string {
  const value = environment[name];
  if (
    value === undefined ||
    value.includes('\0') ||
    !/^[A-Za-z]:[\\/]/u.test(value) ||
    /^(?:\\\\|\\\\\?\\|\\\\\.\\)/u.test(value)
  ) {
    throw new Error(`${name} must be an explicit absolute local-drive path.`);
  }
  return path.win32.normalize(value);
}

function requiredModel(value: string | undefined): string {
  if (value === undefined || !/^[A-Za-z0-9._:/-]{1,200}$/u.test(value)) {
    throw new Error('ACC_OPENCODE_MODEL must be an explicit approved OmniRoute model.');
  }
  return value;
}

async function reserveLoopbackPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (address === null || typeof address === 'string') {
    server.close();
    throw new Error('Could not reserve an OpenCode loopback port.');
  }
  await new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error === undefined) resolve();
      else reject(error);
    });
  });
  return address.port;
}

async function startProtocolIngress(ingress: UnattendedProtocolIngress): Promise<{
  readonly port: number;
  close(): Promise<void>;
}> {
  const server = createHttpServer((request, response) => {
    void handleProtocolIngress(request, response, ingress);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (address === null || typeof address === 'string') {
    server.close();
    throw new Error('Could not bind the unattended protocol ingress.');
  }
  return {
    port: address.port,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error === undefined) resolve();
          else reject(error);
        });
      }),
  };
}

async function handleProtocolIngress(
  request: IncomingMessage,
  response: ServerResponse,
  ingress: UnattendedProtocolIngress,
): Promise<void> {
  if (request.method !== 'POST' || request.url !== '/v1/worker-protocol') {
    respond(response, 404);
    return;
  }
  try {
    const body = await readProtocolBody(request);
    const record = asRecord(body);
    if (record === undefined) throw new UnattendedProtocolIngressError('invalid_request');
    ingress.receive({
      ...(typeof request.headers.authorization === 'string'
        ? { authorization: request.headers.authorization }
        : {}),
      workerSessionId: asString(record['workerSessionId']),
      nativeSessionId: asString(record['nativeSessionId']),
      sequence: asNumber(record['sequence']),
      message: record['message'],
    });
    respond(response, 204);
  } catch (error) {
    respond(
      response,
      error instanceof UnattendedProtocolIngressError && error.code === 'unauthorized' ? 401 : 400,
    );
  }
}

async function readProtocolBody(request: IncomingMessage): Promise<unknown> {
  if (!request.headers['content-type']?.toLowerCase().startsWith('application/json')) {
    throw new UnattendedProtocolIngressError('invalid_request');
  }
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request) {
    const value = Buffer.from(chunk as Uint8Array);
    bytes += value.byteLength;
    if (bytes > 270_000) throw new UnattendedProtocolIngressError('invalid_request');
    chunks.push(value);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
  } catch {
    throw new UnattendedProtocolIngressError('invalid_request');
  }
}

function asRecord(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : undefined;
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function asNumber(value: unknown): number {
  return typeof value === 'number' ? value : Number.NaN;
}

function respond(response: ServerResponse, status: number): void {
  response.writeHead(status, { 'cache-control': 'no-store', connection: 'close' }).end();
}
