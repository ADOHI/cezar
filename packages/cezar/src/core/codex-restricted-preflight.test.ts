import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { RestrictedCodexHome } from './codex-restricted-home.ts';
import { codexFeaturesToDisable, parseCodexFeaturePage, verifyRestrictedCodexConfig, verifyRestrictedCodexFeatures, verifyRestrictedCodexIdentity, verifyRestrictedCodexRequirements, verifyRestrictedCodexServices, verifyRestrictedCodexThread } from './codex-restricted-preflight.ts';

const capture = JSON.parse(readFileSync(new URL('./__fixtures__/codex/restricted-windows-0.171.0.json', import.meta.url), 'utf8'));
const home: RestrictedCodexHome = {
  path: String.raw`C:\Cezar\isolated`, config: capture['config/read'].layers[0].config, env: {}, toolEnv: {}, githubReadsAllowed: false,
};
const cwd = String.raw`C:\Cezar\repo`;

describe.skipIf(process.platform !== 'win32')('native Windows Codex 0.171.0 preflight capture', () => {
  it('checks the captured app-server results before both a new thread and a resumed thread', () => {
    expect(verifyRestrictedCodexIdentity(capture.initialize, home)).toEqual({ baseline: false });
    expect(verifyRestrictedCodexIdentity({ ...capture.initialize, codexHome: 'c:/cezar/ISOLATED' }, home)).toEqual({ baseline: false });
    verifyRestrictedCodexConfig(capture['config/read'], home);
    const mixed = structuredClone(capture['config/read']);
    mixed.layers[0].name.file = 'c:/CEZAR/isolated/config.toml';
    verifyRestrictedCodexConfig(mixed, home);
    verifyRestrictedCodexRequirements(capture['configRequirements/read']);
    verifyRestrictedCodexServices(capture['hooks/list'], capture['mcpServerStatus/list']);
    expect(codexFeaturesToDisable(parseCodexFeaturePage(capture['experimentalFeature/list'][0]).data)).not.toHaveLength(0);
    verifyRestrictedCodexFeatures(parseCodexFeaturePage(capture['experimentalFeature/list'][1]).data);
    verifyRestrictedCodexThread(capture['thread/start'], cwd);
    verifyRestrictedCodexThread(capture['thread/resume'], cwd);
  });

  it('rejects a changed host OS, version or home', () => {
    for (const changed of [{ platformOs: 'linux' }, { userAgent: 'cezar/0.168.0' }, { codexHome: String.raw`C:\other` }]) {
      expect(() => verifyRestrictedCodexIdentity({ ...capture.initialize, ...changed }, home)).toThrow();
    }
  });

  it('rejects a missing user layer or a one-field change to the config, requirements or services', () => {
    const config = capture['config/read'];
    expect(() => verifyRestrictedCodexConfig({ ...config, layers: config.layers.slice(1) }, home)).toThrow(/isolated config layer/);
    expect(() => verifyRestrictedCodexConfig({ ...config, config: { ...config.config, approval_policy: 'on-request' } }, home)).toThrow(/approval policy/);
    const layer = structuredClone(config);
    layer.layers[0].config.model = 'different';
    expect(() => verifyRestrictedCodexConfig(layer, home)).toThrow(/changed before startup/);
    expect(() => verifyRestrictedCodexRequirements({ ...capture['configRequirements/read'], requirements: { allowedSandboxModes: ['read-only'] } })).toThrow(/managed Codex requirement/);
    expect(() => verifyRestrictedCodexServices(capture['hooks/list'], { ...capture['mcpServerStatus/list'], data: [{}] })).toThrow(/MCP services/);
  });

  it('rejects a single newly enabled native feature', () => {
    const page = structuredClone(capture['experimentalFeature/list'][1]);
    page.data.find((feature: { name: string }) => feature.name === 'shell_tool').enabled = true;
    expect(() => verifyRestrictedCodexFeatures(parseCodexFeaturePage(page).data)).toThrow(/shell_tool/);
  });

  it.each(['thread/start', 'thread/resume'])('rejects a weaker %s or a different working directory', method => {
    const thread = capture[method];
    expect(() => verifyRestrictedCodexThread({ ...thread, sandbox: { ...thread.sandbox, networkAccess: true } }, cwd)).toThrow(/sandbox/);
    expect(() => verifyRestrictedCodexThread({ ...thread, cwd: String.raw`C:\different` }, cwd)).toThrow(/sandbox/);
    expect(() => verifyRestrictedCodexThread({ ...thread, approvalPolicy: 'on-request' }, cwd)).toThrow(/approval policy/);
  });
});
