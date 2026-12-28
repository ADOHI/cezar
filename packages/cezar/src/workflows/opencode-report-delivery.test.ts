import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DispatchPendingReport } from '@open-mercato/cezar-contract';
import { RunStore, type RunEvent } from '../runs/store.ts';
import { removeTempDir, stopRuns } from '../test-fixtures/remove-temp-dir.testkit.ts';
import { WorkspaceSemaphore } from '../workspace/semaphore.ts';
import { RunManager } from './run.ts';

const MODEL = 'mock/report-model';
const HOLD_INSTRUCTION = 'Close this fallback turn';
const RETRY_INSTRUCTION = 'Continue after the undelivered reports';
const LATER_INSTRUCTION = 'Check once more after delivery';
const REPORTS = ['REPORT_DELIVERY_FIRST', 'REPORT_DELIVERY_SECOND'];
const LATE_REPORT = 'REPORT_DELIVERY_LATE';
const WAKE_REPORT = 'REPORT_DELIVERY_WAKE';
const HUMAN_A = 'HUMAN_REPLAY_A';
const HUMAN_B = 'HUMAN_REPLAY_B';
const HUMAN_DURING_WAKE = 'HUMAN_DURING_WAKE';
const SEQUENCED_RECEIPT = 'hold-sequenced-receipt';
const FALLBACK_WAIT = 'hold-fallback-wait';
const GOAL_CLOSING = 'goal achieved — closing session';
const POLL = { timeout: 5_000, interval: 20 };
const STARTUP = { ...POLL, timeout: 8_000 };
const SHUTDOWN = { ...POLL, timeout: 3_500 };
const mockPath = fileURLToPath(new URL('./__fixtures__/mock-opencode-report-serve.mjs', import.meta.url));

type MockEvent = { instance: number } & (
  | { kind: 'boot'; pid: number }
  | { kind: 'reopen'; method: 'GET'; url: string; status: number }
  | { kind: 'reopen-response'; status: number }
  | { kind: 'create' | 'interrupt' | 'unexpected'; method: string; url: string }
  | { kind: 'prompt'; method: 'POST'; url: string; turn: number; text: string }
  | { kind: 'wait'; method: 'POST'; url: string; turn: number }
  | { kind: 'response'; turn: number; status: number }
  | { kind: 'dropped'; turn: number }
);

function reportMarkers(text: string): string[] {
  return text.match(/REPORT_DELIVERY_(?:FIRST|SECOND|LATE|WAKE)/g) ?? [];
}

function pendingReport(result: string): DispatchPendingReport {
  return {
    fromRunId: randomUUID(), title: 'Dispatch child', at: new Date().toISOString(),
    report: { status: 'done', result, evidence: [], side_effects: [], errors: [], suggestions: [] },
  };
}

describe('OpenCode dispatch report delivery over HTTP', () => {
  let root: string;
  let store: RunStore;
  let manager: RunManager;
  let started = false;

  function setup(plans: string[], idleTimeoutMinutes?: number): void {
    root = mkdtempSync(join(tmpdir(), 'cez-opencode-report-'));
    const git = (args: string[]) => execFileSync('git', args, { cwd: root, timeout: 5_000, stdio: 'pipe' });
    git(['init', '-q', '-b', 'main']);
    git(['-c', 'user.name=test', '-c', 'user.email=test@local', 'commit', '--allow-empty', '-qm', 'base']);
    writeFileSync(join(root, '.git', 'opencode-plan.json'), JSON.stringify(plans));
    const bin = join(root, '.git', 'mock-opencode-report-serve.mjs');
    writeFileSync(bin, readFileSync(mockPath));
    chmodSync(bin, 0o755);
    vi.stubEnv('CEZ_DRY_RUN', '0');
    vi.stubEnv('CEZ_DISPATCH', '1');
    vi.stubEnv('CEZ_OPENCODE_BIN', bin);
    store = RunStore.open(join(root, '.ai', 'cezar'));
    manager = new RunManager(store, root, {
      semaphore: new WorkspaceSemaphore({ initial: { maxParallel: 1, autoResumeOnUsageLimit: false, idleTimeoutMinutes } }),
    });
    started = true;
  }

  afterEach(async () => {
    try {
      if (started) {
        await stopRuns(manager, store, 5_000);
        store.flush();
      }
    } finally {
      started = false;
      vi.unstubAllEnvs();
      await removeTempDir(root);
    }
  }, 12_000);

  function start(reports: DispatchPendingReport[] = []): string {
    const run = manager.startRun({
      name: 'OpenCode report delivery', source: 'built-in',
      steps: [{ id: 'agent', runner: 'opencode', prompt: '{{task}}' }],
    }, { task: 'Start the dispatch parent', runner: 'opencode', model: MODEL, worktree: false, generateFollowups: false });
    store.updateRun(run.id, { dispatch: { rootRunId: run.id, pendingReports: reports } });
    return run.id;
  }

  function release(plan: string): void {
    writeFileSync(join(root, '.git', `opencode-release-${plan}`), '');
  }

  function events(instance?: number): MockEvent[] {
    const file = join(root, '.git', 'opencode-requests.ndjson');
    if (!existsSync(file)) return [];
    return readFileSync(file, 'utf8').split('\n').slice(0, -1)
      .map((line) => JSON.parse(line) as MockEvent)
      .filter((entry) => instance === undefined || entry.instance === instance);
  }

  function prompts(instance: number) {
    return events(instance).filter((event) => event.kind === 'prompt');
  }

  function receipts(instance: number) {
    return events(instance).filter((event) => event.kind === 'response').map(({ turn, status }) => ({ turn, status }));
  }

  function durableReports(runId: string): string[] {
    store.flush({ throwOnError: true });
    const run = store.listPersistedRuns().find(({ id }) => id === runId);
    return run?.dispatch?.pendingReports?.map((entry) => entry.report.result) ?? [];
  }

  function deliverReports(runId: string, results = REPORTS): void {
    for (const entry of results.map(pendingReport)) {
      store.createRun({ id: entry.fromRunId, title: entry.title, workflow: 'quick-task', task: 'child', steps: [] });
      store.updateRun(entry.fromRunId, {
        status: 'done', dispatch: { rootRunId: runId, parentRunId: runId, report: entry.report },
      });
      manager.notifyQuestionRetired(entry.fromRunId);
    }
  }

  function transcript(runId: string) {
    return store.readEvents(runId).filter((event) => event.type === 'user-message').map((event) => event.text);
  }

  function say(runId: string, text: string): 'sent' | 'queued' | 'deferred' | 'refused' {
    const content = [{ type: 'text' as const, text }];
    if (manager.sendMessage(runId, content)) return 'sent';
    if (manager.enqueueMessage(runId, content)) return 'queued';
    return manager.deferMessage(runId, content, { userReply: true }) ? 'deferred' : 'refused';
  }

  function deferredMarker(runId: string): string {
    return join(root, '.ai', 'cezar', 'runs', `${runId}.deferred-messages`);
  }

  function deferredCount(runId: string): number {
    const file = deferredMarker(runId);
    return existsSync(file) ? Number(readFileSync(file, 'utf8')) : 0;
  }

  function reportOnFirstClose(runId: string, humanFirst = false): void {
    const onEvent = ({ runId: eventRunId, event }: { runId: string; event: RunEvent }) => {
      if (eventRunId !== runId || event.type !== 'lifecycle' || event.message !== GOAL_CLOSING) return;
      store.off('event', onEvent);
      if (humanFirst) expect(say(runId, HUMAN_A)).not.toBe('refused');
      deliverReports(runId, [REPORTS[0]!]);
    };
    store.on('event', onEvent);
  }

  function recoveryPrompts() {
    return events().filter((event) => event.kind === 'prompt').filter(({ instance }) => instance > 1);
  }

  async function confirmPrompt({ instance, turn }: { instance: number; turn: number }): Promise<void> {
    expect(receipts(instance)).not.toContainEqual(expect.objectContaining({ turn }));
    release(`receipt-${instance}-${turn}`);
    await expect.poll(() => receipts(instance), POLL).toContainEqual({ turn, status: 200 });
  }

  async function promptOrInactive(runId: string, instance: number) {
    return vi.waitFor(() => {
      const prompt = prompts(instance)[0];
      if (prompt || !manager.isActive(runId)) return prompt;
      throw new Error(`Waiting for the opening prompt of instance ${instance}`);
    }, STARTUP);
  }

  async function verifyNoExtraWake(runId: string, sessionCap: number): Promise<void> {
    await expect.poll(() => manager.isActive(runId), POLL).toBe(false);
    const journal = events();
    await sleep(500);
    expect(manager.isActive(runId)).toBe(false);
    expect(events()).toEqual(journal);
    const run = store.getRun(runId);
    const trace = journal.map(({ instance, kind }) => `${instance}/${kind}`).join(' ');
    expect(run?.status, [run?.error, trace].filter(Boolean).join('\n')).toBe('done');
    expect(journal.filter(({ kind }) => kind === 'unexpected')).toEqual([]);
    const boots = journal.filter(({ kind }) => kind === 'boot');
    expect(boots.length).toBeLessThanOrEqual(sessionCap);
    for (const { instance } of boots) await exited(instance);
  }

  async function exited(instance: number): Promise<void> {
    const boot = events(instance).find((event) => event.kind === 'boot');
    expect(boot).toBeDefined();
    await vi.waitFor(() => {
      expect(() => process.kill(boot!.pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
    }, SHUTDOWN);
  }

  async function settled(runId: string, instance: number, ended: number): Promise<void> {
    await expect.poll(() => store.readEvents(runId).filter(({ type }) => type === 'session.ended').length, SHUTDOWN).toBe(ended);
    await exited(instance);
  }

  async function retryAndVerify(runId: string, instance: number, alreadyEnded: number, authored: string[]): Promise<void> {
    // A report wake can already have scheduled a continuation. Otherwise a
    // normal Continue is the next eligible session.
    await expect.poll(() => !manager.isActive(runId) || events(instance).some(({ kind }) => kind === 'boot'), STARTUP).toBe(true);
    if (!manager.isActive(runId)) {
      expect(manager.continueRun(runId, { text: RETRY_INSTRUCTION })).toEqual({ ok: true });
      authored.push(RETRY_INSTRUCTION);
    }
    await expect.poll(() => prompts(instance).length, STARTUP).toBe(1);
    expect.soft(prompts(instance).flatMap(({ text }) => reportMarkers(text)), 'retry request carries each report in FIFO order').toEqual(REPORTS);
    expect(receipts(instance)).toEqual([]);
    expect.soft(durableReports(runId), 'a request received without a response must leave reports durable').toEqual(REPORTS);
    release('hold-receipt');
    await settled(runId, instance, alreadyEnded + 1);
    expect(prompts(instance)).toHaveLength(1);
    expect(receipts(instance)).toEqual([{ turn: 1, status: 200 }]);
    expect(durableReports(runId)).toEqual([]);
    await expect.poll(() => manager.isActive(runId), POLL).toBe(false);

    expect(manager.continueRun(runId, { text: LATER_INSTRUCTION })).toEqual({ ok: true });
    await expect.poll(() => prompts(instance + 1).length, STARTUP).toBe(1);
    await settled(runId, instance + 1, alreadyEnded + 2);
    expect(prompts(instance + 1)).toHaveLength(1);
    expect(receipts(instance + 1)).toEqual([{ turn: 1, status: 200 }]);
    expect(reportMarkers(prompts(instance + 1)[0]!.text)).toEqual([]);
    expect(transcript(runId)).toEqual([...authored, LATER_INSTRUCTION]);
    expect(events().filter((event) => event.kind === 'unexpected')).toEqual([]);
  }

  it.each(['transient', 'permanent'])('recovers live HTTP 422 at idle timeout zero (%s)', async (scenario) => {
    setup(['live-422', ...Array<string>(scenario === 'permanent' ? 3 : 2).fill('retry-live-422')], 0);
    const runId = start();
    const runEvents = () => store.readEvents(runId);
    await expect.poll(() => store.getRun(runId)?.status, STARTUP).toBe('waiting');
    expect(runEvents()).toContainEqual(expect.objectContaining({
      type: 'session.started', backend: 'opencode',
    }));
    expect(runEvents().filter(({ type }) => type === 'turn.completed')).toHaveLength(1);
    const session = manager['active'].get(runId)?.session;
    expect(session?.open).toBe(true);
    expect(runEvents().filter(({ type }) => type === 'session.ended')).toEqual([]);
    expect(receipts(1)).toEqual([{ turn: 1, status: 200 }]);
    expect(prompts(1)[0]).toMatchObject({ method: 'POST', url: '/api/session/ses_reports_1/prompt', text: expect.stringContaining('Start the dispatch parent') });

    expect(say(runId, HUMAN_A)).toBe('sent');
    await expect.poll(() => prompts(1).slice(1).map(({ text }) => text), POLL).toEqual([HUMAN_A]);
    expect(deferredCount(runId)).toBe(1);
    expect(transcript(runId)).toEqual([]);

    // Submit B through the same ladder the server uses, on the runner-confirmed
    // refusal and before the old session can finish tearing down.
    const observeRefusal = vi.fn(() => ({
      session: manager['active'].get(runId)?.session,
      rejected: say(runId, HUMAN_B) === 'refused',
      deferred: deferredCount(runId),
      transcript: transcript(runId),
      pending: manager['resumeReplay'].get(runId)?.map((item) => 'input' in item ? item.input : item.options),
    }));
    const onEvent = ({ runId: eventRunId, event }: { runId: string; event: RunEvent }) => {
      if (eventRunId !== runId || (event.type !== 'note' && event.type !== 'error') || typeof event.message !== 'string' ||
        !event.message.includes('422') || !event.message.includes('Live human prompt rejected by fixture')) return;
      store.off('event', onEvent);
      observeRefusal();
    };
    store.on('event', onEvent);
    release('refuse-live-a');
    await expect.poll(() => observeRefusal.mock.calls.length, POLL).toBe(1);
    const observed = observeRefusal.mock.results[0]?.value;
    expect(observed?.session).toBe(session);
    expect(observed).toMatchObject({
      rejected: false, deferred: 2, transcript: [],
      pending: [[{ type: 'text', text: HUMAN_A }], [{ type: 'text', text: HUMAN_B }]],
    });
    expect(receipts(1)).toEqual([{ turn: 1, status: 200 }, { turn: 2, status: 422 }]);
    expect(prompts(1).slice(1).map(({ text }) => text)).toEqual([HUMAN_A]);

    const pendingEvidence = () => ({
      originalOpen: session?.open,
      sameSession: manager['active'].get(runId)?.session === session,
      blockedByReplayRefused: manager['active'].get(runId)?.replayRefused === session,
      status: store.getRun(runId)?.status,
      error: store.getRun(runId)?.error,
      trace: events().map(({ instance, kind }) => `${instance}/${kind}`),
      receipts: receipts(1),
      prompts: prompts(1).map(({ text }) => text.includes('Start the dispatch parent') ? 'Start the dispatch parent' : text),
      userRows: transcript(runId), deferred: deferredCount(runId),
      notice: runEvents().filter((event) => (event.type === 'note' || event.type === 'error') &&
        typeof event.message === 'string' && event.message.includes('Live human prompt rejected by fixture')).map(({ message }) => message),
    });
    if (scenario === 'transient') release('lift-live-422');
    try {
      await expect.poll(() => prompts(2).length, STARTUP).toBe(1);
    } catch (err) {
      console.error('Live HTTP 422 recovery evidence', JSON.stringify(pendingEvidence()));
      throw err;
    }
    await settled(runId, 1, 1);
    expect(runEvents()).toContainEqual(expect.objectContaining({
      type: 'error', message: expect.stringContaining('OpenCode did not deliver the queued user input'),
    }));
    expect(prompts(2)[0]!.text).toContain(HUMAN_A);
    expect(prompts(2)[0]!.text).not.toContain(HUMAN_B);
    expect(receipts(2)).toEqual([]);
    expect(deferredCount(runId)).toBe(2);
    expect(transcript(runId)).toEqual([]);
    release('receipt-2-1');
    await settled(runId, 2, 2);

    if (scenario === 'permanent') {
      await expect.poll(() => manager.isActive(runId), POLL).toBe(false);
      expect(store.getRun(runId)?.status).toBe('failed');
      expect(receipts(2)).toEqual([{ turn: 1, status: 422 }]);
      expect(deferredCount(runId)).toBe(2);
      expect(transcript(runId)).toEqual([]);
      expect(runEvents()).toContainEqual(expect.objectContaining({
        type: 'lifecycle', message: expect.stringContaining('still pending for the next Continue'),
      }));
      await sleep(500);
      expect(events(3)).toEqual([]);
      // The notice names a working recovery action. Retry without retyping A or B.
      release('lift-live-422');
      expect(manager.continueRun(runId)).toEqual({ ok: true });
      await expect.poll(() => prompts(3).length, STARTUP).toBe(1);
      await confirmPrompt(prompts(3)[0]!);
      await settled(runId, 3, 3);
    } else {
      expect(receipts(2)).toEqual([{ turn: 1, status: 200 }]);
    }

    const last = scenario === 'permanent' ? 4 : 3;
    await expect.poll(() => prompts(last).length, STARTUP).toBe(1);
    await confirmPrompt(prompts(last)[0]!);
    await settled(runId, last, last);
    await verifyNoExtraWake(runId, last);
    const successfulInputs = events().flatMap((event) => event.kind === 'prompt' &&
      receipts(event.instance).some(({ turn, status }) => turn === event.turn && status === 200)
      ? event.text.match(/HUMAN_REPLAY_[AB]/g) ?? [] : []);
    expect(successfulInputs).toEqual([HUMAN_A, HUMAN_B]);
    expect(runEvents().filter(({ type }) => type === 'user-message')).toMatchObject([
      { type: 'user-message', text: HUMAN_A }, { type: 'user-message', text: HUMAN_B },
    ]);
    expect(existsSync(deferredMarker(runId))).toBe(false);
  }, 35_000);

  it('keeps opening reports durable when its first prompt POST loses the connection', async () => {
    setup(['drop-first', 'hold-receipt', 'done']);
    const runId = start(REPORTS.map(pendingReport));
    await expect.poll(() => prompts(1).length, STARTUP).toBe(1);
    expect(prompts(1)[0]).toMatchObject({ method: 'POST', url: '/api/session/ses_reports_1/prompt' });
    expect(reportMarkers(prompts(1)[0]!.text)).toEqual(REPORTS);
    expect(store.readEvents(runId).some(({ type }) => type === 'turn.started')).toBe(true);
    expect(receipts(1)).toEqual([]);
    expect.soft(durableReports(runId), 'local turn.started does not acknowledge the first POST').toEqual(REPORTS);

    release('drop-first');
    await settled(runId, 1, 1);
    expect(events(1).filter((event) => event.kind === 'dropped')).toMatchObject([{ turn: 1 }]);
    expect(receipts(1)).toEqual([]);
    expect(store.getRun(runId)?.status).toBe('failed');
    expect.soft(durableReports(runId), 'both reports survive the failed HTTP transport').toEqual(REPORTS);
    expect(transcript(runId)).toEqual([]);
    await retryAndVerify(runId, 2, 1, []);
  }, 30_000);

  it('keeps live reports queued in a fresh fallback when its first CEZ:DONE closes before they can POST', async () => {
    setup(['done', 'missing', 'hold-create', 'hold-receipt', 'done']);
    const runId = start();
    await expect.poll(() => prompts(1).length, STARTUP).toBe(1);
    await settled(runId, 1, 1);
    await expect.poll(() => manager.isActive(runId), POLL).toBe(false);
    expect(manager.continueRun(runId, { text: HOLD_INSTRUCTION })).toEqual({ ok: true });
    await expect.poll(() => events(3).some(({ kind }) => kind === 'create'), STARTUP).toBe(true);
    expect(events(2).find(({ kind }) => kind === 'reopen')).toMatchObject({
      method: 'GET', url: '/api/session/ses_reports_1', status: 404,
    });
    expect(prompts(2)).toEqual([]);
    expect(prompts(3)).toEqual([]);

    deliverReports(runId);
    expect.soft(durableReports(runId), 'local send admission during fallback startup leaves both reports durable').toEqual(REPORTS);
    expect(transcript(runId)).toEqual([HOLD_INSTRUCTION]);

    release('hold-create');
    await settled(runId, 3, 2);
    expect(prompts(3)).toMatchObject([{ method: 'POST', url: '/api/session/ses_reports_3/prompt', turn: 1 }]);
    expect(prompts(3)[0]!.text).toContain(HOLD_INSTRUCTION);
    expect(reportMarkers(prompts(3)[0]!.text)).toEqual([]);
    expect(receipts(3)).toEqual([{ turn: 1, status: 200 }]);
    expect(store.readEvents(runId)).toContainEqual(expect.objectContaining({ type: 'lifecycle', message: 'goal achieved — closing session' }));
    expect.soft(durableReports(runId), 'both never-posted reports survive prompt-driven shutdown').toEqual(REPORTS);
    await retryAndVerify(runId, 4, 2, [HOLD_INSTRUCTION]);
  }, 30_000);

  it('delivers pre-404 human input and report before a Continue accepted during fallback close', async () => {
    setup(['done', 'hold-missing', 'hold-fallback-receipt', 'done', 'done', 'done']);
    const runId = start();
    await expect.poll(() => prompts(1).length, STARTUP).toBe(1);
    await settled(runId, 1, 1);
    await expect.poll(() => manager.isActive(runId), POLL).toBe(false);
    expect(manager.continueRun(runId, { text: HOLD_INSTRUCTION })).toEqual({ ok: true });
    await expect.poll(() => events(2).find(({ kind }) => kind === 'reopen'), STARTUP).toMatchObject({
      method: 'GET', url: '/api/session/ses_reports_1', status: 404,
    });

    expect(manager.sendMessage(runId, [{ type: 'text', text: HUMAN_A }])).toBe(true);
    deliverReports(runId, [REPORTS[0]!]);
    expect(durableReports(runId)).toEqual([REPORTS[0]]);
    expect(events(2).filter(({ kind }) => kind === 'reopen-response')).toEqual([]);
    expect(prompts(2)).toEqual([]);
    // The held reopen has not posted A. Until a receipt arrives it is queued.
    expect(transcript(runId)).toEqual([HOLD_INSTRUCTION]);
    expect(deferredCount(runId)).toBe(1);

    const continueDuringClose = vi.fn(() => manager.continueRun(runId, { text: HUMAN_B }));
    const onEvent = ({ runId: eventRunId, event }: { runId: string; event: RunEvent }) => {
      if (eventRunId !== runId || event.type !== 'lifecycle' || event.message !== GOAL_CLOSING) return;
      store.off('event', onEvent);
      continueDuringClose();
    };
    store.on('event', onEvent);
    release('hold-missing');
    await expect.poll(() => prompts(3).length, STARTUP).toBe(1);
    expect(events(2).filter(({ kind }) => kind === 'reopen-response')).toMatchObject([{ status: 404 }]);
    await exited(2);
    expect(receipts(3)).toEqual([]);
    expect(durableReports(runId)).toEqual([REPORTS[0]]);
    release('hold-fallback-receipt');
    await settled(runId, 3, 2);
    expect(continueDuringClose).toHaveBeenCalledOnce();
    expect(continueDuringClose).toHaveReturnedWith({ ok: true });

    const wireOrder = () => events().flatMap((event) =>
      event.kind === 'prompt' ? event.text.match(/HUMAN_REPLAY_[AB]|REPORT_DELIVERY_FIRST/g) ?? [] : []);
    await expect.poll(wireOrder, {
      ...STARTUP, message: 'prompt POST payloads must carry human A, the report, then human B once each',
    }).toEqual([HUMAN_A, REPORTS[0], HUMAN_B]);
    await expect.poll(() => manager.isActive(runId), POLL).toBe(false);
    await sleep(500);
    expect(wireOrder()).toEqual([HUMAN_A, REPORTS[0], HUMAN_B]);
    expect(durableReports(runId)).toEqual([]);
    expect(deferredCount(runId)).toBe(0);
    expect(transcript(runId)).toEqual([HOLD_INSTRUCTION, HUMAN_A, HUMAN_B]);
    expect(store.readEvents(runId).filter((event) => event.type === 'note' && String(event.message).startsWith('report received from task')))
      .toHaveLength(1);
    expect(store.getRun(runId)?.status).toBe('done');
    expect(events().filter(({ kind }) => kind === 'unexpected')).toEqual([]);
    const boots = events().filter(({ kind }) => kind === 'boot');
    expect(boots.length).toBeLessThanOrEqual(6);
    for (const { instance } of boots.filter(({ instance }) => instance >= 3)) {
      expect(receipts(instance)).toEqual([{ turn: 1, status: 200 }]);
      await exited(instance);
    }
  }, 30_000);

  it.each([
    { arrival: 'report then report', order: REPORTS },
    { arrival: 'human then report then report', order: [HUMAN_A, ...REPORTS] },
    { arrival: 'report then human then report', order: [REPORTS[0]!, HUMAN_A, REPORTS[1]!] },
  ])('automatic wake 404 keeps FIFO for $arrival', async ({ order }) => {
    // One original session, one failed reopen, and up to one fresh or reopened
    // session per input. Allow one marker-free fallback prompt before delivery.
    const promptCap = order.length + 1;
    const sessionCap = 2 + promptCap;
    setup(['done', 'hold-missing', ...Array<string>(promptCap).fill(SEQUENCED_RECEIPT)]);
    const runId = start();
    reportOnFirstClose(runId, order[0] === HUMAN_A);
    await expect.poll(() => events(2).find(({ kind }) => kind === 'reopen'), STARTUP).toMatchObject({
      method: 'GET', url: '/api/session/ses_reports_1', status: 404,
    });
    expect(receipts(1)).toEqual([{ turn: 1, status: 200 }]);
    expect(durableReports(runId)).toEqual([REPORTS[0]]);
    if (order[1] === HUMAN_A) expect(say(runId, HUMAN_A)).not.toBe('refused');
    deliverReports(runId, [REPORTS[1]!]);
    expect(durableReports(runId)).toEqual(REPORTS);
    expect(events(2).filter(({ kind }) => kind === 'reopen-response')).toEqual([]);
    expect(recoveryPrompts()).toEqual([]);
    release('hold-missing');
    await exited(2);
    expect(events(2).filter(({ kind }) => kind === 'reopen-response')).toMatchObject([{ status: 404 }]);

    const confirmed = new Set<string>();
    for (let index = 0; index < promptCap; index++) {
      const prompt = await vi.waitFor(() => {
        const next = recoveryPrompts()[index];
        if (next || !manager.isActive(runId)) return next;
        throw new Error(`Waiting for recovery prompt ${index + 1}`);
      }, STARTUP);
      if (!prompt) break;
      expect(prompt.method).toBe('POST');
      expect.soft(durableReports(runId), `pending reports before POST ${prompt.instance}/${prompt.turn} gets 2xx`)
        .toEqual(REPORTS.filter((report) => !confirmed.has(report)));
      await confirmPrompt(prompt);
      for (const marker of reportMarkers(prompt.text)) confirmed.add(marker);
    }

    await verifyNoExtraWake(runId, sessionCap);
    const wire = recoveryPrompts();
    expect(wire.length).toBeLessThanOrEqual(promptCap);
    expect.soft(wire.flatMap(({ text }) => text.match(/HUMAN_REPLAY_A|REPORT_DELIVERY_(?:FIRST|SECOND)/g) ?? []),
      'HTTP prompt payloads must carry every accepted input once in arrival order').toEqual(order);
    expect(durableReports(runId)).toEqual([]);
    expect(transcript(runId)).toEqual(order.filter((item) => item === HUMAN_A));
    expect(store.readEvents(runId).filter((event) => event.type === 'note' && String(event.message).startsWith('report received from task')))
      .toHaveLength(2);
  }, 30_000);

  it('retransmits a human say accepted during an ordinary automatic wake opening POST', async () => {
    setup(['done', SEQUENCED_RECEIPT, SEQUENCED_RECEIPT]);
    const runId = start();
    reportOnFirstClose(runId);
    await expect.poll(() => prompts(2).length, STARTUP).toBe(1);
    expect(events(2).filter(({ kind }) => kind === 'reopen-response')).toMatchObject([{ status: 200 }]);
    expect(reportMarkers(prompts(2)[0]!.text)).toEqual([REPORTS[0]]);
    expect(receipts(2)).toEqual([]);
    expect(durableReports(runId)).toEqual([REPORTS[0]]);
    expect(transcript(runId)).toEqual([]);

    const admission = say(runId, HUMAN_DURING_WAKE);
    expect(admission).not.toBe('refused');
    expect.soft(deferredCount(runId), `human pending marker after say via ${admission}, before POST receipt`).toBe(1);
    expect(durableReports(runId)).toEqual([REPORTS[0]]);
    expect(recoveryPrompts()).toHaveLength(1);
    await confirmPrompt(prompts(2)[0]!);
    await settled(runId, 2, 2);

    const retry = await vi.waitFor(() => {
      const next = prompts(3)[0];
      if (next || !manager.isActive(runId)) return next;
      throw new Error('Waiting for the human-only retransmission');
    }, STARTUP);
    if (retry) {
      expect.soft(deferredCount(runId), 'human pending marker before retransmission receipt').toBe(1);
      expect(durableReports(runId)).toEqual([]);
      await confirmPrompt(retry);
      await settled(runId, 3, 3);
    }
    await verifyNoExtraWake(runId, 3);
    const timeline = store.readEvents(runId);
    const undelivered = timeline.filter((event) => event.type === 'lifecycle' &&
      /could not be delivered|still pending for the next Continue/.test(String(event.message)));
    const wire = recoveryPrompts().flatMap(({ text }) =>
      text.match(/HUMAN_DURING_WAKE|REPORT_DELIVERY_(?:FIRST|SECOND)/g) ?? []);
    expect.soft(wire.includes(HUMAN_DURING_WAKE) || undelivered.length > 0,
      `say returned ${admission}; accepted human input needs a prompt POST or an explicit undelivered notice`).toBe(true);
    expect.soft(wire, 'the healthy successor must POST the human input once after the opening report').toEqual([REPORTS[0], HUMAN_DURING_WAKE]);
    expect(undelivered).toEqual([]);
    expect(durableReports(runId)).toEqual([]);
    expect(deferredCount(runId)).toBe(0);
    expect(transcript(runId)).toEqual([HUMAN_DURING_WAKE]);
    const reportNote = timeline.findIndex((event) => event.type === 'note' && String(event.message).startsWith('report received from task'));
    expect(reportNote).toBeGreaterThan(-1);
    expect(timeline.findIndex((event) => event.type === 'user-message')).toBeGreaterThan(reportNote);
    expect(recoveryPrompts().map(({ instance, turn }) => ({ instance, turn }))).toEqual([
      { instance: 2, turn: 1 }, { instance: 3, turn: 1 },
    ]);
  }, 30_000);

  it('replays a say accepted after the fresh fallback opening receipt and before its first CEZ:DONE', async () => {
    const report = REPORTS[0]!;
    setup(['done', 'hold-missing', FALLBACK_WAIT, SEQUENCED_RECEIPT]);
    const runId = start();
    await expect.poll(() => prompts(1).length, STARTUP).toBe(1);
    await settled(runId, 1, 1);
    await expect.poll(() => manager.isActive(runId), POLL).toBe(false);
    expect(manager.continueRun(runId, { text: HOLD_INSTRUCTION })).toEqual({ ok: true });
    await expect.poll(() => events(2).find(({ kind }) => kind === 'reopen'), STARTUP).toMatchObject({
      method: 'GET', url: '/api/session/ses_reports_1', status: 404,
    });
    deliverReports(runId, [report]);
    release('hold-missing');
    await expect.poll(() => prompts(3), STARTUP).toMatchObject([
      { method: 'POST', url: '/api/session/ses_reports_3/prompt', turn: 1 },
    ]);
    expect(events(2).filter(({ kind }) => kind === 'reopen-response')).toMatchObject([{ status: 404 }]);
    await exited(2);
    expect(reportMarkers(prompts(3)[0]!.text)).toEqual([report]);
    expect(receipts(3)).toEqual([]);
    expect(durableReports(runId)).toEqual([report]);

    release('receipt-3-1');
    // Prove the manager consumed the receipt and released the prefix while the
    // runner is still in its opening turn. A server-side response log cannot prove this.
    await expect.poll(() => ({
      wait: events(3).find(({ kind }) => kind === 'wait'),
      reports: durableReports(runId),
      queued: manager['resumeReplay'].get(runId)?.length ?? 0,
      opening: manager['active'].get(runId)?.openingReplay !== undefined,
      pendingUsers: deferredCount(runId),
    }), POLL).toEqual({
      wait: { instance: 3, kind: 'wait', method: 'POST', url: '/api/experimental/session/ses_reports_3/wait', turn: 1 },
      reports: [], queued: 0, opening: false, pendingUsers: 0,
    });
    expect(manager['active'].get(runId)?.session?.open).toBe(true);
    expect(store.readEvents(runId).filter(({ type }) => type === 'session.ended')).toHaveLength(1);
    expect(transcript(runId)).toEqual([HOLD_INSTRUCTION]);

    const admission = say(runId, HUMAN_A);
    expect(admission).not.toBe('refused');
    expect.soft(deferredCount(runId), `pending say after admission via ${admission}`).toBe(1);
    expect.soft(transcript(runId)).toEqual([HOLD_INSTRUCTION]);
    release(FALLBACK_WAIT);
    await settled(runId, 3, 2);

    const successor = await promptOrInactive(runId, 4);
    if (successor) {
      expect.soft(deferredCount(runId), 'say remains pending until the successor POST is acknowledged').toBe(1);
      expect(transcript(runId)).toEqual([HOLD_INSTRUCTION]);
      await confirmPrompt(successor);
      await expect.poll(() => existsSync(deferredMarker(runId)), POLL).toBe(false);
      await settled(runId, 4, 3);
    }
    await verifyNoExtraWake(runId, 4);
    expect.soft(recoveryPrompts().map(({ instance, turn, text }) => ({
      instance, turn, inputs: text.match(/REPORT_DELIVERY_FIRST|HUMAN_REPLAY_A/g) ?? [],
    }))).toEqual([
      { instance: 3, turn: 1, inputs: [report] },
      { instance: 4, turn: 1, inputs: [HUMAN_A] },
    ]);
    expect(durableReports(runId)).toEqual([]);
    expect(existsSync(deferredMarker(runId))).toBe(false);
    expect(transcript(runId)).toEqual([HOLD_INSTRUCTION, HUMAN_A]);
  }, 30_000);

  it.each([
    { arrival: 'say before report', order: [HUMAN_A, REPORTS[0]!] },
    { arrival: 'report before say', order: [REPORTS[0]!, HUMAN_A] },
  ])('keeps FIFO during ordinary Continue preparation for $arrival', async ({ order }) => {
    const report = REPORTS[0]!;
    setup(['done', SEQUENCED_RECEIPT, SEQUENCED_RECEIPT]);
    const runId = start();
    await expect.poll(() => prompts(1).length, STARTUP).toBe(1);
    await settled(runId, 1, 1);
    await expect.poll(() => manager.isActive(runId), POLL).toBe(false);

    let releasePreparation!: () => void;
    const preparation = new Promise<void>((resolve) => { releasePreparation = resolve; });
    const landingPolicy = manager['landingPolicy'].bind(manager);
    const target = manager as unknown as { landingPolicy: typeof landingPolicy };
    const held = vi.spyOn(target, 'landingPolicy').mockImplementationOnce(async (...args) => {
      await preparation;
      return landingPolicy(...args);
    });
    try {
      expect(manager.continueRun(runId, { text: HOLD_INSTRUCTION })).toEqual({ ok: true });
      await expect.poll(() => held.mock.calls.length, POLL).toBe(1);
      // Continue owns the run, but has not created the next runner or opened a session.
      expect(manager.isActive(runId)).toBe(true);
      expect(events(2)).toEqual([]);
      expect(manager['active'].get(runId)?.session).toBeUndefined();
      for (const input of order) {
        if (input === HUMAN_A) expect(say(runId, input)).not.toBe('refused');
        else deliverReports(runId, [input]);
      }
      expect(durableReports(runId)).toEqual([report]);
      expect(deferredCount(runId)).toBe(1);
      expect(events(2)).toEqual([]);
      expect(transcript(runId)).toEqual([]);
    } finally {
      releasePreparation();
      held.mockRestore();
    }

    let pending = [report];
    for (const instance of [2, 3]) {
      const prompt = await promptOrInactive(runId, instance);
      if (!prompt) break;
      expect(prompt).toMatchObject({ method: 'POST', turn: 1 });
      expect(durableReports(runId)).toEqual(pending);
      await confirmPrompt(prompt);
      if (reportMarkers(prompt.text).includes(report)) pending = [];
      await expect.poll(() => durableReports(runId), POLL).toEqual(pending);
      await settled(runId, instance, instance);
    }
    await verifyNoExtraWake(runId, 3);
    const wire = recoveryPrompts();
    expect(wire[0]?.text).toContain(HOLD_INSTRUCTION);
    expect(wire.filter(({ text }) => text.includes(HOLD_INSTRUCTION))).toHaveLength(1);
    expect.soft(wire.flatMap(({ text }) => text.match(/REPORT_DELIVERY_FIRST|HUMAN_REPLAY_A/g) ?? []),
      'the accepted say and report occur once in FIFO order across HTTP POST bodies').toEqual(order);
    expect(durableReports(runId)).toEqual([]);
    expect(deferredCount(runId)).toBe(0);
    expect(transcript(runId)).toEqual([HOLD_INSTRUCTION, HUMAN_A]);
    expect(store.readEvents(runId)).toContainEqual(expect.objectContaining({
      type: 'user-message', stepId: 'continue-1', text: HOLD_INSTRUCTION,
    }));
    expect(store.readEvents(runId).filter((event) => event.type === 'note' && String(event.message).startsWith('report received from task')))
      .toHaveLength(1);
  }, 30_000);

  it.each([
    { scenario: 'automatically delivers reports received before the missing-session 404 despite first-turn CEZ:DONE', lateReport: undefined, wakeReport: undefined },
    { scenario: 'delivers reports across the fallback and one automatic wake that both end on first-turn CEZ:DONE', lateReport: LATE_REPORT, wakeReport: undefined },
    { scenario: 'automatically delivers a report received while the first automatic prompt POST is unconfirmed', lateReport: LATE_REPORT, wakeReport: WAKE_REPORT },
  ])('$scenario', async ({ lateReport, wakeReport }) => {
    // Each automatic turn closes on its first CEZ:DONE, even with reports arriving in flight.
    setup(['done', 'hold-missing', 'hold-fallback-receipt', 'hold-receipt', ...(wakeReport ? ['hold-wake-receipt'] : [])]);
    const runId = start();
    await expect.poll(() => prompts(1).length, STARTUP).toBe(1);
    await settled(runId, 1, 1);
    await expect.poll(() => manager.isActive(runId), POLL).toBe(false);
    expect(manager.continueRun(runId, { text: HOLD_INSTRUCTION })).toEqual({ ok: true });
    await expect.poll(() => events(2).find(({ kind }) => kind === 'reopen'), STARTUP).toMatchObject({
      method: 'GET', url: '/api/session/ses_reports_1', status: 404,
    });

    deliverReports(runId);
    expect(durableReports(runId)).toEqual(REPORTS);
    expect(events(2).filter(({ kind }) => kind === 'reopen-response')).toEqual([]);
    expect(prompts(2)).toEqual([]);
    expect(events(3)).toEqual([]);
    expect(transcript(runId)).toEqual([HOLD_INSTRUCTION]);

    release('hold-missing');
    await expect.poll(() => prompts(3).length, STARTUP).toBe(1);
    expect(events(2).filter(({ kind }) => kind === 'reopen-response')).toMatchObject([{ status: 404 }]);
    expect(prompts(2)).toEqual([]);
    await exited(2);
    expect(prompts(3)[0]).toMatchObject({ method: 'POST', url: '/api/session/ses_reports_3/prompt', turn: 1 });
    expect(prompts(3)[0]!.text).toContain(HOLD_INSTRUCTION);
    const fallbackMarkers = reportMarkers(prompts(3)[0]!.text);
    const fallbackReports = lateReport ? [...REPORTS, lateReport] : REPORTS;
    if (lateReport) {
      expect.soft(fallbackMarkers, 'the fallback opening POST carries the pre-404 reports in FIFO order').toEqual(REPORTS);
      deliverReports(runId, [lateReport]);
      expect(events(4)).toEqual([]);
    }
    expect(receipts(3)).toEqual([]);
    expect(durableReports(runId)).toEqual(fallbackReports);
    expect(transcript(runId)).toEqual([HOLD_INSTRUCTION]);
    release('hold-fallback-receipt');
    await settled(runId, 3, 2);
    expect(receipts(3)).toEqual([{ turn: 1, status: 200 }]);

    let lastInstance = 3;
    if (lateReport || fallbackMarkers.length === 0) {
      const wakeReports = lateReport ? [lateReport] : REPORTS;
      expect.soft(durableReports(runId), 'the fallback receipt leaves the undelivered reports durable').toEqual(wakeReports);
      await expect.poll(() => prompts(4).length, {
        ...STARTUP, message: 'the undelivered reports must trigger an automatic wake',
      }).toBe(1);
      expect(prompts(4)[0]).toMatchObject({ method: 'POST', turn: 1 });
      expect(receipts(4)).toEqual([]);
      expect.soft(durableReports(runId), 'the wake POST leaves its reports durable until its own receipt').toEqual(wakeReports);
      expect.soft(reportMarkers(prompts(4)[0]!.text), 'the automatic wake opening POST carries the remaining reports').toEqual(wakeReports);
      if (wakeReport) {
        deliverReports(runId, [wakeReport]);
        expect(receipts(4)).toEqual([]);
        expect(events(5)).toEqual([]);
        expect(durableReports(runId)).toEqual([...wakeReports, wakeReport]);
      }
      release('hold-receipt');
      await settled(runId, 4, 3);
      expect(receipts(4)).toEqual([{ turn: 1, status: 200 }]);
      lastInstance = 4;
      if (wakeReport) {
        expect(durableReports(runId)).toEqual([wakeReport]);
        await expect.poll(() => prompts(5).flatMap(({ text }) => reportMarkers(text)), {
          ...STARTUP, message: 'the report arriving during the first automatic POST must trigger a subsequent delivery',
        }).toEqual([wakeReport]);
        expect(receipts(5)).toEqual([]);
        expect(durableReports(runId)).toEqual([wakeReport]);
        release('hold-wake-receipt');
        await settled(runId, 5, 4);
        expect(receipts(5)).toEqual([{ turn: 1, status: 200 }]);
        lastInstance = 5;
      }
    }

    await expect.poll(() => manager.isActive(runId), POLL).toBe(false);
    // Give any follow-on scheduler pass a chance to start a redundant report wake.
    await sleep(500);
    expect(manager.isActive(runId)).toBe(false);
    expect(store.getRun(runId)?.status).toBe('done');
    expect(durableReports(runId)).toEqual([]);
    expect(transcript(runId)).toEqual([HOLD_INSTRUCTION]);
    const instances = Array.from({ length: lastInstance }, (_, i) => i + 1);
    expect(events().filter(({ kind }) => kind === 'boot').map(({ instance }) => instance)).toEqual(instances);
    const recoveryPrompts = events().filter((event) => event.kind === 'prompt').filter((event) => event.instance >= 3);
    expect(recoveryPrompts.map(({ instance, turn }) => ({ instance, turn })))
      .toEqual(instances.slice(2).map((instance) => ({ instance, turn: 1 })));
    expect(recoveryPrompts.flatMap(({ text }) => reportMarkers(text)))
      .toEqual(wakeReport ? [...fallbackReports, wakeReport] : fallbackReports);
    expect(store.readEvents(runId).filter((event) => event.type === 'lifecycle' && event.message === 'goal achieved — closing session'))
      .toHaveLength(lastInstance - 1);
    expect(events().filter(({ kind }) => kind === 'unexpected')).toEqual([]);
  }, 30_000);

  it('retains rejected automatic reports without repeatedly reopening the parent', async () => {
    setup(['done', 'hold-rejected-prompt']);
    const runId = start();
    await expect.poll(() => prompts(1).length, STARTUP).toBe(1);
    await settled(runId, 1, 1);
    await expect.poll(() => manager.isActive(runId), POLL).toBe(false);

    deliverReports(runId);
    await expect.poll(() => prompts(2).length, STARTUP).toBe(1);
    expect(reportMarkers(prompts(2)[0]!.text)).toEqual(REPORTS);
    expect(receipts(2)).toEqual([]);
    expect(durableReports(runId)).toEqual(REPORTS);
    release('hold-rejected-prompt');
    await settled(runId, 2, 2);
    expect(receipts(2)).toEqual([{ turn: 1, status: 422 }]);
    await expect.poll(() => manager.isActive(runId), POLL).toBe(false);
    await sleep(500);
    expect(manager.isActive(runId)).toBe(false);
    expect(store.getRun(runId)?.status).toBe('failed');
    expect(durableReports(runId)).toEqual(REPORTS);
    expect(store.readEvents(runId).filter((event) =>
      event.type === 'lifecycle' && String(event.message).includes('still pending for the next Continue'),
    )).toHaveLength(1);
    expect(transcript(runId)).toEqual([]);
    expect(events().filter(({ kind }) => kind === 'boot').map(({ instance }) => instance)).toEqual([1, 2]);
    expect(prompts(2)).toHaveLength(1);
    expect(events().filter(({ kind }) => kind === 'unexpected')).toEqual([]);
  }, 30_000);
});
