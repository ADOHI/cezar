import { describe, expect, it } from 'vitest';
import { codexFeaturesToDisable, verifyRestrictedCodexFeatures } from './codex-restricted-preflight.ts';

const daemonUpdates = { name: 'daemon_updates', stage: 'stable', enabled: true };
const deferredClock = { name: 'defer_current_time_tool', stage: 'underDevelopment', enabled: false };
const futureTool = { name: 'future_native_tool', stage: 'stable', enabled: true };

describe('restricted Codex native features', () => {
  it.each([true, false])('accepts the requirements-only daemon update gate with enabled=%s', enabled => {
    const features = [{ ...daemonUpdates, enabled }, deferredClock];
    expect(codexFeaturesToDisable(features)).toEqual([]);
    expect(() => verifyRestrictedCodexFeatures(features)).not.toThrow();
  });

  it.each(['daemon_updates_v2', 'Daemon_Updates', 'daemon_updates '])('refuses the enabled feature "%s"', name => {
    expect(() => verifyRestrictedCodexFeatures([{ ...daemonUpdates, name }]))
      .toThrow(`native Codex features stayed enabled (${name})`);
  });

  it('disables enabled tool flags and refuses a thread when an unknown one stays enabled', () => {
    expect(codexFeaturesToDisable([daemonUpdates, { ...deferredClock, enabled: true }, futureTool]))
      .toEqual(['defer_current_time_tool', 'future_native_tool']);
    expect(() => verifyRestrictedCodexFeatures([daemonUpdates, deferredClock, futureTool]))
      .toThrow('native Codex features stayed enabled (future_native_tool)');
  });
});
