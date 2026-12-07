// Synthetic presentation fixtures only. Nothing is read from host/runtime state.
export function fixtures(locked = false) {
  const now = new Date().toISOString();
  const project = {
    id: 'demo_project',
    displayName: 'Demo Workspace',
    path: 'F:\\Projects\\DemoWorkspace',
    enabledAdapters: ['opencode'],
    version: 1,
  };
  const session = {
    id: 'demo_session',
    projectId: project.id,
    adapterType: 'opencode',
    modelId: 'acc-balanced',
    configuredNativeModel: 'demo/synthetic-model',
    startedBy: 'demo_owner',
    state: 'waiting_for_approval',
    controlStatus: 'normal',
    retryCount: 0,
    createdAt: now,
    updatedAt: now,
    version: 3,
  };
  const users = [
    {
      id: 'demo_owner',
      username: 'demo-owner',
      role: 'OWNER',
      enabled: true,
      createdAt: now,
      allowedProjectIds: [project.id],
    },
    {
      id: 'demo_reviewer',
      username: 'demo-reviewer',
      role: 'COLLABORATOR',
      enabled: true,
      createdAt: now,
      allowedProjectIds: [project.id],
    },
  ];
  const reads = {
    '/api/auth/session': {
      authenticated: true,
      csrfToken: 'synthetic-demo-not-a-credential',
      recentPassword: !locked,
      user: users[0],
    },
    '/api/projects': { projects: [project] },
    '/api/sessions': { sessions: [session] },
    '/api/users': { users },
    '/api/execution-gate': {
      status: locked ? 'locked' : 'unlocked',
      generation: 4,
      emergencyStopAvailable: true,
      ...(locked ? { reason: 'demo_emergency_stop' } : {}),
    },
    '/api/host/storage': {
      status: 'ready',
      reason: 'ready',
      dataBytes: 8388608,
      backupBytes: 4194304,
      freeBytes: 120 * 1024 ** 3,
    },
    '/api/host/metrics': {
      sampledAt: now,
      stale: false,
      host: { cpuPercent: 18.5, ramPercent: 42, diskFreeBytes: 120 * 1024 ** 3 },
      ownedProcesses: { cpuPercent: 3.2, memoryBytes: 384 * 1024 ** 2, processCount: 2 },
      pressure: { allowed: true, level: 'normal', reasons: [] },
    },
    '/api/integrations/omniroute/summary': {
      availability: 'available',
      healthy: true,
      scope: 'host_day_aggregate',
      sampledAt: now,
      configuredRoute: { provider: 'omniroute', model: 'demo/synthetic-model' },
      observedProvider: 'synthetic-provider',
      observedModel: 'synthetic-model',
      requestCount: 12,
      inputTokens: 2400,
      outputTokens: 800,
      latencyMs: 420,
      status: 'success',
      errorCount: 0,
      activeRuntime: {
        scope: 'most_recent_host_request',
        status: 'available',
        provider: 'synthetic-provider',
        providerLabel: 'Synthetic provider',
        model: 'synthetic-model',
        modelLabel: 'Synthetic model',
        kind: 'cloud',
        updatedAt: now,
      },
    },
    '/api/projects/demo_project/git': {
      state: 'available',
      branch: 'demo/stream-recovery',
      changedCount: 2,
      latestCommit: {
        hash: 'a'.repeat(40),
        subject: 'Synthetic example: improve reconnect handling',
        committedAt: now,
      },
    },
    '/api/sessions/demo_session/manual-view': {
      session,
      messages: [
        {
          id: 'demo_prompt',
          role: 'user',
          text: 'Review reconnect handling and summarize the safe failure paths.',
          sourceAt: now,
        },
        {
          id: 'demo_answer',
          role: 'assistant',
          text: 'Synthetic walkthrough: the durable event cursor preserves ordering after reconnect. Native approval is still required before reading the selected resource. No agent or provider is running.',
          sourceAt: now,
        },
      ],
      latestPrompt: { id: 'demo_prompt', state: 'running', createdAt: now, acceptedAt: now },
    },
    '/api/sessions/demo_session/approvals': {
      approvals: [
        {
          id: 'demo_approval',
          sessionId: session.id,
          action: 'read',
          resources: ['src/event-stream.ts'],
          risk: 'elevated',
          policyEffect: 'ask',
          state: 'pending',
          nativeDelivery: 'pending',
          createdAt: now,
          expiresAt: new Date(Date.now() + 3600_000).toISOString(),
          version: 1,
        },
      ],
    },
  };
  const events = [
    [
      'tool.completed',
      { tool: 'read', status: 'completed', summary: 'Synthetic inspection of reconnect contracts' },
    ],
    [
      'test_build.status',
      {
        operation: 'test',
        status: 'passed',
        durationMs: 1250,
        confidence: 'structured',
        source: 'opencode_structured_tool',
      },
    ],
    [
      'approval.pending',
      { approvalId: 'demo_approval', action: 'read', resources: ['src/event-stream.ts'] },
    ],
  ].map(([type, payload], index) => ({
    globalSequence: index + 1,
    sessionId: session.id,
    type,
    payload,
    level: 'info',
    ingestedAt: now,
  }));
  return { reads, events };
}
