import {
  createOpenCodeSession,
  detectOpenCode,
  OpenCodeSessionCreateError,
  supportedOpenCodeVersion,
  verifyOpenCodeVersionEvidence,
  type OpenCodeCompatibilityReport,
  type OpenCodeEndpoint,
  type OpenCodeNativeSession,
  type OpenCodePermissionRule,
} from '@agent-control-center/adapter-opencode';

import { OperationJournal, type JournalEntry } from '../operations/operation-journal.js';
import type { DatabaseConnection } from '../persistence/database.js';
import type { ProjectService } from '../projects/project-service.js';

type RuntimeDetector = typeof detectOpenCode;
type NativeSessionCreator = typeof createOpenCodeSession;

export class OpenCodeSessionService {
  readonly #journal: OperationJournal;
  readonly #projects: Pick<ProjectService, 'revalidateForOperation'>;
  readonly #executablePath: string;
  readonly #providerId: string;
  readonly #modelId: string;
  readonly #detectRuntime: RuntimeDetector;
  readonly #createNativeSession: NativeSessionCreator;
  readonly #now: () => Date;
  readonly #permissionRules: readonly OpenCodePermissionRule[] | undefined;
  readonly #supportedVersion: string;
  #validatedCompatibility: OpenCodeCompatibilityReport | undefined;

  constructor(
    database: DatabaseConnection,
    projects: Pick<ProjectService, 'revalidateForOperation'>,
    options: {
      readonly executablePath: string;
      readonly providerId: string;
      readonly modelId: string;
      readonly permissionRules?: readonly OpenCodePermissionRule[];
      readonly detectRuntime?: RuntimeDetector;
      readonly createNativeSession?: NativeSessionCreator;
      readonly now?: () => Date;
      readonly compatibilityEvidence?: OpenCodeCompatibilityReport;
      readonly supportedVersion?: string;
    },
  ) {
    validateApprovedModel(options.providerId, options.modelId);
    this.#journal = new OperationJournal(database);
    this.#projects = projects;
    this.#executablePath = options.executablePath;
    this.#providerId = options.providerId;
    this.#modelId = options.modelId;
    this.#permissionRules = options.permissionRules;
    this.#supportedVersion = options.supportedVersion ?? supportedOpenCodeVersion;
    this.#detectRuntime = options.detectRuntime ?? detectOpenCode;
    this.#createNativeSession = options.createNativeSession ?? createOpenCodeSession;
    this.#now = options.now ?? (() => new Date());
    if (options.compatibilityEvidence !== undefined) {
      this.#validatedCompatibility = verifyOpenCodeVersionEvidence(
        options.compatibilityEvidence,
        this.#executablePath,
        this.#supportedVersion,
      );
    }
  }

  async create(input: {
    readonly sessionId: string;
    readonly projectId: string;
    readonly idempotencyKey: string;
    readonly endpoint: OpenCodeEndpoint;
    readonly signal: AbortSignal;
    readonly model?: { readonly providerId: string; readonly modelId: string };
    readonly denyAllPermissions?: boolean;
    readonly beforeSend?: () => void;
  }): Promise<OpenCodeNativeSession> {
    if (this.#validatedCompatibility === undefined)
      await this.validate(input.projectId, input.signal);
    else this.requireValidatedRuntime();
    const project = await this.#projects.revalidateForOperation(input.projectId, true);
    if (!project.enabledAdapters.includes('opencode')) {
      throw new Error('OpenCode is not enabled for the registered project.');
    }
    const model = input.model ?? { providerId: this.#providerId, modelId: this.#modelId };
    validateApprovedModel(model.providerId, model.modelId);

    let entry = this.#journal.prepare({
      idempotencyKey: input.idempotencyKey,
      operationType: 'native_session.create',
      targetId: input.sessionId,
      occurredAt: this.#now().toISOString(),
    });
    if (
      entry.state !== 'prepared' ||
      entry.operationType !== 'native_session.create' ||
      entry.targetId !== input.sessionId
    ) {
      throw new Error('Native session creation operation cannot be replayed.');
    }
    try {
      input.beforeSend?.();
    } catch (error) {
      this.#transition(entry, 'failed');
      throw error;
    }
    entry = this.#transition(entry, 'sent');

    try {
      const session = await this.#createNativeSession({
        endpoint: input.endpoint,
        directory: project.canonicalRoot,
        title: `Control Center ${input.sessionId}`,
        model,
        ...(input.denyAllPermissions === true
          ? { permissionRules: [{ permission: '*', pattern: '*', action: 'deny' }] }
          : this.#permissionRules === undefined
            ? {}
            : { permissionRules: this.#permissionRules }),
        signal: input.signal,
      });
      this.#transition(entry, 'confirmed', session.id);
      return session;
    } catch (error) {
      this.#transition(
        entry,
        error instanceof OpenCodeSessionCreateError && error.outcome === 'failed'
          ? 'failed'
          : 'unknown',
      );
      throw error;
    }
  }

  async validate(projectId: string, signal: AbortSignal): Promise<void> {
    const compatibility = await this.#detectRuntime(this.#executablePath, signal);
    requirePinnedRuntime(compatibility, this.#executablePath, this.#supportedVersion);
    this.#validatedCompatibility = compatibility;
    const project = await this.#projects.revalidateForOperation(projectId, true);
    if (!project.enabledAdapters.includes('opencode')) {
      throw new Error('OpenCode is not enabled for the registered project.');
    }
  }

  private requireValidatedRuntime(): void {
    if (this.#validatedCompatibility === undefined) {
      throw new Error('Pinned OpenCode runtime must be validated before worker creation.');
    }
    requirePinnedRuntime(
      this.#validatedCompatibility,
      this.#executablePath,
      this.#supportedVersion,
    );
  }

  #transition(
    entry: JournalEntry,
    state: 'sent' | 'confirmed' | 'failed' | 'unknown',
    safeReference?: string,
  ): JournalEntry {
    return this.#journal.transition(
      entry.id,
      entry.version,
      state,
      this.#now().toISOString(),
      safeReference,
    );
  }
}

function validateApprovedModel(providerId: string, modelId: string): void {
  if (
    providerId !== 'omniroute' ||
    modelId.length < 1 ||
    modelId.length > 200 ||
    !/^[a-zA-Z0-9._:/-]+$/u.test(modelId)
  ) {
    throw new Error('An explicit approved OmniRoute cloud model is required.');
  }
}

function requirePinnedRuntime(
  report: OpenCodeCompatibilityReport,
  executablePath: string,
  supportedVersion: string,
): void {
  if (
    !report.available ||
    !report.compatible ||
    report.version !== supportedVersion ||
    report.executablePath.toLocaleLowerCase('en-US') !== executablePath.toLocaleLowerCase('en-US')
  ) {
    throw new Error('Pinned OpenCode runtime identity could not be verified.');
  }
}
