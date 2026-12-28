import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentEvent, AgentRunResult, AgentRunSpec, ContentBlock, SessionOptions } from '../core/agent-runner.ts';
import { readHandoff } from '../handoff.ts';
import { RunStore, type RunEvent } from '../runs/store.ts';
import { RunManager } from './run.ts';

const fixture = vi.hoisted(() => ({
  sessions: [] as Array<{
    spec: AgentRunSpec;
    sent: ContentBlock[][];
    attempts: ContentBlock[][];
    emit: (event: AgentEvent) => void;
    done: () => void;
    end: () => void;
    settle: () => void;
  }>,
  onStart: undefined as (() => void) | undefined,
  refuse: undefined as ((content: ContentBlock[]) => boolean) | undefined,
}));

vi.mock('../core/runner-factory.ts', () => ({
  createRunner: () => ({
    backend: 'codex' as const,
    startSession(spec: AgentRunSpec, emit: (event: AgentEvent) => void, options: SessionOptions) {
      fixture.onStart?.();
      let open = true;
      let resolve!: (value: AgentRunResult) => void;
      const result = new Promise<AgentRunResult>((done) => { resolve = done; });
      const sent: ContentBlock[][] = [];
      const attempts: ContentBlock[][] = [];
      // Like the Codex runner, end() immediately stops accepting input. The
      // session result settles separately, when the test releases process exit.
      const end = vi.fn(() => { open = false; });
      const settle = () => {
        open = false;
        resolve({ text: '', tokensUsed: 0, toolCalls: [] });
      };
      const done = () => {
        emit({ type: 'text', text: 'Finished.\nCEZ:DONE' });
        options.onUiEvent?.({ type: 'turn.completed', turnId: 'done-turn', stopReason: 'end_turn' });
        emit({ type: 'turn-end' });
      };
      fixture.sessions.push({ spec, sent, attempts, emit, done, end, settle });
      return {
        get open() { return open; },
        result,
        end,
        interrupt: settle,
        sendMessage(content: ContentBlock[]) {
          if (!open) return false;
          attempts.push(content);
          if (fixture.refuse?.(content)) return false;
          sent.push(content);
          return true;
        },
      };
    },
  }),
}));

describe('messages sent while a DONE session closes', { timeout: 30_000 }, () => {
  let root: string;
  let dataDir: string;
  let store: RunStore;
  let manager: RunManager;
  const wait = { timeout: 10_000, interval: 20 };

  beforeEach(() => {
    vi.stubEnv('CEZ_DRY_RUN', '1');
    vi.stubEnv('CEZ_FOLLOWUPS', '0');
    fixture.sessions.length = 0;
    fixture.onStart = undefined;
    fixture.refuse = undefined;
    root = realpathSync(mkdtempSync(join(tmpdir(), 'cez-done-closing-')));
    const git = (...args: string[]) => execFileSync('git', args, { cwd: root, timeout: 5_000 });
    git('init', '-q', '-b', 'main');
    writeFileSync(join(root, 'README'), 'start\n');
    git('add', 'README');
    git('-c', 'user.name=test', '-c', 'user.email=test@local', 'commit', '-qm', 'base');
    dataDir = join(root, '.ai/cezar');
    store = RunStore.open(dataDir);
    manager = new RunManager(store, root);
  });

  afterEach(async () => {
    fixture.onStart = undefined;
    store.removeAllListeners('event');
    for (const { id } of store.listRuns()) manager.cancel(id);
    for (const session of fixture.sessions) session.settle();
    await vi.waitFor(() => expect(store.listRuns().some(({ id }) => manager.isActive(id))).toBe(false), wait);
    manager.dispose();
    store.flush();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    vi.unstubAllEnvs();
  });

  async function closingRun(path: 'initial' | 'continuation', parked = false) {
    const { id } = manager.startRun(
      { name: 'one-step', source: 'file', steps: [{ id: 'work', name: 'Work', prompt: '{{task}}' }] },
      { task: 'start work', runner: 'codex' },
    );
    await vi.waitFor(() => expect(fixture.sessions).toHaveLength(1), wait);
    const stepId = path === 'initial' ? 'work' : 'continue-1';
    if (path === 'continuation') {
      fixture.sessions[0]!.settle();
      await vi.waitFor(() => expect(manager.isActive(id)).toBe(false), wait);
      expect(manager.continueRun(id, { text: 'do more work' })).toEqual({ ok: true });
      await vi.waitFor(() => expect(fixture.sessions).toHaveLength(2), wait);
    }
    const session = fixture.sessions.at(-1)!;
    if (parked) {
      session.emit({ type: 'text', text: 'Waiting for background work.' });
      session.emit({ type: 'turn-end' });
      expect(store.getRun(id)?.status).toBe('waiting');
    }
    session.done();
    expect(session.end).toHaveBeenCalledTimes(1);
    return { id, stepId, session, sessionCount: fixture.sessions.length };
  }

  // Use the same delivery ladder as the say route, without starting a server.
  function say(id: string, text: string) {
    const content = [{ type: 'text' as const, text }];
    if (manager.sendMessage(id, content)) return 'delivered';
    if (manager.enqueueMessage(id, content)) return 'queued';
    return manager.deferMessage(id, content, { userReply: true }) ? 'deferred' : 'refused';
  }

  it.each(['initial', 'continuation'] as const)('%s reports closing until the session result settles', async (path) => {
    const { id, stepId, session } = await closingRun(path);
    const ended = () => store.readEvents(id).filter((e) => e.type === 'session.ended' && e.stepId === stepId);
    expect(store.readEvents(id)).toContainEqual(expect.objectContaining({ type: 'turn.completed', stepId }));
    expect(ended()).toHaveLength(0);
    expect(store.getRun(id)?.status).toBe('running');
    const lifecycle = store.readEvents(id).filter((e) => e.type === 'lifecycle').map((e) => e.message);
    expect(lifecycle).toContain('goal achieved — closing session');
    expect(readHandoff(dataDir, id)).toContain('turn complete — goal achieved, closing session');
    expect(lifecycle).not.toContain('goal achieved — session closed');
    expect(readHandoff(dataDir, id)).not.toContain('goal achieved, session closed');

    session.settle();
    await vi.waitFor(() => expect(manager.isActive(id)).toBe(false), wait);
    expect(ended()).toMatchObject([{ reason: 'end_turn' }]);
  });

  it.each(['initial', 'continuation'] as const)('%s delivers deferred say messages in order across the drain', async (path) => {
    const { id, stepId, session, sessionCount } = await closingRun(path);
    const message = (n: number) => `test-message-${n}`;
    expect(say(id, message(1))).toBe('deferred');
    expect(say(id, message(2))).toBe('deferred');
    expect(fixture.sessions).toHaveLength(sessionCount);
    expect(session.sent).toEqual([]);

    const receipts: string[] = [];
    store.on('event', ({ event }: { event: RunEvent }) => {
      if (event.type === 'session.ended' && event.stepId === stepId) receipts.push(say(id, message(3)));
      // A message arriving synchronously while message 4 drains belongs
      // behind the rest of the queue.
      if (event.type === 'user-message' && event.text === message(4)) receipts.push(say(id, message(6)));
    });
    fixture.onStart = () => {
      fixture.onStart = undefined;
      receipts.push(say(id, message(4)), say(id, message(5)));
    };
    session.settle();
    await vi.waitFor(() => expect(fixture.sessions).toHaveLength(sessionCount + 1), wait);
    const next = fixture.sessions.at(-1)!;
    expect(say(id, message(7))).toBe('delivered');
    const received = () => [next.spec.userPrompt, JSON.stringify(next.sent)].join('\n').match(/test-message-\d+/g);
    expect(received()).toEqual([1, 2, 3, 4, 5, 6, 7].map(message));
    expect(receipts).toEqual(['deferred', 'deferred', 'deferred', 'deferred']);

    next.settle();
    await vi.waitFor(() => expect(manager.isActive(id)).toBe(false), wait);
    expect(fixture.sessions).toHaveLength(sessionCount + 1);
    expect(existsSync(join(dataDir, 'runs', `${id}.deferred-messages`))).toBe(false);
    expect(store.readEvents(id).filter((e) => e.type === 'session.ended' && e.stepId === stepId)).toHaveLength(1);
  });

  it.each(['initial', 'continuation'] as const)('%s accepts say after a parked session wakes and declares DONE', async (path) => {
    const { id, session, sessionCount } = await closingRun(path, true);
    expect(say(id, 'an instruction during close')).toBe('deferred');
    expect(session.sent).toEqual([]);

    session.settle();
    await vi.waitFor(() => expect(fixture.sessions).toHaveLength(sessionCount + 1), wait);
    const next = fixture.sessions.at(-1)!;
    expect(next.spec.userPrompt.match(/an instruction during close/g)).toHaveLength(1);
    next.settle();
    await vi.waitFor(() => expect(manager.isActive(id)).toBe(false), wait);
    expect(fixture.sessions).toHaveLength(sessionCount + 1);
  });

  it.each(['initial', 'continuation'] as const)('%s opens with the earlier say when Continue is accepted on drop', async (path) => {
    const { id, session, sessionCount } = await closingRun(path, true);
    expect(say(id, 'fifo-earlier')).toBe('deferred');
    const continued = vi.fn();
    store.on('event', () => {
      if (continued.mock.calls.length || !['done', 'review'].includes(store.getRun(id)?.status ?? '')) return;
      continued();
      expect(manager.continueRun(id, { text: 'fifo-later', model: 'gpt-5.4' })).toEqual({ ok: true });
    });

    session.settle();
    await vi.waitFor(() => expect(fixture.sessions).toHaveLength(sessionCount + 1), wait);
    const next = fixture.sessions.at(-1)!;
    expect(continued).toHaveBeenCalledOnce();
    expect(next.spec.model).toBe('gpt-5.4');
    expect(next.spec.userPrompt.match(/fifo-\w+/g)).toEqual(['fifo-earlier']);
    expect(JSON.stringify(next.sent).match(/fifo-\w+/g)).toEqual(['fifo-later']);
    next.settle();
    await vi.waitFor(() => expect(manager.isActive(id)).toBe(false), wait);
    expect(fixture.sessions).toHaveLength(sessionCount + 1);
  });

  it.each(['initial', 'continuation'] as const)('%s retries only the suffix after the first refusal', async (path) => {
    const { id, session, sessionCount } = await closingRun(path);
    const texts = (blocks: ContentBlock[][]): string[] => JSON.stringify(blocks).match(/fifo-\w+/g) ?? [];
    expect(say(id, 'fifo-opening')).toBe('deferred');
    const arriving: string[] = [];
    fixture.onStart = () => {
      fixture.onStart = undefined;
      for (const text of ['fifo-accepted', 'fifo-refused', 'fifo-tail']) arriving.push(say(id, text));
    };
    const onRefusal = vi.fn();
    fixture.refuse = (blocks) => {
      if (!texts([blocks]).includes('fifo-refused')) return false;
      onRefusal(say(id, 'fifo-during'));
      return true;
    };
    session.settle();
    await vi.waitFor(() => expect(fixture.sessions).toHaveLength(sessionCount + 1), wait);
    const next = fixture.sessions.at(-1)!;
    expect(arriving).toEqual(['deferred', 'deferred', 'deferred']);
    expect(onRefusal.mock.calls).toEqual([['deferred']]);
    expect(next.spec.userPrompt.match(/fifo-\w+/g)).toEqual(['fifo-opening']);
    expect(texts(next.attempts)).toEqual(['fifo-accepted', 'fifo-refused']);
    expect(texts(next.sent)).toEqual(['fifo-accepted']);
    expect(say(id, 'fifo-after')).toBe('deferred');

    fixture.refuse = undefined;
    next.settle();
    await vi.waitFor(() => expect(fixture.sessions).toHaveLength(sessionCount + 2), wait);
    const retry = fixture.sessions.at(-1)!;
    expect(retry.spec.userPrompt.match(/fifo-\w+/g)).toEqual(['fifo-refused', 'fifo-tail', 'fifo-during', 'fifo-after']);
    expect(retry.sent).toEqual([]);
    const transcript = store.readEvents(id).flatMap((event) =>
      event.type === 'user-message' && typeof event.text === 'string' ? event.text.match(/fifo-\w+/g) ?? [] : []);
    expect(transcript).toEqual(
      ['fifo-opening', 'fifo-accepted', 'fifo-refused', 'fifo-tail', 'fifo-during', 'fifo-after'],
    );
    retry.settle();
    await vi.waitFor(() => expect(manager.isActive(id)).toBe(false), wait);
    expect(fixture.sessions).toHaveLength(sessionCount + 2);
  });
});
