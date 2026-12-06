import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmdirSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join, win32 } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { managerShellPlan } from '../managers/bash-policy.ts';
import { spawnCodexAppServer } from './codex-app-server-transport.ts';
import { prepareRestrictedCodexHome } from './codex-restricted-home.ts';
import { CODEX_READ_PREFIXES, compileCodexRestrictedPolicy } from './codex-restricted-policy.ts';
import { CodexReadBroker, resolveProgram, runPipeline } from './codex-restricted-tools.ts';
import { resolveWindowsExecutable } from './codex-restricted-windows.ts';

vi.mock('node:fs', { spy: true });
vi.mock('node:child_process', { spy: true });

describe.skipIf(process.platform !== 'win32')('Windows restricted Codex boundary', () => {
  let root: string;
  let cwd: string;
  let bin: string;
  const brokers: CodexReadBroker[] = [];
  beforeEach(() => {
    // The user temp folder may have extra ACL entries that an isolated credential home cannot inherit.
    root = mkdtempSync(join(homedir(), 'cez-windows-boundary-'));
    cwd = join(root, 'repo');
    bin = join(root, 'bin');
    mkdirSync(cwd);
    mkdirSync(bin);
    writeFileSync(join(cwd, 'a.txt'), 'fixture value\nsecond line\n');
  });
  afterEach(() => {
    for (const broker of brokers.splice(0)) broker.close();
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  function home(additionalDirectories?: string[]) {
    return prepareRestrictedCodexHome({ cwd, additionalDirectories }, { HOME: root, GH_CONFIG_DIR: join(root, 'gh'),
      CEZ_HOME: join(root, 'state'), CODEX_HOME: join(root, 'account'), PATH: [cwd, bin, process.env.PATH].join(delimiter) });
  }

  function broker(mode: 'read' | 'manager', env: NodeJS.ProcessEnv, network = true, managerEnv: NodeJS.ProcessEnv = {}, windowsProcessCwd?: string, workspace = cwd) {
    const allowedTools = ['Read', 'Grep', 'Glob', 'Bash'];
    const policy = compileCodexRestrictedPolicy(mode === 'read' ? { allowedTools, bashAllowlist: [...CODEX_READ_PREFIXES] }
      : { allowedTools, brokeredShell: { verify: managerShellPlan, describe: 'manager shell', env: managerEnv, offlinePrograms: ['cez-manager'] } })!;
    const read = new CodexReadBroker(policy, { cwd: workspace }, env, network, { windowsProcessCwd });
    brokers.push(read);
    return (args: Record<string, unknown>) => read.call({ tool: 'cezar_read', arguments: args });
  }

  it.each(['read', 'manager'] as const)('refuses shell syntax, executables, mutations and root escapes through the %s broker', async mode => {
    writeFileSync(join(root, 'outside.txt'), 'private test data');
    symlinkSync(root, join(cwd, 'outside'), 'junction');
    const call = broker(mode, { PATH: bin });
    const read = await call({ tool: 'Read', path: './a.txt', offset: 2, limit: 1 });
    expect(read).toMatchObject({ success: true, contentItems: [{ text: 'second line' }] });
    const command = mode === 'read' ? 'git status' : 'cez-manager status';
    for (const text of [
      `${command} && cmd /c whoami`, `${command}; cmd /c whoami`, `${command} || cmd /c whoami`, `${command} | cmd /c whoami`,
      `${command} > x`, `${command} >> x`, `${command} 2> x`, `${command} $(whoami)`, `${command} \`whoami\``, `(${command})`,
      'cmd /c whoami', 'powershell -c whoami', 'pwsh -c whoami', String.raw`C:\Windows\System32\cmd.exe /c whoami`,
      String.raw`.\gh.exe pr list`, 'gh.exe pr list', '%COMSPEC% /c whoami', 'gh pr view %COMSPEC%', `${command} ^& whoami`,
      'gh pr merge 1', 'gh pr comment 1 --body fixture', 'gh issue comment 1 --body fixture', 'gh api user -X POST', 'gh api user -f test=value',
    ]) {
      const response = await call({ tool: 'Bash', command: text });
      expect(response.success, text).toBe(false);
      expect(response.contentItems[0]?.text, text).toMatch(/outside this step|cezar manager policy/);
    }
    for (const path of ['../outside.txt', join(root, 'outside.txt'), 'outside/outside.txt', 'a.txt:alternate', String.raw`\\.\NUL`]) {
      for (const tool of ['Read', 'Grep', 'Glob']) {
        expect((await call({ tool, path, ...(tool === 'Read' ? {} : { pattern: 'test' }) })).success, `${tool}: ${path}`).toBe(false);
      }
    }
  });

  it('excludes the Windows system directory from PATH if it is a granted read root', () => {
    const system = process.env.SystemRoot!;
    const isolated = home([system]);
    expect(isolated.toolEnv.PATH?.toLowerCase().split(delimiter)).not.toContain(join(system, 'System32').toLowerCase());
  });

  it('runs native Git and excludes checkout executables and non-native shims from the broker', async () => {
    writeFileSync(join(bin, 'grep.cmd'), '@echo unexpected');
    writeFileSync(join(bin, 'grep.bat'), '@echo unexpected');
    const isolated = home();
    expect(isolated.toolEnv.PATH?.split(delimiter)).not.toContain(cwd);
    expect(isolated.toolEnv.GIT_CONFIG_GLOBAL).toBe('NUL');
    expect(isolated.env).not.toHaveProperty('SHELL');
    const git = resolveProgram('git', isolated.toolEnv)!;
    expect(git).toMatch(/git\.exe$/i);
    execFileSync(git, ['init', '-q'], { cwd, env: isolated.toolEnv, timeout: 5_000 });
    const call = broker('read', isolated.toolEnv, true, {}, join(isolated.path, 'process-cwd'));
    expect(await call({ tool: 'Bash', command: 'git status --short' })).toMatchObject({
      success: true, contentItems: [{ text: expect.stringContaining('a.txt') }],
    });
    writeFileSync(join(cwd, 'git.exe'), 'not a trusted executable');
    expect(await call({ tool: 'Bash', command: 'git status --short' })).toMatchObject({
      success: false, contentItems: [{ text: expect.stringContaining('git.exe') }],
    });
    expect(resolveProgram('grep', { PATH: bin, PATHEXT: '.CMD;.BAT' })).toBeUndefined();
    const spawn = vi.fn(() => { throw new Error('batch files must never spawn'); });
    const ran = await runPipeline([['grep']], undefined, { cwd, env: { PATH: bin }, signal: new AbortController().signal,
      resolve: () => join(bin, 'grep.cmd'), spawn });
    expect(ran).toMatchObject({ ok: false, text: expect.stringContaining('native .exe') });
    expect(spawn).not.toHaveBeenCalled();
  });

  it('passes percent-delimited text and adjacent Git placeholders literally to native Git', async () => {
    const isolated = home();
    const git = resolveProgram('git', isolated.toolEnv)!;
    const filenames = ['%CEZ_GIT_ARGV_FIXTURE%', '%h%d %s'];
    const env = { ...isolated.toolEnv, CEZ_GIT_ARGV_FIXTURE: 'expanded.txt' };
    for (const filename of [...filenames, env.CEZ_GIT_ARGV_FIXTURE]) {
      writeFileSync(join(cwd, filename), 'test fixture');
    }
    execFileSync(git, ['init', '-q'], { cwd, env: isolated.toolEnv, timeout: 5_000 });
    const call = broker('read', env, true, {}, isolated.windowsProcessCwd);
    for (const filename of filenames) {
      expect(await call({ tool: 'Bash', command: `git ls-files --others -- '${filename}'` })).toMatchObject({
        success: true, contentItems: [{ text: `${filename}\n` }],
      });
    }
  });

  function localGithubProbe() {
    const isolated = home();
    const git = resolveProgram('git', isolated.toolEnv)!;
    const gitOptions = { cwd, env: isolated.toolEnv, timeout: 5_000 };
    execFileSync(git, ['init', '-q', '--separate-git-dir', join(root, 'git-dir')], gitOptions);
    execFileSync(git, ['remote', 'add', 'origin', 'https://github.com/test/fixture.git'], gitOptions);
    const processCwd = join(isolated.path, 'process-cwd');
    // A local native argv recorder stands in for gh. Node treats the first argument as a script.
    copyFileSync(process.execPath, join(bin, 'gh.exe'));
    writeFileSync(join(processCwd, 'pr'), 'console.log(JSON.stringify({ repo: process.env.GH_REPO, args: process.argv.slice(2) }))');
    return { env: { ...isolated.toolEnv, PATH: [bin, isolated.toolEnv.PATH].join(delimiter) }, processCwd };
  }

  it('guards the Windows Git -C target and the checkout root before Git reads or gh remote inference', async () => {
    const { env, processCwd } = localGithubProbe();
    const workspace = join(cwd, 'subdir');
    mkdirSync(workspace);
    mkdirSync(join(workspace, 'deeper'));
    writeFileSync(join(workspace, 'deeper', 'ignored.dll'), '');
    const read = broker('read', env, true, {}, processCwd, workspace);
    const manager = broker('manager', env, true, {}, processCwd, workspace);
    const gitStatus = () => read({ tool: 'Bash', command: 'git status --short' });
    const listPulls = (call: typeof read) => call({ tool: 'Bash', command: 'gh pr list' });

    expect(await gitStatus()).toMatchObject({ success: true });
    for (const call of [read, manager]) {
      const res = await listPulls(call);
      expect(res.success).toBe(true);
      expect(JSON.parse(res.contentItems[0]!.text)).toEqual({ repo: 'github.com/test/fixture', args: ['list'] });
    }

    mkdirSync(join(workspace, 'module.OcX'));
    expect.soft(await gitStatus()).toMatchObject({ success: false, contentItems: [{ text: expect.stringContaining('module.OcX') }] });
    rmdirSync(join(workspace, 'module.OcX'));
    writeFileSync(join(cwd, 'dummy.dll'), '');
    expect.soft(await gitStatus()).toMatchObject({ success: false, contentItems: [{ text: expect.stringContaining('dummy.dll') }] });
    for (const call of [read, manager]) {
      expect.soft(await listPulls(call)).toMatchObject({ success: false, contentItems: [{ text: expect.stringContaining('dummy.dll') }] });
    }
  });

  it.each(['read', 'manager'] as const)('requires a PR selector for inferred GH_REPO through the %s broker', async mode => {
    const { env, processCwd } = localGithubProbe();
    const call = broker(mode, env, true, {}, processCwd);
    const commands = ['gh pr view --json number', 'gh pr diff --color never', 'gh pr checks --required'];
    if (mode === 'manager') commands.push('gh pr checks -i 5 --template "{{.name}}"', 'gh pr diff -e "*.yml"');
    for (const command of commands) {
      expect.soft(await call({ tool: 'Bash', command }), command).toMatchObject({
        success: false, contentItems: [{ text: expect.stringContaining('specify a PR number or branch') }],
      });
    }
    for (const [verb, selector] of [['view', '123'], ['diff', 'topic'], ['checks', '123']]) {
      const res = await call({ tool: 'Bash', command: `gh pr ${verb} ${selector}` });
      expect(res.success).toBe(true);
      expect(JSON.parse(res.contentItems[0]!.text)).toEqual({ repo: 'github.com/test/fixture', args: [verb, selector] });
    }
  });

  it('refuses a Read through a hardlink to a fixture outside the Windows read root', async () => {
    const outside = join(root, 'outside.txt');
    writeFileSync(outside, 'test fixture');
    linkSync(outside, join(cwd, 'linked.txt'));
    const call = broker('read', { PATH: bin });
    const read = await call({ tool: 'Read', path: 'linked.txt' });
    expect(read.success).toBe(false);
    expect(read.contentItems[0]!.text).toContain('exactly one link');
  });

  it.skipIf(!resolveWindowsExecutable('rg', process.env.PATH ?? ''))('executes native rg for Grep and Glob', async () => {
    const isolated = home();
    const call = broker('read', isolated.toolEnv, true, {}, join(isolated.path, 'process-cwd'));
    expect(await call({ tool: 'Grep', pattern: 'fixture value' })).toMatchObject({ success: true, contentItems: [{ text: expect.stringContaining('fixture value') }] });
    expect(await call({ tool: 'Glob', pattern: '*.txt' })).toMatchObject({ success: true, contentItems: [{ text: expect.stringContaining('a.txt') }] });
  });

  it('requires an explicit GitHub repository when validated remotes differ', async () => {
    const isolated = home();
    const git = resolveProgram('git', isolated.toolEnv)!;
    const gitOptions = { cwd, env: isolated.toolEnv, timeout: 5000 };
    execFileSync(git, ['init', '-q'], gitOptions);
    execFileSync(git, ['remote', 'add', 'origin', 'https://github.com/test/fixture.git'], gitOptions);
    execFileSync(git, ['remote', 'add', 'upstream', 'https://github.com/test/another.git'], gitOptions);
    for (const mode of ['read', 'manager'] as const) {
      const call = broker(mode, isolated.toolEnv, true, {}, join(isolated.path, 'process-cwd'));
      expect(await call({ tool: 'Bash', command: 'gh pr list' })).toMatchObject({
        success: false, contentItems: [{ text: expect.stringContaining('need an explicit --repo') }],
      });
    }
  });

  it.each(['mjs', 'mts'])('runs a cez-manager .%s entry directly with argv and network disabled', async extension => {
    const isolated = home();
    const windowsProcessCwd = join(isolated.path, 'process-cwd');
    const entry = join(root, `cez manager.${extension}`);
    const script = 'console.log(JSON.stringify({ cwd: process.cwd(), args: process.argv.slice(2) }))';
    // This syntax needs the TypeScript loader even on Node versions with built-in type stripping.
    writeFileSync(entry, extension === 'mts' ? `enum Entry { Ready }; if (Entry.Ready === 0) ${script}` : script);
    writeFileSync(join(bin, 'cez-manager.cmd'), '@echo wrong');
    const call = broker('manager', isolated.toolEnv, false, { CEZ_BIN: entry, CEZ_MANAGER_ID: 'test' }, windowsProcessCwd);
    const res = await call({ tool: 'Bash', command: `cez-manager status 'quoted & value'` });
    expect(res.success).toBe(true);
    expect(JSON.parse(res.contentItems[0]!.text)).toEqual({ cwd: windowsProcessCwd, args: ['manager', 'status', 'quoted & value'] });
    expect(await call({ tool: 'Bash', command: 'gh pr list' })).toMatchObject({ success: false, contentItems: [{ text: expect.stringContaining('CEZ_CODEX_NETWORK=0') }] });
  });

  it('starts the restricted app-server process inside the isolated state', async () => {
    const isolated = home();
    const windowsProcessCwd = join(isolated.path, 'process-cwd');
    const entry = join(root, 'cwd probe.mjs');
    writeFileSync(entry, 'console.log(process.cwd())');
    const child = spawnCodexAppServer(entry, cwd, undefined, isolated.env, windowsProcessCwd);
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    try {
      const [status] = await once(child, 'close', { signal: AbortSignal.timeout(4000) });
      expect(status).toBe(0);
      expect(output.trim()).toBe(windowsProcessCwd);
    } finally {
      if (child.exitCode === null) child.kill();
    }
  });

  it('refuses restricted subprocesses when their isolated working directory is missing', async () => {
    const isolated = home();
    const entry = join(root, 'cwd probe.mjs');
    writeFileSync(entry, '');
    let unexpected: ReturnType<typeof spawnCodexAppServer> | undefined;
    try {
      expect(() => { unexpected = spawnCodexAppServer(entry, cwd, undefined, isolated.env); }).toThrow(/working directory/);
    } finally {
      if (unexpected) await once(unexpected, 'close');
    }
    const call = broker('read', isolated.toolEnv);
    expect(await call({ tool: 'Bash', command: 'git status' })).toMatchObject({
      success: false, contentItems: [{ text: expect.stringContaining('working directory') }],
    });
  });

  it('refuses a redirected isolated process cwd', () => {
    const isolated = home();
    const processCwd = join(isolated.path, 'process-cwd');
    rmSync(processCwd, { recursive: true, force: true });
    symlinkSync(cwd, processCwd, 'junction');
    expect(() => home()).toThrow(/isolated Windows state ACL|isolated Windows working directory/);
  });

  it('rejects an isolated config with another hardlink before modifying it', () => {
    const isolated = home();
    const config = join(isolated.path, 'config.toml');
    const sibling = join(root, 'config-copy');
    linkSync(config, sibling);
    const before = readFileSync(sibling, 'utf8');
    expect(() => home()).toThrow(/invalid isolated Windows config file/);
    expect(readFileSync(sibling, 'utf8')).toBe(before);
  });

  function authFixture() {
    const account = join(root, 'account');
    mkdirSync(account);
    const source = join(account, 'auth.json');
    writeFileSync(source, staticAuth('synthetic'));
    return source;
  }

  const staticAuth = (key: string) => JSON.stringify({ auth_mode: 'apikey', OPENAI_API_KEY: key });
  const refreshableAuth = '{"auth_mode":"chatgpt","tokens":{}}';
  const inode = (path: string) => statSync(path, { bigint: true }).ino;

  function forceHardlinks() {
    vi.mocked(symlinkSync).mockImplementation(() => {
      throw Object.assign(new Error('fixture: file symlinks unavailable'), { code: 'EPERM' });
    });
  }

  function replaceFile(path: string, content: string) {
    const replacement = `${path}.new`;
    writeFileSync(replacement, content);
    renameSync(replacement, path);
  }

  it('repairs a managed static auth hardlink after atomic source replacement', () => {
    forceHardlinks();
    const source = authFixture();
    const isolated = home();
    const target = join(isolated.path, 'auth.json');
    const original = inode(source);
    expect(inode(target)).toBe(original);
    expect(home().path).toBe(isolated.path);

    for (const key of ['second-synthetic', 'third-synthetic']) {
      replaceFile(source, staticAuth(key));
      expect(inode(target)).not.toBe(inode(source));
      expect(home().path).toBe(isolated.path);
      expect(inode(target)).toBe(inode(source));
      expect(readFileSync(target, 'utf8')).toBe(staticAuth(key));
    }
  }, 20_000);

  it('keeps a valid legacy hardlink but refuses to replace it when it becomes stale', () => {
    forceHardlinks();
    const source = authFixture();
    const accountAuth = readFileSync(source, 'utf8');
    unlinkSync(source);
    const isolated = home();
    const target = join(isolated.path, 'auth.json');
    writeFileSync(source, accountAuth);
    linkSync(source, target);
    expect(home().path).toBe(isolated.path);

    replaceFile(source, staticAuth('second-synthetic'));
    expect(() => home()).toThrow(`remove "${isolated.path}"`);
    expect(readFileSync(target, 'utf8')).toBe(accountAuth);
    expect(readFileSync(source, 'utf8')).toBe(staticAuth('second-synthetic'));
  });

  it('preserves a foreign hardlink even when it has the same contents as the source', () => {
    forceHardlinks();
    const source = authFixture();
    const isolated = home();
    const target = join(isolated.path, 'auth.json');
    const foreign = join(root, 'foreign.json');
    writeFileSync(foreign, readFileSync(source));
    unlinkSync(target);
    linkSync(foreign, target);

    expect(() => home()).toThrow(`remove "${isolated.path}"`);
    expect(inode(target)).toBe(inode(foreign));
    expect(inode(target)).not.toBe(inode(source));
    expect(readFileSync(foreign, 'utf8')).toBe(staticAuth('synthetic'));
  });

  it('preserves a foreign link that appears during recovery', async () => {
    forceHardlinks();
    const source = authFixture();
    const isolated = home();
    const target = join(isolated.path, 'auth.json');
    const foreign = join(root, 'foreign.json');
    writeFileSync(foreign, 'foreign fixture');
    replaceFile(source, staticAuth('second-synthetic'));

    const real = (await vi.importActual<typeof import('node:child_process')>('node:child_process')).execFileSync;
    const nativeTarget = win32.toNamespacedPath(target);
    const invoke = vi.fn((...args: Parameters<typeof real>) => {
      const paths = JSON.parse(args[2]?.env?.CEZ_CODEX_STATE_PATHS ?? '[]');
      if (paths[0] === nativeTarget) {
        unlinkSync(target);
        linkSync(foreign, target);
      }
      return real(...args);
    });
    vi.mocked(execFileSync).mockImplementation(invoke);

    expect(() => home()).toThrow(`remove "${isolated.path}"`);
    expect(invoke.mock.calls.some(([, , options]) => JSON.parse(options?.env?.CEZ_CODEX_STATE_PATHS ?? '[]')[0] === nativeTarget)).toBe(true);
    expect(inode(target)).toBe(inode(foreign));
    expect(readFileSync(foreign, 'utf8')).toBe('foreign fixture');
  });

  it('preserves a credential entry when a second preparation owns the lock', () => {
    forceHardlinks();
    const source = authFixture();
    const isolated = home();
    const target = join(isolated.path, 'auth.json');
    const lock = `${target}.cezar-link-lock`;
    const previous = inode(target);
    replaceFile(source, staticAuth('second-synthetic'));
    mkdirSync(lock);

    expect(() => home()).toThrow(/credential link is locked/);
    expect(inode(target)).toBe(previous);
    expect(existsSync(lock)).toBe(true);
    rmdirSync(lock);
    expect(home().path).toBe(isolated.path);
    expect(inode(target)).toBe(inode(source));
  });

  it('repairs the managed GitHub hosts hardlink under the same restricted home', () => {
    forceHardlinks();
    const gh = join(root, 'gh');
    mkdirSync(gh);
    const source = join(gh, 'hosts.yml');
    writeFileSync(source, 'github.com: {}\n');
    const isolated = home();
    const target = join(isolated.path, 'gh', 'hosts.yml');

    replaceFile(source, 'github.com:\n    user: synthetic\n');
    expect(home().path).toBe(isolated.path);
    expect(inode(target)).toBe(inode(source));
    unlinkSync(source);
    expect(() => home()).toThrow(`remove "${isolated.path}"`);
    expect(readFileSync(target, 'utf8')).toContain('user: synthetic');
  });

  it('refuses refreshable auth with no file symlink support and preserves a previous static link', () => {
    forceHardlinks();
    const source = authFixture();
    const isolated = home();
    const target = join(isolated.path, 'auth.json');
    replaceFile(source, refreshableAuth);

    expect(() => home()).toThrow(/refreshable Codex login requires file symlink support/);
    expect(readFileSync(target, 'utf8')).toBe(staticAuth('synthetic'));
    expect(readFileSync(source, 'utf8')).toBe(refreshableAuth);
  });

  it('refuses to create or accept a refreshable auth hardlink', () => {
    forceHardlinks();
    const source = authFixture();
    unlinkSync(source);
    const isolated = home();
    const target = join(isolated.path, 'auth.json');
    writeFileSync(source, refreshableAuth);

    expect(() => home()).toThrow(/refreshable Codex login requires file symlink support/);
    expect(existsSync(target)).toBe(false);
    linkSync(source, target);
    expect(() => home()).toThrow(/refreshable Codex login requires file symlink support/);
    expect(inode(target)).toBe(inode(source));
  });

  it('keeps a valid file symlink through credential replacement', ({ skip }) => {
    const source = authFixture();
    const olderLink = join(root, 'file-link-probe');
    try { symlinkSync(source, olderLink, 'file'); } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EPERM') throw err;
      skip();
    }
    const isolated = home();
    const target = join(isolated.path, 'auth.json');
    replaceFile(source, refreshableAuth);
    expect(home().path).toBe(isolated.path);
    expect(readFileSync(target, 'utf8')).toBe(refreshableAuth);
  });
});
