import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DispatchPendingReport } from '@open-mercato/cezar-contract';
import { RunStore } from '../runs/store.ts';
import { removeTempDir, stopRuns } from '../test-fixtures/remove-temp-dir.testkit.ts';
import { WorkspaceSemaphore } from '../workspace/semaphore.ts';
import { RunManager } from './run.ts';

const MODEL = 'mock/report-model';
const HOLD_INSTRUCTION = 'Close this fallback turn';
const RETRY_INSTRUCTION = 'Continue after the undelivered reports';
const LATER_INSTRUCTION = 'Check once more after delivery';
const REPORTS = ['REPORT_DELIVERY_FIRST', 'REPORT_DELIVERY_SECOND'];
const LATE_REPORT = 'REPORT_DELIVERY_LATE';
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
  | { kind: 'response'; turn: number; status: number }
  | { kind: 'dropped'; turn: number }
);

function reportMarkers(text: string): string[] {
  return text.match(/REPORT_DELIVERY_(?:FIRST|SECOND|LATE)/g) ?? [];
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

  function setup(plans: string[]): void {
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
      semaphore: new WorkspaceSemaphore({ initial: { maxParallel: 1, autoResumeOnUsageLimit: false } }),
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

  it.each([
    { scenario: 'automatically delivers reports received before the missing-session 404 despite first-turn CEZ:DONE', lateReport: undefined },
    { scenario: 'delivers reports across the fallback and one automatic wake that both end on first-turn CEZ:DONE', lateReport: LATE_REPORT },
  ])('$scenario', async ({ lateReport }) => {
    // Allow only the initial session, failed reopen, fallback and one automatic wake.
    setup(['done', 'hold-missing', 'hold-fallback-receipt', 'hold-receipt']);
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
    const allReports = lateReport ? [...REPORTS, lateReport] : REPORTS;
    if (lateReport) {
      expect.soft(fallbackMarkers, 'the fallback opening POST carries the pre-404 reports in FIFO order').toEqual(REPORTS);
      deliverReports(runId, [lateReport]);
      expect(events(4)).toEqual([]);
    }
    expect(receipts(3)).toEqual([]);
    expect(durableReports(runId)).toEqual(allReports);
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
      release('hold-receipt');
      await settled(runId, 4, 3);
      expect(receipts(4)).toEqual([{ turn: 1, status: 200 }]);
      lastInstance = 4;
    }

    await expect.poll(() => manager.isActive(runId), POLL).toBe(false);
    // Give any follow-on scheduler pass a chance to start a redundant report wake.
    await sleep(500);
    expect(manager.isActive(runId)).toBe(false);
    expect(store.getRun(runId)?.status).toBe('done');
    expect(durableReports(runId)).toEqual([]);
    expect(transcript(runId)).toEqual([HOLD_INSTRUCTION]);
    expect(events().filter(({ kind }) => kind === 'boot').map(({ instance }) => instance))
      .toEqual(lastInstance === 3 ? [1, 2, 3] : [1, 2, 3, 4]);
    const recoveryPrompts = events().filter((event) => event.kind === 'prompt').filter((event) => event.instance >= 3);
    expect(recoveryPrompts.map(({ instance, turn }) => ({ instance, turn })))
      .toEqual(lastInstance === 3 ? [{ instance: 3, turn: 1 }] : [{ instance: 3, turn: 1 }, { instance: 4, turn: 1 }]);
    expect(recoveryPrompts.flatMap(({ text }) => reportMarkers(text))).toEqual(allReports);
    expect(store.readEvents(runId).filter((event) => event.type === 'lifecycle' && event.message === 'goal achieved — closing session'))
      .toHaveLength(lastInstance - 1);
    expect(events().filter(({ kind }) => kind === 'unexpected')).toEqual([]);
  }, 30_000);
});
