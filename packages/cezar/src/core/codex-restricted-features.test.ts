import { describe, expect, it } from 'vitest';
import { codexFeaturesToDisable, verifyRestrictedCodexFeatures } from './codex-restricted-preflight.ts';

const daemonUpdates = { name: 'daemon_updates', stage: 'stable', enabled: true };
const deferredClock = { name: 'defer_current_time_tool', stage: 'underDevelopment', enabled: false };
const futureTool = { name: 'future_native_tool', stage: 'stable', enabled: true };

describe('restricted Codex native features', () => {
  it('accepts the requirements-only daemon update gate when it stays enabled', () => {
    expect(codexFeaturesToDisable([daemonUpdates, deferredClock])).toEqual([]);
    expect(() => verifyRestrictedCodexFeatures([daemonUpdates, deferredClock])).not.toThrow();
  });

  it('disables enabled tool flags and refuses a thread when an unknown one stays enabled', () => {
    expect(codexFeaturesToDisable([daemonUpdates, { ...deferredClock, enabled: true }, futureTool]))
      .toEqual(['defer_current_time_tool', 'future_native_tool']);
    expect(() => verifyRestrictedCodexFeatures([daemonUpdates, deferredClock, futureTool]))
      .toThrow('native Codex features stayed enabled (future_native_tool)');
  });
});
