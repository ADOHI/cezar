import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentEvent, AgentRunResult, AgentRunSpec, ContentBlock, SessionOptions } from '../core/agent-runner.ts';
import { RunStore } from '../runs/store.ts';
import { provisionSkills } from '../skills-provision.ts';
import { discoverSkills, type Skill } from '../skills.ts';
import { removeTempDir, stopRuns } from '../test-fixtures/remove-temp-dir.testkit.ts';
import { WorkspaceSemaphore } from '../workspace/semaphore.ts';
import { checkoutPr } from './pr-checkout.ts';
import { RunManager } from './run.ts';
import { REVIEW_PR } from './templates.ts';
import type { WorkflowDef } from './types.ts';

const fixture = vi.hoisted(() => ({
  beforeStart: undefined as ((spec: AgentRunSpec) => void) | undefined,
  refuseNext: undefined as ((blocks: ContentBlock[]) => boolean) | undefined,
  sessions: [] as Array<{
    spec: AgentRunSpec;
    attempts: ContentBlock[][];
    sent: ContentBlock[][];
    refuse?: (blocks: ContentBlock[]) => boolean;
    startTurn: () => void;
    finishTurn: (summary: string) => void;
    failStartup: (error: Error) => void;
    settle: (summary?: string) => void;
  }>,
}));

vi.mock('../core/runner-factory.ts', () => ({
  createRunner: () => ({
    backend: 'codex' as const,
    startSession(spec: AgentRunSpec, emit: (event: AgentEvent) => void, options: SessionOptions) {
      fixture.beforeStart?.(spec);
      const sessionId = `fixture-session-${fixture.sessions.length + 1}`;
      let open = true;
      let resolve!: (result: AgentRunResult) => void;
      let reject!: (error: Error) => void;
      const result = new Promise<AgentRunResult>((done, fail) => {
        resolve = done;
        reject = fail;
      });
      const close = () => { open = false; };
      const session: (typeof fixture.sessions)[number] = {
        spec,
        attempts: [],
        sent: [],
        refuse: fixture.refuseNext,
        startTurn: () => {
          emit({ type: 'session', sessionId });
          options.onUiEvent?.({ type: 'turn.started', turnId: sessionId });
        },
        finishTurn: (summary) => {
          emit({ type: 'text', text: summary });
          emit({ type: 'turn-end' });
        },
        failStartup: (error) => {
          close();
          reject(error);
        },
        settle: (summary = '') => {
          if (summary) session.finishTurn(summary);
          close();
          resolve({ text: summary, tokensUsed: 0, toolCalls: [] });
        },
      };
      fixture.refuseNext = undefined;
      fixture.sessions.push(session);
      return {
        get open() { return open; },
        result,
        end: close,
        interrupt: () => session.settle(),
        sendMessage(blocks: ContentBlock[]) {
          if (!open) return false;
          session.attempts.push(blocks);
          if (session.refuse?.(blocks)) return false;
          session.sent.push(blocks);
          return true;
        },
      };
    },
  }),
}));

vi.mock('../skills.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../skills.ts')>()),
  discoverSkills: vi.fn(),
}));

vi.mock('../skills-remote.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../skills-remote.ts')>()),
  getTeamSkillsCached: () => [],
  waitForTeamSkills: async () => [],
}));

vi.mock('../skills-provision.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../skills-provision.ts')>()),
  provisionSkills: vi.fn(),
}));

vi.mock('./pr-checkout.ts', async (importOriginal) => {
  const original = await importOriginal<typeof import('./pr-checkout.ts')>();
  return {
    ...original,
    pickPr: vi.fn(async (_cwd: string, text: string) => original.parsePrUrl(text)),
    checkoutPr: vi.fn(async ({ dir, pr }: Parameters<typeof original.checkoutPr>[0]) => ({
      checkedOut: true,
      head: 'a'.repeat(40),
      tree: join(dir, 'tree'),
      diffPath: join(dir, `pr-${pr.number}.diff`),
      metaPath: join(dir, `pr-${pr.number}.json`),
      problems: [],
    })),
  };
});

const humanSkill: Skill = {
  name: 'human-review-fixture',
  description: 'Review instructions requested by a human',
  body: 'HUMAN_SKILL_BODY',
  source: 'cezar',
  path: '.ai/cezar/skills/human-review-fixture.md',
};
const reportSkill: Skill = {
  ...humanSkill,
  name: 'report-review-fixture',
  body: 'REPORT_SKILL_BODY',
  path: '.ai/cezar/skills/report-review-fixture.md',
};
const work: WorkflowDef = {
  name: 'delivery-fixture',
  source: 'file',
  steps: [{ id: 'first', name: 'First', prompt: '{{task}}' }],
};
const twoSteps: WorkflowDef = {
  ...work,
  steps: [...work.steps, { id: 'second', name: 'Second', prompt: 'Next step' }],
};
const wait = { timeout: 12_000, interval: 20 };
const text = (value: string) => [{ type: 'text' as const, text: value }];
const sentText = (turns: ContentBlock[][]) =>
  turns.flat().flatMap((block) => block.type === 'text' ? [block.text] : []).join('\n');
const fifoMarkers = (value: string): string[] => value.match(/DEFERRED_[A-Z]+/g) ?? [];

describe('deferred delivery and queued report recovery', { timeout: 45_000 }, () => {
  let root: string;
  let dataDir: string;
  let semaphore: WorkspaceSemaphore;
  let store: RunStore;
  let manager: RunManager;
  let releasePreparation: (() => void) | undefined;
  let releaseCapacity: (() => void) | undefined;

  beforeEach(() => {
    vi.stubEnv('CEZ_DRY_RUN', '1');
    vi.stubEnv('CEZ_DISPATCH', '1');
    vi.stubEnv('CEZ_FOLLOWUPS', '0');
    vi.stubEnv('CEZ_AUTONAME', '0');
    vi.clearAllMocks();
    vi.mocked(discoverSkills).mockReset().mockResolvedValue([humanSkill, reportSkill]);
    vi.mocked(provisionSkills).mockReset().mockResolvedValue([]);
    fixture.sessions.length = 0;
    fixture.beforeStart = undefined;
    fixture.refuseNext = undefined;
    releasePreparation = undefined;
    releaseCapacity = undefined;
    root = realpathSync(mkdtempSync(join(tmpdir(), 'cez-delivery-restart-')));
    const git = (...args: string[]) => execFileSync('git', args, { cwd: root, timeout: 5_000 });
    git('init', '-q', '-b', 'main');
    git('-c', 'user.name=test', '-c', 'user.email=test@local', 'commit', '--allow-empty', '-qm', 'base');
    dataDir = join(root, '.ai/cezar');
    semaphore = new WorkspaceSemaphore({ initial: { maxParallel: 1 } });
    store = RunStore.open(dataDir);
    manager = new RunManager(store, root, { semaphore });
  });

  afterEach(async () => {
    fixture.beforeStart = undefined;
    releasePreparation?.();
    try {
      if (manager) await stopRuns(manager, store);
    } finally {
      releaseCapacity?.();
      store?.flush();
      try {
        await removeTempDir(root);
      } finally {
        vi.unstubAllEnvs();
      }
    }
  });

  function sessions(id: string) {
    return fixture.sessions.filter(({ spec }) => spec.cwd === store.getRun(id)?.worktreePath);
  }

  async function opened(id: string, count = 1) {
    await vi.waitFor(() => expect(sessions(id)).toHaveLength(count), wait);
    const session = sessions(id)[count - 1]!;
    session.startTurn();
    return session;
  }

  function transcript(id: string) {
    return store.readEvents(id).flatMap((event) => event.type === 'user-message' ? [String(event.text)] : []);
  }

  // The composer uses this delivery ladder, including input accepted before a session opens.
  function say(id: string, value: string) {
    const blocks = text(value);
    if (manager.sendMessage(id, blocks)) return 'live';
    if (manager.enqueueMessage(id, blocks)) return 'queued';
    return manager.deferMessage(id, blocks, { userReply: true }) ? 'deferred' : 'refused';
  }

  async function inactive(id: string) {
    await vi.waitFor(() => {
      const run = store.getRun(id);
      expect(manager.isActive(id), `task "${run?.task}" still ${run?.status} at ${run?.currentStepId}`).toBe(false);
    }, wait);
  }

  it('keeps the deferred suffix behind a refusal after asynchronous skill preparation', async () => {
    const { id } = manager.startRun(twoSteps, { task: 'Test deferred input', runner: 'codex' });
    const first = await opened(id);
    expect(say(id, 'DEFERRED_LIVE')).toBe('live');
    expect(fifoMarkers(sentText(first.sent))).toEqual(['DEFERRED_LIVE']);

    const middle = `/${humanSkill.name} DEFERRED_REFUSED`;
    const receipts: string[] = [];
    // The second workflow session is starting, so these enter the real deferred queue.
    fixture.beforeStart = () => {
      fixture.beforeStart = undefined;
      for (const message of ['DEFERRED_HEAD', middle, 'DEFERRED_TAIL']) receipts.push(say(id, message));
    };
    vi.mocked(provisionSkills).mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => { releasePreparation = resolve; });
      return [];
    });
    first.settle();
    const draining = await opened(id, 2);
    draining.refuse = (blocks) => fifoMarkers(sentText([blocks])).includes('DEFERRED_REFUSED');
    await vi.waitFor(() => expect(releasePreparation).toBeDefined(), wait);
    expect(receipts).toEqual(['deferred', 'deferred', 'deferred']);
    expect(fifoMarkers(sentText(draining.attempts))).toEqual(['DEFERRED_HEAD']);
    expect(say(id, 'DEFERRED_DURING')).not.toBe('refused');
    expect(fifoMarkers(sentText(draining.attempts))).toEqual(['DEFERRED_HEAD']);

    releasePreparation!();
    await vi.waitFor(() => expect(sentText(draining.attempts)).toContain('DEFERRED_REFUSED'), wait);
    expect(sentText(draining.attempts)).toContain(humanSkill.body);
    expect.soft(fifoMarkers(sentText(draining.attempts)), 'actual sends attempted before the retry').toEqual([
      'DEFERRED_HEAD', 'DEFERRED_REFUSED',
    ]);
    expect.soft(fifoMarkers(sentText(draining.sent)), 'accepted before the retry').toEqual(['DEFERRED_HEAD']);

    draining.settle();
    await vi.waitFor(() => expect(sessions(id).length === 3 || !manager.isActive(id)).toBe(true), wait);
    const retry = sessions(id)[2];
    if (retry) {
      retry.startTurn();
      const delivered = () => fifoMarkers([retry.spec.userPrompt, sentText(retry.sent)].join('\n'));
      await vi.waitFor(() => expect(delivered()).toContain('DEFERRED_DURING'), wait);
      expect(delivered()).toEqual(['DEFERRED_REFUSED', 'DEFERRED_TAIL', 'DEFERRED_DURING']);
      retry.settle();
      await inactive(id);
    }
    expect(fifoMarkers(transcript(id).join('\n'))).toEqual([
      'DEFERRED_LIVE', 'DEFERRED_HEAD', 'DEFERRED_REFUSED', 'DEFERRED_TAIL', 'DEFERRED_DURING',
    ]);
    expect(sessions(id), 'one new session receives the unaccepted suffix').toHaveLength(3);
  });

  it.each([
    { outcome: 'refusal', acceptsReplay: false },
    { outcome: 'acceptance', acceptsReplay: true },
  ])('accounts for unsent messages at restart after fallback replay $outcome', async ({ acceptsReplay }) => {
    manager.dispose();
    semaphore = new WorkspaceSemaphore({ initial: { maxParallel: 2 } });
    manager = new RunManager(store, root, { semaphore });
    const report = 'RESTART_SYNTHETIC_REPORT';
    const deferred = 'RESTART_DEFERRED_HUMAN_INPUT';
    const appended = 'RESTART_APPENDED_HUMAN_INPUT';
    const { id } = manager.startRun(work, { task: 'Test interrupted fallback replay', runner: 'codex' });
    store.updateRun(id, { dispatch: { rootRunId: id } });
    (await opened(id)).settle();
    await inactive(id);

    const child = manager.startRun(work, {
      task: 'Produce a report during resume',
      runner: 'codex',
      dispatch: { rootRunId: id, parentRunId: id },
    });
    const childSession = await opened(child.id);
    expect(manager.recordReport(child.id, {
      status: 'done', result: report, evidence: [], side_effects: [], errors: [], suggestions: [],
    })).toBe(true);

    const opening = 'Continue the interrupted task';
    expect(manager.continueRun(id, { text: opening })).toEqual({ ok: true });
    const resumed = await opened(id, 2);
    expect(resumed.spec.resume).toBe(true);
    childSession.settle();
    await inactive(child.id);
    expect(sentText(resumed.sent)).toContain(report);
    expect(store.getRun(id)?.dispatch?.pendingReports).toMatchObject([{ fromRunId: child.id }]);

    fixture.refuseNext = (blocks) => sentText([blocks]).includes(report);
    resumed.failStartup(new Error('no rollout found for thread fixture-parent'));
    // The provider has closed, but the fallback has not spawned yet.
    expect(say(id, deferred)).toBe('deferred');
    const marker = join(dataDir, 'runs', `${id}.deferred-messages`);
    expect(readFileSync(marker, 'utf8')).toBe('1');

    const fallback = await opened(id, 3);
    expect(fallback.spec.resume).toBe(false);
    expect(fallback.attempts).toHaveLength(1);
    expect(sentText(fallback.attempts)).toContain(report);
    expect(fallback.sent).toEqual([]);
    expect(say(id, appended)).toBe('deferred');
    expect(fallback.attempts).toHaveLength(1);
    expect(transcript(id)).toEqual([opening]);

    if (acceptsReplay) {
      fallback.refuse = undefined;
      fallback.finishTurn('Ready to receive the queued input.');
      await vi.waitFor(() => expect(transcript(id)).toEqual([opening, deferred, appended]), wait);
      expect(fallback.sent).toEqual([
        [expect.objectContaining({ text: expect.stringContaining(report) })],
        text(deferred),
        text(appended),
      ]);
      expect(existsSync(marker), 'successful replay clears the restart marker').toBe(false);
    } else {
      expect.soft(existsSync(marker) ? readFileSync(marker, 'utf8') : undefined, 'only the two unsent human inputs count').toBe('2');
      store.flush();
      for (const file of [join(dataDir, 'runs.json'), join(dataDir, 'runs', `${id}.ndjson`)]) {
        const persisted = readFileSync(file, 'utf8');
        expect(persisted).not.toContain(deferred);
        expect(persisted).not.toContain(appended);
      }
    }

    // Leave recovery capacity occupied so a new provider cannot consume anything during the check.
    releaseCapacity = semaphore.register({ busySlots: () => 2, pump: () => {}, oldestQueuedAt: () => null });
    const notices = () => store.readEvents(id).flatMap((event) =>
      event.type === 'lifecycle' && String(event.message).includes('sent while the session was closing could not be delivered')
        ? [event.message] : []);
    const expected = acceptsReplay ? []
      : ['2 messages sent while the session was closing could not be delivered — cezar restarted; send it again'];
    for (let restart = 1; restart <= 2; restart++) {
      store.flush();
      manager.dispose();
      // Disposal models the crash boundary. Settle the detached mock so it releases its lease.
      if (restart === 1) fallback.settle();
      store = RunStore.open(dataDir, { keepLive: true });
      manager = new RunManager(store, root, { semaphore });
      await manager.recover();
      expect.soft(notices(), `loss notices after restart ${restart}`).toEqual(expected);
      expect(existsSync(marker)).toBe(false);
    }
  });

  it.each(['new', 'edited'] as const)('restores the %s queued human review instruction separately from the child report after restart', async (kind) => {
    const pr = (number: number) => `https://github.com/fixture/delivery/pull/${number}`;
    const humanInput = `/${humanSkill.name} QUEUED_HUMAN_INPUT ${pr(37)}`;
    const originalSkill: Skill = {
      ...humanSkill,
      name: 'original-review-fixture',
      body: 'ORIGINAL_SKILL_BODY',
      path: '.ai/cezar/skills/original-review-fixture.md',
    };
    const originalInput = `/${originalSkill.name} ORIGINAL_QUEUED_INPUT ${pr(53)}`;
    const report = `SETTLED_CHILD_REPORT\n/${reportSkill.name} ${pr(98)}`;
    const { id } = manager.startRun(REVIEW_PR, { task: `Review ${pr(24)}`, runner: 'codex' });
    store.updateRun(id, { dispatch: { rootRunId: id } });
    for (const count of [1, 2, 3]) (await opened(id, count)).settle('Review complete.');
    (await opened(id, 4)).settle('Review complete.\n\nCEZ:VERDICT approve');
    await inactive(id);
    expect(store.getRun(id)?.status).toBe('done');
    expect(vi.mocked(checkoutPr).mock.calls.map(([input]) => input.pr.number)).toEqual([24]);
    const before = transcript(id);

    const original = { id: 'existing-queued-review', text: originalInput, createdAt: new Date().toISOString() };
    if (kind === 'edited') {
      // A completed review can still have input in its saved queue stack.
      store.updateRun(id, { queuedMessages: [original] });
      vi.mocked(discoverSkills).mockResolvedValue([humanSkill, reportSkill, originalSkill]);
    }
    const child = manager.startRun(work, {
      task: 'Run child fixture',
      runner: 'codex',
      dispatch: { rootRunId: id, parentRunId: id },
    });
    const childSession = await opened(child.id);
    expect(manager.recordReport(child.id, {
      status: 'done', result: report, evidence: [], side_effects: [], errors: [], suggestions: [],
    })).toBe(true);
    // Another project consumes the only slot before the child's settlement frees its own.
    releaseCapacity = semaphore.register({ busySlots: () => 1, pump: () => {}, oldestQueuedAt: () => null });
    childSession.settle();
    await inactive(child.id);
    await vi.waitFor(() => expect(store.getRun(id)?.status).toBe('queued'), wait);
    if (kind === 'edited') {
      expect(manager.editQueuedMessage(id, original.id, { text: humanInput })).toEqual({
        ...original,
        text: humanInput,
      });
    } else {
      expect(say(id, humanInput)).toBe('queued');
    }
    expect(sessions(id)).toHaveLength(4);

    store.flush();
    manager.dispose();
    store = RunStore.open(dataDir, { keepLive: true });
    manager = new RunManager(store, root, { semaphore });
    vi.mocked(checkoutPr).mockClear();
    vi.mocked(provisionSkills).mockClear();
    await manager.recover();
    expect(store.getRun(id)?.status).toBe('queued');
    expect(sessions(id)).toHaveLength(4);
    releaseCapacity();
    await semaphore.release();

    const recovered = await opened(id, 5);
    const delivered = () => [recovered.spec.userPrompt, sentText(recovered.sent)].join('\n');
    await vi.waitFor(() => {
      expect(delivered()).toContain(report);
      expect(delivered()).toContain('QUEUED_HUMAN_INPUT');
    }, wait);
    expect.soft(delivered().match(/SETTLED_CHILD_REPORT/g), 'child report deliveries').toEqual(['SETTLED_CHILD_REPORT']);
    expect.soft(delivered().match(/QUEUED_HUMAN_INPUT/g), 'human instruction deliveries').toEqual(['QUEUED_HUMAN_INPUT']);
    expect.soft(transcript(id), 'only the current human instruction creates a transcript row').toEqual([...before, humanInput]);
    expect.soft(provisionSkills, 'human skill provisioned in the task worktree')
      .toHaveBeenCalledWith(recovered.spec.cwd, [humanSkill], expect.any(Array));
    expect.soft(vi.mocked(provisionSkills).mock.calls.flatMap(([, wanted]) => wanted)).not.toContainEqual(reportSkill);
    expect.soft(delivered(), 'human slash skill expanded for the provider').toContain(humanSkill.body);
    expect.soft(delivered()).not.toContain(reportSkill.body);
    const checkouts = vi.mocked(checkoutPr).mock.calls.map(([input]) => input.pr.number);
    expect.soft(checkouts, 'human PR selected after recovery').toContain(37);
    expect.soft(checkouts, 'report URL never selected for checkout').not.toContain(98);
    if (kind === 'edited') {
      expect.soft(delivered()).not.toContain('ORIGINAL_QUEUED_INPUT');
      expect.soft(delivered()).not.toContain(originalSkill.body);
      expect.soft(vi.mocked(provisionSkills).mock.calls.flatMap(([, wanted]) => wanted)).not.toContainEqual(originalSkill);
      expect.soft(checkouts, 'superseded PR never selected for checkout').not.toContain(53);
    }

    recovered.settle();
    await inactive(id);
    expect(manager.continueRun(id, { text: 'Later ordinary user follow-up' })).toEqual({ ok: true });
    const later = await opened(id, 6);
    expect(later.spec.userPrompt).toContain('Later ordinary user follow-up');
    expect([later.spec.userPrompt, sentText(later.sent)].join('\n')).not.toContain('SETTLED_CHILD_REPORT');
  });
});
