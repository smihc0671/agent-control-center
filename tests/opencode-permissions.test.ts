import { describe, expect, it } from 'vitest';

import { translateOpenCodePermission } from '@agent-control-center/adapter-opencode';

describe('OpenCode pending permission translation', () => {
  it('preserves structured native identity, action, resources, and metadata presence', () => {
    const translated = translateOpenCodePermission(
      {
        id: 'permission_1',
        sessionID: 'native_session_1',
        permission: 'read',
        patterns: ['src/file.ts', 'src/other.ts'],
        metadata: { modelReason: 'untrusted prose' },
      },
      'native_session_1',
    );
    expect(translated).toEqual({
      nativeId: 'permission_1',
      nativeSessionId: 'native_session_1',
      action: 'read',
      resources: ['src/file.ts', 'src/other.ts'],
      metadataPresent: true,
    });
    expect(JSON.stringify(translated)).not.toContain('untrusted prose');
  });

  it.each([
    {},
    { id: 'permission_1', sessionID: 'other', permission: 'read', patterns: ['file'] },
    { id: 'permission_1', sessionID: 'native_session_1', permission: 'read', patterns: [] },
    { id: 'permission_1', sessionID: 'native_session_1', permission: 'read', patterns: [1] },
    {
      id: 'permission_1',
      sessionID: 'native_session_1',
      permission: 'read',
      patterns: ['x'.repeat(513)],
    },
  ])('rejects malformed or mismatched request %#', (value) => {
    expect(() => translateOpenCodePermission(value, 'native_session_1')).toThrow(/Malformed/u);
  });
});
