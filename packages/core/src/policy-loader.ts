import {
  parseContract,
  PolicyDocumentSchema,
  type PolicyDocument,
  type PolicyMatcher,
} from '@agent-control-center/contracts';

export interface NativePermissionRule {
  readonly permission: string;
  readonly pattern: string;
  readonly action: 'allow' | 'ask' | 'deny';
}

const gitMutationActions = new Set([
  'git.commit',
  'git.checkout',
  'git.clean',
  'git.push',
  'git.reset',
  'git.rollback',
]);
const nativeActionMap: Readonly<Record<string, string>> = { 'filesystem.read': 'read' };

export function loadPolicy(value: unknown): PolicyDocument {
  const policy = parseContract(PolicyDocumentSchema, value);
  const ids = new Set<string>();
  for (const rule of policy.rules) {
    if (ids.has(rule.id)) throw new Error('Policy rule identifiers must be unique.');
    ids.add(rule.id);
    if (rule.effect === 'allow' && rule.risk !== 'low') {
      throw new Error('Only low-risk policy rules may allow an action.');
    }
    if (rule.effect === 'allow' && matcherCouldMatchGitMutation(rule.action)) {
      throw new Error('Git mutations cannot be allowed by the MVP policy.');
    }
  }
  return policy;
}

export function compileNativePermissionRules(
  policy: PolicyDocument,
): readonly NativePermissionRule[] {
  const compiled: NativePermissionRule[] = [
    { permission: '*', pattern: '*', action: 'deny' },
    { permission: 'external_directory', pattern: '*', action: 'deny' },
    { permission: 'bash', pattern: '*', action: 'deny' },
  ];
  for (const rule of policy.rules) {
    if (rule.effect !== 'allow' || rule.risk !== 'low' || rule.action.kind !== 'exact') continue;
    const permission = nativeActionMap[rule.action.value];
    const pattern = nativePattern(rule.resource);
    if (permission !== undefined && pattern !== undefined) {
      compiled.push({ permission, pattern, action: 'allow' });
    }
  }
  return compiled;
}

function nativePattern(matcher: PolicyMatcher): string | undefined {
  if (matcher.kind === 'exact') return matcher.value;
  if (matcher.kind === 'prefix') return `${matcher.value}*`;
  return undefined;
}

function matcherCouldMatchGitMutation(matcher: PolicyMatcher): boolean {
  if (matcher.kind === 'all') return true;
  if (matcher.kind === 'exact') return gitMutationActions.has(matcher.value);
  for (const action of gitMutationActions) {
    if (action.startsWith(matcher.value)) return true;
  }
  return false;
}
