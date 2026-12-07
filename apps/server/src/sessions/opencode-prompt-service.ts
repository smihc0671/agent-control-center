import {
  OpenCodePromptError,
  reconcileOpenCodeSession,
  sendOpenCodePrompt,
  type OpenCodeEndpoint,
  type OpenCodePromptReceipt,
  type OpenCodeReconciliationSnapshot,
} from '@agent-control-center/adapter-opencode';

import { OperationJournal, type JournalEntry } from '../operations/operation-journal.js';
import type { DatabaseConnection } from '../persistence/database.js';
import type { ProjectService } from '../projects/project-service.js';

type NativePromptSender = typeof sendOpenCodePrompt;
type NativeReconciler = typeof reconcileOpenCodeSession;

export class OpenCodePromptService {
  readonly #journal: OperationJournal;
  readonly #projects: Pick<ProjectService, 'revalidateForOperation'>;
  readonly #providerId: string;
  readonly #modelId: string;
  readonly #sendNativePrompt: NativePromptSender;
  readonly #reconcileNativeSession: NativeReconciler;
  readonly #now: () => Date;

  constructor(
    database: DatabaseConnection,
    projects: Pick<ProjectService, 'revalidateForOperation'>,
    options: {
      readonly providerId: string;
      readonly modelId: string;
      readonly sendNativePrompt?: NativePromptSender;
      readonly reconcileNativeSession?: NativeReconciler;
      readonly now?: () => Date;
    },
  ) {
    if (
      options.providerId !== 'omniroute' ||
      options.modelId.length < 1 ||
      options.modelId.length > 200 ||
      !/^[a-zA-Z0-9._:/-]+$/u.test(options.modelId)
    ) {
      throw new Error('An explicit approved OmniRoute cloud model is required.');
    }
    this.#journal = new OperationJournal(database);
    this.#projects = projects;
    this.#providerId = options.providerId;
    this.#modelId = options.modelId;
    this.#sendNativePrompt = options.sendNativePrompt ?? sendOpenCodePrompt;
    this.#reconcileNativeSession = options.reconcileNativeSession ?? reconcileOpenCodeSession;
    this.#now = options.now ?? (() => new Date());
  }

  async send(input: {
    readonly sessionId: string;
    readonly projectId: string;
    readonly nativeSessionId: string;
    readonly idempotencyKey: string;
    readonly endpoint: OpenCodeEndpoint;
    readonly text: string;
    readonly model?: { readonly providerId: string; readonly modelId: string };
    readonly signal: AbortSignal;
    readonly beforeSend: () => void;
  }): Promise<OpenCodePromptReceipt> {
    const project = await this.#projects.revalidateForOperation(input.projectId, true);
    if (!project.enabledAdapters.includes('opencode')) {
      throw new Error('OpenCode is not enabled for the registered project.');
    }
    const model = input.model ?? { providerId: this.#providerId, modelId: this.#modelId };
    validateApprovedModel(model.providerId, model.modelId);

    const reconciliationInput = {
      endpoint: input.endpoint,
      directory: project.canonicalRoot,
      nativeSessionId: input.nativeSessionId,
      model,
      signal: input.signal,
    } as const;
    const baseline = await this.#reconcileNativeSession(reconciliationInput);
    input.beforeSend();

    let entry = this.#journal.prepare({
      idempotencyKey: input.idempotencyKey,
      operationType: 'prompt.submit',
      targetId: input.sessionId,
      occurredAt: this.#now().toISOString(),
    });
    if (
      entry.state !== 'prepared' ||
      entry.operationType !== 'prompt.submit' ||
      entry.targetId !== input.sessionId
    ) {
      throw new Error('Prompt submission operation cannot be replayed.');
    }
    entry = this.#transition(entry, 'sent');
    const attemptedAt = this.#now().toISOString();

    try {
      const receipt = await this.#sendNativePrompt({
        endpoint: input.endpoint,
        directory: project.canonicalRoot,
        nativeSessionId: input.nativeSessionId,
        text: input.text,
        model,
        signal: input.signal,
      });
      this.#transition(entry, 'confirmed', input.nativeSessionId);
      return receipt;
    } catch (error) {
      const outcome =
        error instanceof OpenCodePromptError && error.outcome === 'failed' ? 'failed' : 'unknown';
      const failed = this.#transition(entry, outcome);
      if (outcome === 'unknown') {
        const reconciled = await this.#reconcileUnknown(
          failed,
          baseline,
          reconciliationInput,
          attemptedAt,
          input.text,
        );
        if (reconciled !== undefined) return reconciled;
      }
      throw error;
    }
  }

  async #reconcileUnknown(
    entry: JournalEntry,
    baseline: OpenCodeReconciliationSnapshot,
    input: Parameters<NativeReconciler>[0],
    attemptedAt: string,
    expectedText: string,
  ): Promise<OpenCodePromptReceipt | undefined> {
    try {
      const current = await this.#reconcileNativeSession(input);
      const previousIds = new Set(baseline.messages.map((message) => message.id));
      const delivered = current.messages.filter(
        (message) =>
          message.role === 'user' &&
          !previousIds.has(message.id) &&
          message.text === expectedText &&
          (message.sourceAt === undefined || message.sourceAt >= attemptedAt),
      );
      if (delivered.length !== 1) return undefined;
      this.#journal.transition(
        entry.id,
        entry.version,
        'reconciled',
        this.#now().toISOString(),
        delivered[0]?.id,
      );
      return { sentAt: attemptedAt, acceptedAt: this.#now().toISOString() };
    } catch {
      return undefined;
    }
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
    throw new Error('An explicit approved OmniRoute model is required.');
  }
}
