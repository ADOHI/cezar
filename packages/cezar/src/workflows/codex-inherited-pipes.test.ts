import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { CodexAppServerRunner } from '../core/codex-app-server-runner.ts';
import { RunStore } from '../runs/store.ts';
import { RunManager } from './run.ts';

type MockRequest = { method: string; params?: { input?: Array<{ text?: string }> } };

it('finishes the deferred Codex continuation while the first app-server descendant still holds its pipes', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'cez-codex-inherited-pipes-')));
  const pidFile = join(root, 'descendant.pid');
  const requestsFile = join(root, 'requests.ndjson');
  const wait = { timeout: 5_000, interval: 10 };
  vi.stubEnv('CEZ_HOME', join(root, 'home'));
  vi.stubEnv('CEZ_DRY_RUN', '1');
  vi.stubEnv('CEZ_FOLLOWUPS', '0');
  vi.stubEnv('CEZ_AUTONAME', '0');
  vi.stubEnv('CEZ_CODEX_BIN', join(import.meta.dirname, '../core/__fixtures__/codex/mock-codex-app-server.mjs'));
  vi.stubEnv('MOCK_CODEX_DESCENDANT_PID_FILE', undefined);

  let launches = 0;
  let exits = 0;
  const startSession = CodexAppServerRunner.prototype.startSession;
  const launchSpy = vi.spyOn(CodexAppServerRunner.prototype, 'startSession').mockImplementation(function (
    this: CodexAppServerRunner, spec, onEvent, options,
  ) {
    const first = launches === 0;
    const session = startSession.call(this, {
      ...spec,
      env: {
        ...spec.env,
        CEZ_MOCK_CODEX_REQUESTS_FILE: requestsFile,
        ...(first ? { MOCK_CODEX_DESCENDANT_PID_FILE: pidFile } : {}),
      },
    }, onEvent, options);
    launches += 1;
    void session.processExited!.then(() => { exits += 1; });
    return session;
  });

  let store: RunStore | undefined;
  let manager: RunManager | undefined;
  let runId: string | undefined;
  try {
    const git = (...args: string[]) => execFileSync('git', args, { cwd: root, timeout: 5_000 });
    git('init', '-q', '-b', 'main');
    writeFileSync(join(root, 'README'), 'start\n');
    git('-c', 'core.autocrlf=false', 'add', 'README');
    git('-c', 'user.name=test', '-c', 'user.email=test@local', 'commit', '-qm', 'base');
    const runStore = store = RunStore.open(join(root, '.ai', 'cezar'));
    const runs = manager = new RunManager(runStore, root);
    const { id } = runs.startRun(
      { name: 'one-step', source: 'file', steps: [{ id: 'work', name: 'Work', prompt: '{{task}}' }] },
      { task: 'mock:compaction-done initial work', runner: 'codex', worktree: false },
    );
    runId = id;
    const events = () => runStore.readEvents(id);
    const ended = () => events().filter((event) => event.type === 'session.ended');
    await vi.waitFor(() => expect(exits).toBe(1), wait);
    const descendantPid = Number(readFileSync(pidFile, 'utf8'));
    expect(descendantPid).toBeGreaterThan(0);
    expect(process.kill(descendantPid, 0)).toBe(true);
    expect(events()).toContainEqual(expect.objectContaining({ type: 'turn.completed', stepId: 'work' }));
    expect(ended()).toHaveLength(0);

    // Use the say route's delivery ladder. The fixture marker makes the follow-up declare DONE too.
    for (const text of ['deferred-input-one mock:compaction-done', 'deferred-input-two']) {
      const content = [{ type: 'text' as const, text }];
      expect(runs.sendMessage(id, content)).toBe(false);
      expect(runs.enqueueMessage(id, content)).toBeNull();
      expect(runs.deferMessage(id, content, { userReply: true })).toBe(true);
    }
    expect(ended()).toHaveLength(0);

    await vi.waitFor(() => {
      expect(runStore.getRun(id)?.status).toBe('done');
      expect(runs.isActive(id)).toBe(false);
      expect(ended()).toMatchObject([{ stepId: 'work', reason: 'end_turn' }, { stepId: 'continue-1', reason: 'end_turn' }]);
    }, wait);
    expect(events()).toContainEqual(expect.objectContaining({
      type: 'text', stepId: 'continue-1', text: expect.stringContaining('Everything is in place.'),
    }));
    expect(process.kill(descendantPid, 0)).toBe(true);
    expect(runStore.getRun(id)?.agentSwitch).toBeUndefined();
    expect(events().filter((event) => event.type === 'session.started')).toMatchObject([
      { stepId: 'work', backend: 'codex', model: 'gpt-mock-codex' },
      { stepId: 'continue-1', backend: 'codex', model: 'gpt-mock-resumed' },
    ]);
    expect(launches).toBe(2);

    const requests = readFileSync(requestsFile, 'utf8').trim().split('\n')
      .map((line) => JSON.parse(line) as MockRequest);
    const inputs = requests.filter(({ method }) => method === 'turn/start')
      .map(({ params }) => params?.input?.map(({ text }) => text ?? '').join('\n') ?? '');
    expect(inputs).toHaveLength(2);
    expect(inputs.map((text) => text.match(/deferred-input-(?:one|two)/g) ?? [])).toEqual([
      [], ['deferred-input-one', 'deferred-input-two'],
    ]);
    expect(requests.some(({ method }) => method === 'turn/steer')).toBe(false);
  } finally {
    try {
      if (runId) manager?.cancel(runId);
      try {
        await vi.waitFor(() => expect(exits).toBe(launches), wait);
      } finally {
        if (existsSync(pidFile)) {
          const pid = Number(readFileSync(pidFile, 'utf8'));
          if (Number.isSafeInteger(pid) && pid > 0) {
            try { process.kill(pid, 'SIGKILL'); } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
            }
          }
        }
      }
      await vi.waitFor(() => expect(runId && manager?.isActive(runId)).toBeFalsy(), wait);
    } finally {
      manager?.dispose();
      store?.flush();
      launchSpy.mockRestore();
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }
}, 25_000);
