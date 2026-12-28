import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentEvent, AgentRunResult, AgentRunSpec, AgentSession, ContentBlock, SessionOptions } from '../core/agent-runner.ts';
import { RunStore } from '../runs/store.ts';
import { provisionSkills } from '../skills-provision.ts';
import { discoverSkills, type Skill } from '../skills.ts';
import { removeTempDir, stopRuns } from '../test-fixtures/remove-temp-dir.testkit.ts';
import { checkoutPr } from './pr-checkout.ts';
import { RunManager } from './run.ts';
import type { WorkflowDef } from './types.ts';

type NativePrompt = 'question' | 'permission';
type Delivery = { text: string; userAuthored: boolean };
type SendOptions = NonNullable<Parameters<AgentSession['sendMessage']>[1]>;
type ReceiptAttempt = {
  delivery: Delivery;
  options: SendOptions | undefined;
};

const fixture = vi.hoisted(() => ({
  sessions: [] as {
    spec: AgentRunSpec;
    readonly open: boolean;
    sent: ContentBlock[][];
    attempts: Delivery[];
    deliveries: Delivery[];
    nativeReplies: Delivery[];
    nativeRefusals: Delivery[];
    pendingPosts: ReceiptAttempt[];
    openingDelivery?: Promise<boolean>;
    confirmOpening: (delivered: boolean) => void;
    confirmNextPost: () => void;
    readonly nativePrompt: NativePrompt | undefined;
    refuse: (content: ContentBlock[]) => boolean;
    startTurn: () => void;
    showActivity: () => void;
    completeTurn: () => void;
    requestNativeInput: (kind: NativePrompt) => void;
    failStartup: (error: Error) => void;
    closeOnDone: () => void;
    settle: () => void;
  }[],
  backend: 'codex' as 'codex' | 'opencode',
  beforeStart: undefined as ((spec: AgentRunSpec) => void) | undefined,
  promptOnStart: undefined as ((spec: AgentRunSpec) => NativePrompt | undefined) | undefined,
  refuseOnStart: undefined as ((spec: AgentRunSpec, content: ContentBlock[]) => boolean) | undefined,
}));

vi.mock('../core/runner-factory.ts', () => ({
  createRunner: () => ({
    backend: fixture.backend,
    startSession(spec: AgentRunSpec, emit: (event: AgentEvent) => void, options: SessionOptions) {
      fixture.beforeStart?.(spec);
      const refuseOnStart = fixture.refuseOnStart;
      let open = true;
      let resolve!: (value: AgentRunResult) => void;
      let reject!: (error: Error) => void;
      const result = new Promise<AgentRunResult>((done, fail) => {
        resolve = done;
        reject = fail;
      });
      let confirmOpening = (_delivered: boolean) => {};
      const openingDelivery = fixture.backend === 'opencode'
        ? new Promise<boolean>((done) => { confirmOpening = done; })
        : undefined;
      const pendingPosts: ReceiptAttempt[] = [];
      const end = () => {
        open = false;
        confirmOpening(false);
        for (const { options } of pendingPosts.splice(0)) options?.onDelivery?.(false);
      };
      const settle = () => {
        end();
        resolve({ text: '', tokensUsed: 0, toolCalls: [] });
      };
      let nativePrompt: NativePrompt | undefined;
      const session = {
        spec,
        get open() { return open; },
        sent: [] as ContentBlock[][],
        attempts: [] as Delivery[],
        deliveries: [] as Delivery[],
        nativeReplies: [] as Delivery[],
        nativeRefusals: [] as Delivery[],
        pendingPosts,
        openingDelivery,
        confirmOpening,
        confirmNextPost() {
          // Release only this POST's receipt. The turn's activity and end are separate signals.
          const post = pendingPosts.shift();
          if (!open || !post) throw new Error('No open follow-up POST to confirm');
          if (nativePrompt && (!post.delivery.userAuthored || post.options?.allowNativeReply === false)) {
            session.nativeRefusals.push(post.delivery);
            post.options?.onDelivery?.(false);
            return;
          }
          expect(nativePrompt).toBeUndefined();
          session.deliveries.push(post.delivery);
          post.options?.onDelivery?.(true);
        },
        get nativePrompt() { return nativePrompt; },
        refuse: (content: ContentBlock[]) => refuseOnStart?.(spec, content) ?? false,
        startTurn: () => options.onUiEvent?.({ type: 'turn.started', turnId: 'fixture-opening-turn' }),
        showActivity: () => {
          if (spec.sessionId) emit({ type: 'session', sessionId: spec.sessionId });
          emit({ type: 'text', text: workingText });
        },
        completeTurn: () => emit({ type: 'turn-end' }),
        requestNativeInput(kind: NativePrompt) {
          nativePrompt = kind;
          options.onUiEvent?.({
            type: 'ask.requested',
            requestId: `fixture-native-${kind}`,
            questions: [{
              header: kind === 'question' ? 'Choice' : 'Permission',
              question: kind === 'question' ? 'Which option should I use?' : 'May I proceed?',
              options: kind === 'question' ? [{ label: 'First' }, { label: 'Second' }] : [{ label: 'Allow' }, { label: 'Deny' }],
            }],
          });
        },
        failStartup: (error: Error) => {
          end();
          reject(error);
        },
        closeOnDone: () => {
          emit({ type: 'text', text: 'Finished.\nCEZ:DONE' });
          emit({ type: 'turn-end' });
          expect(open).toBe(false);
        },
        settle,
        result,
        end,
        interrupt: settle,
        sendMessage(content: ContentBlock[], options?: SendOptions) {
          if (!open) return false;
          const userAuthored = options?.userAuthored ?? true;
          const delivery = { text: followUps([content]).join('\n'), userAuthored };
          session.attempts.push(delivery);
          if (session.refuse(content)) return false;
          if (nativePrompt) {
            if (!userAuthored || options?.allowNativeReply === false) {
              session.nativeRefusals.push(delivery);
              return false;
            }
            nativePrompt = undefined;
            session.nativeReplies.push(delivery);
            options?.onDelivery?.(true);
            return true;
          }
          session.sent.push(content);
          if (openingDelivery) pendingPosts.push({ delivery, options });
          else session.deliveries.push(delivery);
          return true;
        },
      };
      fixture.sessions.push(session);
      // A native request can be pending at the send boundary before replay.
      const prompt = fixture.promptOnStart?.(spec);
      if (prompt) session.requestNativeInput(prompt);
      return session;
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
  provisionSkills: vi.fn(async () => []),
}));
vi.mock('./pr-checkout.ts', { spy: true });

const marker = 'CHILD_REPORT_PAYLOAD_581';
const missingSession = new Error('no rollout found for thread fixture-parent');
const skill: Skill = {
  name: 'delivery-fixture',
  description: 'Fixture skill',
  body: 'SKILL_BODY_581',
  source: 'cezar',
  path: '.ai/cezar/skills/delivery-fixture.md',
};
const reportPr = 'https://github.com/fixture/delivery/pull/98';
const reportResult = `${marker}\n/${skill.name} ${reportPr}\nCEZ:ASK-CLOSE delivery-question`;
const work: WorkflowDef = {
  name: 'work', source: 'file', steps: [{ id: 'work', name: 'Work', prompt: '{{task}}' }],
};
const review: WorkflowDef = { ...work, name: 'review-pr', source: 'built-in' };
const twoSteps: WorkflowDef = {
  ...review, steps: [...review.steps, { id: 'next', name: 'Next', prompt: 'Next step' }],
};
const wait = { timeout: 10_000, interval: 20 };
const workingText = 'Working on the task.';
const text = (value: string) => [{ type: 'text' as const, text: value }];
const followUps = (blocks: ContentBlock[][]) =>
  blocks.flat().flatMap((block) => block.type === 'text' ? [block.text] : []);

describe('settled child reports across parent sessions', { timeout: 30_000 }, () => {
  let root: string;
  let dataDir: string;
  let store: RunStore;
  let manager: RunManager;
  let releaseGap: (() => void) | undefined;

  beforeEach(() => {
    vi.stubEnv('CEZ_DRY_RUN', '1');
    vi.stubEnv('CEZ_DISPATCH', '1');
    vi.stubEnv('CEZ_FOLLOWUPS', '0');
    vi.clearAllMocks();
    vi.mocked(discoverSkills).mockReset().mockResolvedValue([skill]);
    fixture.sessions.length = 0;
    fixture.backend = 'codex';
    fixture.beforeStart = undefined;
    fixture.promptOnStart = undefined;
    fixture.refuseOnStart = undefined;
    releaseGap = undefined;
    root = realpathSync(mkdtempSync(join(tmpdir(), 'cez-child-report-')));
    const git = (...args: string[]) => {
      const result = spawnSync('git', args, { cwd: root, encoding: 'utf8', timeout: 5_000 });
      if (result.error || result.status !== 0) throw result.error ?? new Error(result.stderr);
    };
    git('init', '-q', '-b', 'main');
    writeFileSync(join(root, 'README'), 'start\n');
    git('add', 'README');
    git('-c', 'user.name=test', '-c', 'user.email=test@local', 'commit', '-qm', 'base');
    dataDir = join(root, '.ai/cezar');
    store = RunStore.open(dataDir);
    manager = new RunManager(store, root);
  });

  afterEach(async () => {
    fixture.beforeStart = undefined;
    fixture.promptOnStart = undefined;
    fixture.refuseOnStart = undefined;
    releaseGap?.();
    try {
      if (manager) await stopRuns(manager, store);
    } finally {
      store?.flush();
      await removeTempDir(root);
      vi.unstubAllEnvs();
    }
  });

  function sessions(id: string) {
    const cwd = store.getRun(id)?.worktreePath;
    return fixture.sessions.filter((session) => session.spec.cwd === cwd);
  }

  async function opening(id: string, count = 1) {
    await vi.waitFor(() => expect(sessions(id)).toHaveLength(count), wait);
    return sessions(id)[count - 1]!;
  }

  async function opened(id: string, count = 1) {
    const session = await opening(id, count);
    session.startTurn();
    if (session.openingDelivery) {
      session.confirmOpening(true);
      await session.openingDelivery;
    }
    session.showActivity();
    return session;
  }

  async function inactive(id: string) {
    await vi.waitFor(() => expect(manager.isActive(id)).toBe(false), wait);
  }

  async function parent(def: WorkflowDef = review) {
    const { id } = manager.startRun(def, { task: 'Review the changes', runner: fixture.backend });
    store.updateRun(id, { dispatch: { rootRunId: id } });
    await opened(id);
    return id;
  }

  async function child(parentId: string, result = reportResult, priorReports: string[] = []) {
    const { id } = manager.startRun(work, {
      task: 'Run child fixture',
      runner: fixture.backend,
      dispatch: { rootRunId: parentId, parentRunId: parentId },
    });
    const session = await opened(id);
    expect(manager.recordReport(id, {
      status: 'done', result, evidence: [], side_effects: [], errors: [], suggestions: [],
    })).toBe(true);
    expect(pending(parentId).map(({ fromRunId }) => fromRunId)).toEqual(priorReports);
    return { id, session };
  }

  async function settleChild(childRun: Awaited<ReturnType<typeof child>>, parentId: string) {
    childRun.session.settle();
    await inactive(childRun.id);
    expect(store.getRun(childRun.id)?.status).toBe('done');
    expect(store.readEvents(parentId).filter((event) =>
      event.type === 'note' && typeof event.message === 'string'
        && event.message.includes('report received from task') && event.message.includes(childRun.id),
    )).toHaveLength(1);
  }

  const pending = (id: string, source = store) => source.getRun(id)?.dispatch?.pendingReports ?? [];
  function deferredCount(id: string) {
    const file = join(dataDir, 'runs', `${id}.deferred-messages`);
    return existsSync(file) ? Number(readFileSync(file, 'utf8')) : 0;
  }

  function expectPendingOnDisk(parentId: string, childId: string) {
    store.flush();
    expect.soft(pending(parentId, RunStore.open(dataDir))).toMatchObject([
      { fromRunId: childId, report: { result: reportResult } },
    ]);
  }

  function recordQuestion(id: string) {
    const question = {
      requestId: 'delivery-question',
      cardId: 'delivery-question',
      askedAt: new Date().toISOString(),
      questions: [{
        header: 'Decision',
        question: 'Which option should we use?',
        options: [{ label: 'First' }, { label: 'Second' }],
      }],
    };
    store.recordTaskAsk(id, question);
    return question;
  }

  function assertNoReportSideEffects(id: string, userMessages: string[]) {
    expect.soft(provisionSkills).not.toHaveBeenCalled();
    expect.soft(vi.mocked(checkoutPr).mock.calls.map(([call]) => call.pr.number)).not.toContain(98);
    expect.soft(store.readEvents(id).flatMap((event) => event.type === 'user-message' ? [event.text] : [])).toEqual(userMessages);
    expect.soft(store.readEvents(id).filter((event) =>
      event.type === 'ask.closed' && (event.reason === 'answered' || event.reason === 'retracted'),
    )).toEqual([]);
  }

  function assertReportTurn(id: string, session: Awaited<ReturnType<typeof opened>>, userMessages: string[] = []) {
    const input = [session.spec.userPrompt, ...followUps(session.sent)].join('\n');
    expect.soft(input.match(new RegExp(marker, 'g')) ?? [], 'report copies across prompt and follow-ups').toHaveLength(1);
    expect.soft(input).toContain(reportResult);
    expect.soft(input).not.toContain(skill.body);
    assertNoReportSideEffects(id, userMessages);
    expect.soft(pending(id)).toEqual([]);
  }

  async function reopen(id: string, message: string) {
    const count = sessions(id).length;
    expect(manager.continueRun(id, { text: message })).toEqual({ ok: true });
    return opened(id, count + 1);
  }

  async function assertNoReplay(id: string, session: Awaited<ReturnType<typeof opened>>) {
    session.settle();
    await inactive(id);
    const next = await reopen(id, 'Later human follow-up');
    expect(next.spec.userPrompt).toContain('Later human follow-up');
    expect([next.spec.userPrompt, ...followUps(next.sent)].join('\n')).not.toContain(marker);
    expect(pending(id)).toEqual([]);
  }

  function expectSyntheticDelivery(session: Awaited<ReturnType<typeof opening>>) {
    expect(session.deliveries.filter(({ text }) => text.includes(marker))).toEqual([
      { text: expect.stringContaining(reportResult), userAuthored: false },
    ]);
  }

  async function answerNativePrompt(
    id: string,
    childId: string,
    session: Awaited<ReturnType<typeof opening>>,
    kind: NativePrompt,
    priorUserMessages: string[] = [],
  ) {
    const requestId = `fixture-native-${kind}`;
    const answer = kind === 'question' ? 'First' : 'Allow';
    expect.soft(session.nativeRefusals).toContainEqual({ text: expect.stringContaining(reportResult), userAuthored: false });
    expect.soft(session.nativeReplies, 'the child report must not consume the native prompt').toEqual([]);
    expect(session.nativePrompt).toBe(kind);
    expect(store.getRun(id)?.attentionRequest?.requestId).toBe(requestId);
    expectPendingOnDisk(id, childId);
    assertNoReportSideEffects(id, priorUserMessages);

    expect(manager.sendMessage(id, text(answer), { askRequestId: requestId })).toBe(true);
    await vi.waitFor(() => expect(session.nativeReplies).toEqual([{ text: answer, userAuthored: true }]), wait);
    expect(session.nativePrompt).toBeUndefined();
    session.showActivity();
    session.completeTurn();
    await vi.waitFor(() => expectSyntheticDelivery(session), wait);
    assertReportTurn(id, session, [...priorUserMessages, answer]);
    expect(session.nativeReplies).toEqual([{ text: answer, userAuthored: true }]);
    await assertNoReplay(id, session);
  }

  it('flushes a child report once when the next workflow step opens across a session gap', async () => {
    const id = await parent(twoSteps);
    const childRun = await child(id);
    const first = sessions(id)[0]!;
    // Hold the next step's input preparation after the previous session is gone.
    vi.mocked(discoverSkills).mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => { releaseGap = resolve; });
      return [skill];
    });
    first.settle();
    await vi.waitFor(() => expect(releaseGap).toBeDefined(), wait);
    expect(manager.isActive(id)).toBe(true);
    expect(sessions(id)).toEqual([first]);
    const question = recordQuestion(id);

    await settleChild(childRun, id);
    expect(first.sent).toEqual([]);
    expectPendingOnDisk(id, childRun.id);
    releaseGap!();
    const next = await opened(id, 2);
    expect.soft(store.getRun(id)?.asks).toEqual([question]);
    // A later composer message waits behind any asynchronous preparation of the deferred report.
    const followUp = 'Human follow-up in the second step';
    expect(manager.sendMessage(id, text(followUp))).toBe(true);
    await vi.waitFor(() => expect(followUps(next.sent)).toContain(followUp), wait);
    assertReportTurn(id, next, [followUp]);
    await assertNoReplay(id, next);
  });

  it.each(['closing', 'terminal'] as const)('auto-continues a %s parent with one system report', async (state) => {
    const id = await parent();
    const childRun = await child(id);
    const first = sessions(id)[0]!;
    if (state === 'closing') {
      first.closeOnDone();
    } else {
      first.settle();
      await inactive(id);
      expect(store.getRun(id)?.status).toBe('done');
    }
    const question = recordQuestion(id);

    await settleChild(childRun, id);
    if (state === 'closing') {
      expect(sessions(id)).toEqual([first]);
      expectPendingOnDisk(id, childRun.id);
      first.settle();
    }
    expect(first.sent).toEqual([]);
    const next = await opened(id, 2);
    assertReportTurn(id, next);
    const ask = store.getRun(id)?.asks?.find((candidate) => candidate.requestId === question.requestId);
    // Settling the parent may retire its question through the ordinary task-ended transition.
    expect.soft(ask).toBeDefined();
    expect.soft(ask?.stale).toBeUndefined();
    expect.soft([undefined, 'ended']).toContain(ask?.closed?.reason);
    await assertNoReplay(id, next);
  });

  it('keeps a refused live report on disk until the next session accepts it', async () => {
    const id = await parent(twoSteps);
    const childRun = await child(id);
    const first = sessions(id)[0]!;
    const refuse = vi.fn((content: ContentBlock[]) => followUps([content]).some((line) => line.includes(marker)));
    first.refuse = refuse;
    await settleChild(childRun, id);
    expect(refuse).toHaveReturnedWith(true);
    expect(first.sent).toEqual([]);
    expectPendingOnDisk(id, childRun.id);

    first.settle();
    const retry = await opened(id, 2);
    assertReportTurn(id, retry);
    await assertNoReplay(id, retry);
  });

  it('keeps a report on disk when the automatic continuation fails to launch', async () => {
    const id = await parent();
    const childRun = await child(id);
    sessions(id)[0]!.settle();
    await inactive(id);
    let attempted: AgentRunSpec | undefined;
    fixture.beforeStart = (spec) => {
      fixture.beforeStart = undefined;
      attempted = spec;
      throw new Error('fixture session startup failure');
    };
    await settleChild(childRun, id);
    await vi.waitFor(() => expect(attempted).toBeDefined(), wait);
    await inactive(id);
    expect(store.getRun(id)?.error).toContain('fixture session startup failure');
    expect(sessions(id)).toHaveLength(1);
    expectPendingOnDisk(id, childRun.id);

    const retry = await reopen(id, 'Retry after startup failure');
    assertReportTurn(id, retry, ['Retry after startup failure']);
    await assertNoReplay(id, retry);
  });

  it('keeps a report on disk when an open continuation fails before the provider starts a turn', async () => {
    const id = await parent();
    const childRun = await child(id);
    sessions(id)[0]!.settle();
    await inactive(id);

    await settleChild(childRun, id);
    const failed = await opening(id, 2);
    expect(failed.open).toBe(true);
    expect(failed.spec.userPrompt).toContain(reportResult);
    expectPendingOnDisk(id, childRun.id);
    failed.failStartup(new Error('fixture provider initialization failure'));
    await inactive(id);
    expect(store.getRun(id)?.error).toContain('fixture provider initialization failure');
    expectPendingOnDisk(id, childRun.id);
    assertNoReportSideEffects(id, []);

    const message = 'Retry after provider initialization failure';
    expect(manager.continueRun(id, { text: message })).toEqual({ ok: true });
    const retry = await opening(id, 3);
    expectPendingOnDisk(id, childRun.id);
    retry.startTurn();
    retry.showActivity();
    assertReportTurn(id, retry, [message]);
    await assertNoReplay(id, retry);
  });

  it.each(['accepts', 'rejects'] as const)('keeps the report across a dead resume when the fresh fallback %s', async (fallback) => {
    const id = await parent();
    const childRun = await child(id);
    const first = sessions(id)[0]!;
    first.settle();
    await inactive(id);

    await settleChild(childRun, id);
    const resumed = await opening(id, 2);
    expect(resumed.spec.resume).toBe(true);
    expect(resumed.spec.sessionId).toBe(first.spec.sessionId);
    expect(resumed.spec.userPrompt).toContain(reportResult);
    expectPendingOnDisk(id, childRun.id);
    resumed.startTurn();
    expectPendingOnDisk(id, childRun.id);
    resumed.failStartup(missingSession);

    const fresh = await opening(id, 3);
    expect(fresh.spec.resume).toBe(false);
    expect(fresh.spec.sessionId).not.toBe(resumed.spec.sessionId);
    expect.soft(fresh.spec.userPrompt).toContain(reportResult);
    expectPendingOnDisk(id, childRun.id);
    assertNoReportSideEffects(id, []);
    if (fallback === 'accepts') {
      fresh.startTurn();
      fresh.showActivity();
      assertReportTurn(id, fresh);
      await assertNoReplay(id, fresh);
    } else {
      fresh.failStartup(new Error('fixture fresh fallback failed to initialize'));
      await inactive(id);
      expect(store.getRun(id)?.error).toContain('fixture fresh fallback failed to initialize');
      expectPendingOnDisk(id, childRun.id);
      const message = 'Retry after the fresh fallback failed';
      const retry = await reopen(id, message);
      assertReportTurn(id, retry, [message]);
      await assertNoReplay(id, retry);
    }
  });

  it('acknowledges the opening report when a resumed turn shows actual activity', async () => {
    const id = await parent();
    const childRun = await child(id);
    sessions(id)[0]!.settle();
    await inactive(id);
    await settleChild(childRun, id);

    const resumed = await opening(id, 2);
    expect(resumed.spec.resume).toBe(true);
    expect(resumed.spec.userPrompt).toContain(reportResult);
    resumed.startTurn();
    expectPendingOnDisk(id, childRun.id);
    resumed.showActivity();
    assertReportTurn(id, resumed);
    await assertNoReplay(id, resumed);
  });

  it.each(['confirm before DONE', 'close before confirmation'] as const)(
    'delivers post-opening OpenCode inputs in FIFO order when they %s', async (outcome) => {
      fixture.backend = 'opencode';
      const id = await parent(work);
      const first = sessions(id)[0]!;
      first.settle();
      await inactive(id);
      const report = await child(id);
      const openingMessage = 'Resume the work';
      const human = { text: 'POST_OPENING_HUMAN_514', userAuthored: true };
      const synthetic = { text: expect.stringContaining(reportResult), userAuthored: false };

      expect(manager.continueRun(id, { text: openingMessage })).toEqual({ ok: true });
      const resumed = await opening(id, 2);
      expect(resumed.spec.resume).toBe(true);
      expect(resumed.spec.sessionId).toBe(first.spec.sessionId);
      resumed.startTurn();
      resumed.confirmOpening(true);
      await expect(resumed.openingDelivery).resolves.toBe(true);
      const stepId = store.getRun(id)?.currentStepId;
      resumed.showActivity();
      expect(store.readEvents(id)).toContainEqual(expect.objectContaining({ type: 'text', text: workingText, stepId }));
      expect(deferredCount(id)).toBe(0);
      expect(pending(id)).toEqual([]);
      expect(resumed.attempts).toEqual([]);

      // No turn-end signal has fired. An ordinary send can reach the runner mid-turn.
      expect(manager.sendMessage(id, text(human.text))).toBe(true);
      await vi.waitFor(() => expect(resumed.pendingPosts.map(({ delivery }) => delivery)).toEqual([human]), wait);
      await settleChild(report, id);
      expect.soft(resumed.attempts, 'the report waits behind the unconfirmed human input').toEqual([human]);
      expect.soft(resumed.pendingPosts[0]?.options).toMatchObject({
        userAuthored: true, allowNativeReply: false, onDelivery: expect.any(Function),
      });
      expect(resumed.deliveries).toEqual([]);
      expect.soft(deferredCount(id), 'local admission leaves the input held').toBe(1);
      expectPendingOnDisk(id, report.id);
      assertNoReportSideEffects(id, [openingMessage]);

      if (outcome === 'close before confirmation') {
        resumed.closeOnDone();
        expect(resumed.deliveries).toEqual([]);
        expect.soft(deferredCount(id), 'closing without a receipt leaves the input held').toBe(1);
        expectPendingOnDisk(id, report.id);
        expect(manager.continueRun(id)).toEqual({ ok: true });
        resumed.settle();

        const retry = await opening(id, 3);
        expect(retry.spec.userPrompt.match(new RegExp(human.text, 'g')) ?? []).toEqual([human.text]);
        expect(retry.spec.userPrompt).not.toContain(marker);
        expect(retry.pendingPosts).toEqual([]);
        expect(deferredCount(id)).toBe(1);
        assertNoReportSideEffects(id, [openingMessage]);
        retry.startTurn();
        retry.confirmOpening(true);
        await expect(retry.openingDelivery).resolves.toBe(true);
        retry.showActivity();
        retry.completeTurn();
        await vi.waitFor(() => expect(retry.pendingPosts.map(({ delivery }) => delivery)).toEqual([synthetic]), wait);
        expect(deferredCount(id)).toBe(0);
        expectPendingOnDisk(id, report.id);
        retry.confirmNextPost();
        expect(retry.deliveries).toEqual([synthetic]);
        expect(retry.attempts).toEqual([synthetic]);
        assertReportTurn(id, retry, [openingMessage, human.text]);
        await assertNoReplay(id, retry);
      } else {
        resumed.confirmNextPost();
        // A receipt can release the next input while the resumed turn is still active.
        await vi.waitFor(() => expect(resumed.pendingPosts.map(({ delivery }) => delivery)).toEqual([synthetic]), wait);
        expect(resumed.deliveries).toEqual([human]);
        expect(deferredCount(id)).toBe(0);
        expectPendingOnDisk(id, report.id);
        assertNoReportSideEffects(id, [openingMessage, human.text]);
        resumed.confirmNextPost();
        expect(resumed.deliveries).toEqual([human, synthetic]);
        expect(resumed.attempts).toEqual([human, synthetic]);
        assertReportTurn(id, resumed, [openingMessage, human.text]);
        resumed.closeOnDone();
        await assertNoReplay(id, resumed);
      }

      const next = sessions(id).at(-1)!;
      expect(next.spec.userPrompt).not.toContain(human.text);
      expect(next.attempts).toEqual([]);
      expect(deferredCount(id)).toBe(0);
      assertNoReportSideEffects(id, [openingMessage, human.text, 'Later human follow-up']);
    },
  );

  it.each(['question', 'permission'] as const)('holds a live child report while a native %s is pending', async (kind) => {
    const id = await parent(work);
    const session = sessions(id)[0]!;
    const childRun = await child(id);
    session.requestNativeInput(kind);

    await settleChild(childRun, id);
    await answerNativePrompt(id, childRun.id, session, kind);
  });

  it.each([
    { kind: 'question', older: 'Second', answer: 'First' },
    { kind: 'permission', older: 'Deny', answer: 'Allow' },
  ] as const)('delivers a fresh native $kind answer ahead of work held during automatic recovery', async ({ kind, older, answer }) => {
    fixture.backend = 'opencode';
    const id = await parent(work);
    const firstReport = await child(id);
    const laterResult = 'REPORT_DURING_NATIVE_RECOVERY';
    const pendingOnDisk = () => {
      store.flush();
      return pending(id, RunStore.open(dataDir)).map(({ fromRunId }) => fromRunId);
    };
    const requestId = `fixture-native-${kind}`;
    const first = sessions(id)[0]!;
    const olderInput = { text: older, userAuthored: true };
    const nativeReply = { text: answer, userAuthored: true };
    const lateDelivery = { text: expect.stringContaining(laterResult), userAuthored: false };

    first.closeOnDone();
    await settleChild(firstReport, id);
    expectPendingOnDisk(id, firstReport.id);
    first.settle();
    const wake = await opening(id, 2);
    expect(wake.spec.resume).toBe(true);
    expect(wake.spec.sessionId).toBe(first.spec.sessionId);
    expect(wake.spec.userPrompt).toContain(reportResult);
    expect(wake.spec.userPrompt).not.toContain(laterResult);
    wake.startTurn();
    const laterReport = await child(id, laterResult, [firstReport.id]);

    // Use the same admission ladder as the composer while the opening POST is held.
    const input = text(older);
    expect(Boolean(manager.sendMessage(id, input) || manager.enqueueMessage(id, input) || manager.deferMessage(id, input))).toBe(true);
    await settleChild(laterReport, id);
    expect(pendingOnDisk()).toEqual([firstReport.id, laterReport.id]);
    wake.confirmOpening(true);
    await wake.openingDelivery;
    expect(pendingOnDisk(), 'opening receipt without provider activity').toEqual([firstReport.id, laterReport.id]);

    wake.requestNativeInput(kind);
    expect(store.getRun(id)?.attentionRequest?.requestId).toBe(requestId);
    expect(pendingOnDisk(), 'proof acknowledges only the opening report').toEqual([laterReport.id]);
    expect(wake.nativeReplies).toEqual([]);
    expect(wake.deliveries).toEqual([]);
    assertNoReportSideEffects(id, []);

    expect(manager.sendMessage(id, text(answer), { askRequestId: requestId })).toBe(true);
    expect(wake.nativeReplies).toEqual([nativeReply]);
    expect(wake.nativePrompt).toBeUndefined();
    expect(wake.deliveries).toEqual([]);
    assertNoReportSideEffects(id, [answer]);
    wake.showActivity();
    wake.completeTurn();

    await vi.waitFor(() => expect(wake.pendingPosts[0]?.delivery).toEqual(olderInput), wait);
    expect.soft(wake.pendingPosts[0]?.options, 'queued human stays human but cannot answer a native card').toMatchObject({
      userAuthored: true, allowNativeReply: false, onDelivery: expect.any(Function),
    });
    wake.confirmNextPost();
    wake.showActivity();
    wake.completeTurn();
    await vi.waitFor(() => expect(wake.pendingPosts[0]?.delivery).toEqual(lateDelivery), wait);
    expect(wake.pendingPosts[0]?.options).toMatchObject({
      userAuthored: false, allowNativeReply: false, onDelivery: expect.any(Function),
    });
    expect(pendingOnDisk()).toEqual([laterReport.id]);
    wake.confirmNextPost();

    expect(wake.deliveries).toEqual([olderInput, lateDelivery]);
    expect(wake.nativeReplies).toEqual([nativeReply]);
    expect(pendingOnDisk()).toEqual([]);
    assertNoReportSideEffects(id, [answer, older]);
    await assertNoReplay(id, wake);
    const later = sessions(id).at(-1)!;
    expect(later.spec.userPrompt).not.toContain(laterResult);
    expect(later.pendingPosts).toEqual([]);
  });

  it.each(['ready', 'question', 'permission'] as const)('replays a synthetic report after a dead resume into a fresh session with %s input state', async (state) => {
    const id = await parent(work);
    const first = sessions(id)[0]!;
    const childRun = await child(id);
    first.settle();
    await inactive(id);

    const message = 'Human instruction that starts the resume';
    expect(manager.continueRun(id, { text: message })).toEqual({ ok: true });
    const resumed = await opening(id, 2);
    expect(resumed.spec.resume).toBe(true);
    resumed.startTurn();
    await settleChild(childRun, id);
    expect.soft(resumed.deliveries.filter(({ text }) => text.includes(marker))).toEqual([
      { text: expect.stringContaining(reportResult), userAuthored: false },
    ]);
    if (state !== 'ready') {
      fixture.promptOnStart = (spec) => !spec.resume && spec.cwd === first.spec.cwd ? state : undefined;
    }
    resumed.failStartup(missingSession);

    const fresh = await opening(id, 3);
    fixture.promptOnStart = undefined;
    expect(fresh.spec.resume).toBe(false);
    if (state === 'ready') {
      fresh.startTurn();
      fresh.showActivity();
      expectSyntheticDelivery(fresh);
      assertReportTurn(id, fresh, [message]);
      await assertNoReplay(id, fresh);
    } else {
      await answerNativePrompt(id, childRun.id, fresh, state, [message]);
    }
  });

  it('retries the mixed replay suffix in order after a fresh session refuses a regular user input', async () => {
    const id = await parent(work);
    const first = sessions(id)[0]!;
    const nextReport = 'SECOND_CHILD_REPORT_PAYLOAD_638';
    const firstChild = await child(id);
    first.settle();
    await inactive(id);
    const secondChild = await child(id, nextReport);

    const openingMessage = 'Human instruction that starts the resume';
    const head = 'First live input';
    const refused = 'Middle live input';
    const tail = 'Last live input';
    const human = (text: string) => ({ text, userAuthored: true });
    const synthetic = (text: string) => ({ text: expect.stringContaining(text), userAuthored: false });
    const expectedPrefix = [human(head), synthetic(reportResult)];
    const expectedSuffix = [human(refused), human(tail), synthetic(nextReport)];
    const expectedTranscript = [openingMessage, head, refused, tail];

    expect(manager.continueRun(id, { text: openingMessage })).toEqual({ ok: true });
    const resumed = await opening(id, 2);
    expect(resumed.spec.resume).toBe(true);
    resumed.startTurn();
    expect(manager.sendMessage(id, text(head))).toBe(true);
    await settleChild(firstChild, id);
    expect(manager.sendMessage(id, text(refused))).toBe(true);
    expect(manager.sendMessage(id, text(tail))).toBe(true);
    await settleChild(secondChild, id);
    expect(resumed.deliveries).toEqual([...expectedPrefix, ...expectedSuffix]);
    assertNoReportSideEffects(id, expectedTranscript);

    fixture.refuseOnStart = (spec, content) =>
      !spec.resume && spec.cwd === first.spec.cwd && followUps([content]).includes(refused);
    resumed.failStartup(missingSession);
    const fresh = await opening(id, 3);
    fixture.refuseOnStart = undefined;
    expect(fresh.spec.resume).toBe(false);
    await vi.waitFor(() => expect(fresh.attempts).toContainEqual(human(refused)), wait);
    expect.soft(fresh.attempts, 'the refusal stops all later sends').toEqual([...expectedPrefix, human(refused)]);
    expect.soft(fresh.deliveries, 'only the prefix was accepted').toEqual(expectedPrefix);
    fresh.startTurn();
    fresh.showActivity();
    fresh.settle();

    const retry = await opened(id, 4);
    await vi.waitFor(() => expect(retry.deliveries).toContainEqual(synthetic(nextReport)), wait);
    expect.soft(retry.attempts, 'retry starts with the refused item and preserves source and order').toEqual(expectedSuffix);
    expect.soft(retry.deliveries).toEqual(expectedSuffix);
    assertNoReportSideEffects(id, expectedTranscript);
    expect.soft([fresh.spec.userPrompt, retry.spec.userPrompt].join('\n')).not.toContain(nextReport);
    retry.settle();
    await inactive(id);
    const later = await reopen(id, 'Later human follow-up');
    expect(later.spec.userPrompt).not.toContain(nextReport);
    expect(later.deliveries).toEqual([]);
  });

  it('keeps a Continue during fallback shutdown behind the refused replay suffix', async () => {
    const id = await parent(work);
    const first = sessions(id)[0]!;
    const prefixChild = await child(id);
    first.settle();
    await inactive(id);
    const pendingReport = 'RECOVERY_PENDING_REPORT';
    const pendingChild = await child(id, pendingReport);

    const openingMessage = 'Human instruction that starts the resume';
    const prefix = 'RECOVERY_ACCEPTED_PREFIX';
    const refused = 'RECOVERY_INPUT_A';
    const continuation = 'RECOVERY_CONTINUE_B';
    const model = 'fixture-continue-model';
    const human = (text: string) => ({ text, userAuthored: true });
    const synthetic = (text: string) => ({ text: expect.stringContaining(text), userAuthored: false });
    const expectedPrefix = [human(prefix), synthetic(reportResult)];
    const transcript = [openingMessage, prefix, refused, continuation];
    const payloads = new RegExp([prefix, marker, refused, pendingReport, continuation].join('|'), 'g');

    expect(manager.continueRun(id, { text: openingMessage })).toEqual({ ok: true });
    const resumed = await opening(id, 2);
    expect(resumed.spec.resume).toBe(true);
    resumed.startTurn();
    expect(manager.sendMessage(id, text(prefix))).toBe(true);
    await settleChild(prefixChild, id);
    expect(manager.sendMessage(id, text(refused))).toBe(true);
    await settleChild(pendingChild, id);
    expect(resumed.deliveries).toEqual([...expectedPrefix, human(refused), synthetic(pendingReport)]);

    fixture.refuseOnStart = (spec, content) =>
      !spec.resume && spec.cwd === first.spec.cwd && followUps([content]).includes(refused);
    resumed.failStartup(missingSession);
    const fresh = await opened(id, 3);
    fixture.refuseOnStart = undefined;
    expect(fresh.spec.resume).toBe(false);
    expect(fresh.attempts).toEqual([...expectedPrefix, human(refused)]);
    expect(fresh.deliveries).toEqual(expectedPrefix);
    expect(fresh.spec.userPrompt.match(payloads) ?? []).toEqual([]);
    store.flush();
    expect(pending(id, RunStore.open(dataDir))).toMatchObject([
      { fromRunId: pendingChild.id, report: { result: pendingReport } },
    ]);

    // Close the fallback's first turn while its result is still unsettled.
    fresh.closeOnDone();
    expect(manager.isActive(id)).toBe(true);
    expect(manager.continueRun(id, { text: continuation, model })).toEqual({ ok: true });
    expect(sessions(id)).toHaveLength(3);
    fresh.settle();

    const recovery = await opened(id, 4);
    await vi.waitFor(() => expect(recovery.deliveries).toContainEqual(synthetic(pendingReport)), wait);
    expect.soft(recovery.spec.model).toBe(model);
    const inputs = [human(recovery.spec.userPrompt), ...recovery.deliveries];
    expect.soft(inputs.flatMap(({ text, userAuthored }) =>
      (text.match(payloads) ?? []).map((payload) => ({ text: payload, userAuthored })),
    ), 'opening prompt followed by live deliveries').toEqual([
      human(refused), { text: pendingReport, userAuthored: false }, human(continuation),
    ]);
    assertNoReportSideEffects(id, transcript);
    store.flush();
    expect.soft(pending(id, RunStore.open(dataDir))).toEqual([]);

    recovery.settle();
    await inactive(id);
    const later = await reopen(id, 'Later human follow-up');
    expect([later.spec.userPrompt, ...followUps(later.sent)].join('\n').match(payloads) ?? []).toEqual([]);
    expect(pending(id)).toEqual([]);
  });

  it('prepares an actual user follow-up that selects the same skill and PR', async () => {
    const id = await parent();
    const session = sessions(id)[0]!;
    const { requestId } = recordQuestion(id);
    const message = `/${skill.name} ${reportPr}`;
    expect(manager.sendMessage(id, text(message), { askRequestId: requestId })).toBe(true);
    await vi.waitFor(() => expect(followUps(session.sent).join('\n')).toContain(skill.body), wait);
    expect(provisionSkills).toHaveBeenCalledWith(session.spec.cwd, [skill], [skill]);
    expect(vi.mocked(checkoutPr).mock.calls.map(([call]) => call.pr.number)).toContain(98);
    expect(store.readEvents(id)).toContainEqual(expect.objectContaining({ type: 'user-message', text: message }));
    expect(store.readEvents(id)).toContainEqual(expect.objectContaining({ type: 'ask.closed', requestId, reason: 'answered' }));
  });
});
