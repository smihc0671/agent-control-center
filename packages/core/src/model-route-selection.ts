import type { TaskClassification } from './task-execution.js';

export const automaticModelRoutes = [
  'acc-local',
  'acc-simple',
  'acc-balanced',
  'acc-strong',
] as const;
export type AutomaticModelRoute = (typeof automaticModelRoutes)[number];

export const manualModelChoices = ['auto', 'simple', 'balanced', 'strong'] as const;
export type ManualModelChoice = (typeof manualModelChoices)[number];

export interface NativeModelIdentity {
  readonly providerId: string;
  readonly modelId: string;
}

const verifiedNativeModelRoutes: Readonly<
  Partial<Record<AutomaticModelRoute, NativeModelIdentity>>
> = {
  'acc-simple': { providerId: 'omniroute', modelId: 'cx/gpt-5.6-sol-low' },
  'acc-balanced': { providerId: 'omniroute', modelId: 'cx/gpt-5.6-sol-medium' },
  'acc-strong': { providerId: 'omniroute', modelId: 'cx/gpt-5.6-sol-high' },
};

// acc-local remains a known Combo but is intentionally absent until its ACC path passes the local gate.
export function resolveNativeModelRoute(route: unknown): NativeModelIdentity | undefined {
  if (!(automaticModelRoutes as readonly unknown[]).includes(route)) return undefined;
  return verifiedNativeModelRoutes[route as AutomaticModelRoute];
}

export function selectManualModelRoute(
  choice: ManualModelChoice,
  firstPrompt: string,
): AutomaticModelRoute {
  if (choice !== 'auto') return `acc-${choice}`;

  const prompt = firstPrompt.trim();
  if (prompt.length === 0 || prompt.length > 2_000 || strongPromptPattern.test(prompt)) {
    return 'acc-strong';
  }
  if (prompt.length <= 280 && simplePromptPattern.test(prompt)) return 'acc-simple';
  if (routineDevelopmentPattern.test(prompt)) return 'acc-balanced';
  return 'acc-strong';
}

const strongPromptPattern =
  /\b(auth(?:entication|orization)?|credential|secret|token|cookie|csrf|xss|injection|permission|approval|encrypt|security|policy|sandbox|acl|firewall|network|process ownership|delete|remove|drop|truncate|reset|clean|force[- ]?push|overwrite|revert|rollback|commit|push|deploy|release|publish|migration|schema|database|install|dependency|upgrade|downgrade|production|architecture|refactor|race|concurr|performance|optimi[sz]|memory leak|intermittent|flaky|investigate|diagnose)\b/iu;

const simplePromptPattern =
  /^(?:please\s+)?(?:(?:fix|correct)\s+(?:the\s+)?(?:typo|spelling|grammar|punctuation)\b|(?:update|change)\s+(?:the\s+)?(?:label|copy|text|comment|heading|title)\b|(?:explain|summarize|describe)\b|format\s+(?:the\s+)?(?:file|document|readme)\b)/iu;

const routineDevelopmentPattern =
  /\b(?:fix|implement|add|update|write|create|test)\b[\s\S]*\b(?:unit test|test|component|page|form|endpoint|api|function|method|class|module|type|interface|validation|bug|error|lint|style|css|ui|handler|service)\b|\b(?:unit test|test|component|page|form|endpoint|api|function|method|class|module|type|interface|validation|bug|error|lint|style|css|ui|handler|service)\b[\s\S]*\b(?:fix|implement|add|update|write|create|test)\b/iu;

export type TaskToolRequirement = 'none' | 'required';

export interface ModelRouteCapabilities {
  readonly localToolFreeSuitable: boolean;
  readonly simpleToolUseVerified: boolean;
}

export interface ModelRouteSelectionInput {
  readonly classification: Pick<TaskClassification, 'reasoning' | 'execution'>;
  readonly toolRequirement: TaskToolRequirement;
  readonly capabilities: ModelRouteCapabilities;
}

export function selectModelRouteBeforeLaunch(input: ModelRouteSelectionInput): AutomaticModelRoute {
  const { classification } = input;
  if (!validClassification(classification)) return 'acc-strong';

  if (classification.reasoning === 'high') return 'acc-strong';
  if (classification.reasoning === 'medium') return 'acc-balanced';
  if (input.toolRequirement === 'required') {
    return capabilityVerified(input.capabilities, 'simpleToolUseVerified')
      ? 'acc-simple'
      : 'acc-balanced';
  }

  return classification.execution === 'local_safe' &&
    capabilityVerified(input.capabilities, 'localToolFreeSuitable')
    ? 'acc-local'
    : 'acc-simple';
}

function capabilityVerified(value: unknown, capability: keyof ModelRouteCapabilities): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  return (value as Readonly<Record<string, unknown>>)[capability] === true;
}

function validClassification(value: unknown): value is ModelRouteSelectionInput['classification'] {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const record = value as Readonly<Record<string, unknown>>;
  return (
    (record['reasoning'] === 'high' ||
      record['reasoning'] === 'medium' ||
      record['reasoning'] === 'low') &&
    (record['execution'] === 'cloud_required' || record['execution'] === 'local_safe')
  );
}
