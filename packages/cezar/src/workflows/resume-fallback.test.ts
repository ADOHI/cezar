import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentEvent, AgentSession, ContentBlock } from '../core/agent-runner.ts';
import type { UiEvent } from '../core/ui-events.ts';
import { isMissingSessionError, ResumeFallback, trackFallbackOutcome } from './resume-fallback.ts';
import { track } from '../telemetry.ts';

vi.mock('../telemetry.ts', async (importOriginal) => ({ ...(await importOriginal<object>()), track: vi.fn() }));

const MISSING: AgentEvent = { type: 'error', message: 'claude CLI exited with code 1 — No conversation found with session ID: s-1' };
const RESULT_ERROR: AgentEvent = { type: 'error', message: 'claude reported result error (error_during_execution)' };
const TURN_STARTED = { type: 'turn.started', turnId: 't1' } as unknown as UiEvent;
const ITEM = { type: 'item.started', item: { id: 'i1' } } as unknown as UiEvent;

function guard(resuming = true) {
  const out: string[] = [];
  const fallback = new ResumeFallback(
    resuming,
    (event) => out.push(`v1:${event.type}`),
    (event) => out.push(`v2:${event.type}`),
  );
  return { fallback, out };
}

function fakeSession(): AgentSession & { delivered: ContentBlock[][] } {
  const delivered: ContentBlock[][] = [];
  return {
    delivered,
    result: new Promise(() => {}),
    sendMessage: (content) => {
      delivered.push(content);
      return true;
    },
    end: () => {},
    interrupt: () => {},
    open: true,
  } as AgentSession & { delivered: ContentBlock[][] };
}

const text = (t: string): ContentBlock[] => [{ type: 'text', text: t }];

describe('ResumeFallback', () => {
  it('a missing conversation drops everything held and hands back what the user sent', () => {
    const { fallback, out } = guard();
    const session = fallback.track(fakeSession());
    expect(fallback.holdUi(TURN_STARTED)).toBe(true);
    session.sendMessage(text('also update the tests'));
    expect(fallback.hold(RESULT_ERROR)).toBe(true);
    // The dying attempt's own turn end is held with its error, not mistaken for life.
    expect(fallback.hold({ type: 'turn-end' })).toBe(true);
    expect(fallback.hold(MISSING)).toBe(true);
    expect(fallback.takeFallback()).toEqual([{ content: text('also update the tests') }]);
    expect(out).toEqual([]);
    // Once only: the fresh session is never a resume.
    expect(fallback.hold(RESULT_ERROR)).toBe(false);
  });

  it('holds report acknowledgements through startup bookkeeping and keeps replay provenance', () => {
    const { fallback } = guard();
    const raw = fakeSession();
    const send = vi.spyOn(raw, 'sendMessage');
    const session = fallback.track(raw);
    const openingAccepted = vi.fn();
    const liveAccepted = vi.fn();
    const report = {
      fromRunId: 'child', title: 'Child', at: new Date().toISOString(),
      report: { status: 'done' as const, result: 'finished', evidence: [], side_effects: [], errors: [], suggestions: [] },
    };
    fallback.acceptWhenProven(openingAccepted);
    expect(fallback.holdUi(TURN_STARTED)).toBe(true);
    expect(fallback.sendReport(text('report'), report, liveAccepted)).toBe(true);
    expect(session.sendMessage(text('human'), { userAuthored: true })).toBe(true);
    expect(send.mock.calls).toEqual([[text('report'), { userAuthored: false }], [text('human'), { userAuthored: true }]]);
    fallback.hold(RESULT_ERROR);
    expect(fallback.hold({ type: 'turn-end' })).toBe(true);
    fallback.hold(MISSING);
    expect(fallback.takeFallback()).toEqual([
      { content: text('report'), options: { userAuthored: false }, report },
      { content: text('human'), options: { userAuthored: true } },
    ]);
    expect(openingAccepted).not.toHaveBeenCalled();
    expect(liveAccepted).not.toHaveBeenCalled();
  });

  it('acknowledges suspended deliveries once proven alive', () => {
    const { fallback } = guard();
    const accepted = vi.fn();
    fallback.acceptWhenProven(accepted);
    fallback.holdUi(TURN_STARTED);
    expect(accepted).not.toHaveBeenCalled();
    fallback.holdUi(ITEM);
    fallback.complete();
    expect(accepted).toHaveBeenCalledTimes(1);
  });

  it('preserves human authorship without treating replay as a new native reply', () => {
    const { fallback } = guard();
    const send = vi.fn(() => true);
    fallback.track({ ...fakeSession(), openingDelivery: Promise.resolve(true), sendMessage: send });
    const message = { content: text('older human input'), options: { userAuthored: true } };
    expect(fallback.sendReplay(message, vi.fn(), vi.fn())).toBe(true);
    expect(send).toHaveBeenCalledWith(message.content, expect.objectContaining({
      userAuthored: true, allowNativeReply: false,
    }));
    fallback.hold(MISSING);
    expect(fallback.takeFallback()).toEqual([message]);
  });

  it.each(['receipt before proof', 'proof before receipt', 'failed receipt', 'missing resume'] as const)(
    'requires delivery and resume proof for a confirmation-capable report (%s)',
    (order) => {
      const { fallback } = guard();
      let receipt: ((delivered: boolean) => void) | undefined;
      const session: AgentSession = {
        ...fakeSession(),
        openingDelivery: Promise.resolve(true),
        sendMessage(_content, options) {
          expect(options?.userAuthored).toBe(false);
          receipt = options?.onDelivery;
          return true;
        },
      };
      const report = {
        fromRunId: 'child', title: 'Child', at: new Date().toISOString(),
        report: { status: 'done' as const, result: 'finished', evidence: [], side_effects: [], errors: [], suggestions: [] },
      };
      const accept = vi.fn();
      const failed = vi.fn();
      fallback.track(session);
      expect(fallback.sendReport(text('report'), report, accept, failed)).toBe(true);
      expect(receipt).toBeDefined();
      expect(accept).not.toHaveBeenCalled();
      fallback.holdUi(TURN_STARTED);
      expect(accept).not.toHaveBeenCalled();
      if (order === 'missing resume') {
        fallback.hold(MISSING);
        expect(fallback.takeFallback()).toEqual([{ content: text('report'), options: { userAuthored: false }, report }]);
        receipt!(true);
        expect(accept).not.toHaveBeenCalled();
      } else if (order === 'failed receipt') {
        fallback.complete();
        receipt!(false);
        expect(accept).not.toHaveBeenCalled();
        expect(failed).toHaveBeenCalledOnce();
      } else {
        if (order === 'receipt before proof') receipt!(true);
        else fallback.complete();
        expect(accept).not.toHaveBeenCalled();
        if (order === 'receipt before proof') fallback.complete();
        else receipt!(true);
        expect(accept).toHaveBeenCalledOnce();
      }
    },
  );

  it('any other failure releases what was held, v2 first, and offers no fallback', () => {
    const { fallback, out } = guard();
    fallback.holdUi(TURN_STARTED);
    fallback.hold(RESULT_ERROR);
    fallback.hold({ type: 'turn-end' });
    expect(fallback.takeFallback()).toBeUndefined();
    expect(out).toEqual(['v2:turn.started', 'v1:error', 'v1:turn-end']);
  });

  it('a turn that ends cleanly proves the resume alive, so a later error shows at once', () => {
    const { fallback, out } = guard();
    fallback.holdUi(TURN_STARTED);
    expect(fallback.hold({ type: 'turn-end' })).toBe(false);
    expect(out).toEqual(['v2:turn.started']);
    expect(fallback.hold(RESULT_ERROR)).toBe(false);
  });

  it('any real v2 work proves the resume alive, and later sends are not replayed', () => {
    const { fallback } = guard();
    const session = fallback.track(fakeSession());
    expect(fallback.holdUi(ITEM)).toBe(false);
    session.sendMessage(text('next'));
    fallback.hold(MISSING);
    expect(fallback.takeFallback()).toBeUndefined();
  });

  it('a fresh (non-resumed) session passes everything straight through', () => {
    const { fallback } = guard(false);
    expect(fallback.holdUi(TURN_STARTED)).toBe(false);
    expect(fallback.hold(MISSING)).toBe(false);
  });
});

describe('trackFallbackOutcome — session_resume_fallback (#1438)', () => {
  beforeEach(() => vi.mocked(track).mockClear());
  const ended = (cancelled = false, sessionError?: string) => ({ cancelled: () => cancelled, sessionError: () => sessionError });

  it('recovered: the fresh session settled cleanly', async () => {
    await expect(trackFallbackOutcome(() => Promise.resolve('ok'), ended())).resolves.toBe('ok');
    expect(vi.mocked(track).mock.calls).toEqual([['session_resume_fallback', { label: 'recovered' }]]);
  });

  it('fresh_failed: the fresh session threw, or reported a session error — and no error text is sent', async () => {
    await expect(trackFallbackOutcome(() => Promise.reject(new Error('boom s-1')), ended())).rejects.toThrow('boom');
    await trackFallbackOutcome(() => Promise.resolve(undefined), ended(false, 'Invalid API key'));
    expect(vi.mocked(track).mock.calls).toEqual([
      ['session_resume_fallback', { label: 'fresh_failed' }],
      ['session_resume_fallback', { label: 'fresh_failed' }],
    ]);
  });

  it('fresh_failed when the fresh session cannot even launch', async () => {
    const launch = () => {
      throw new Error('spawn ENOENT');
    };
    await expect(trackFallbackOutcome(launch, ended())).rejects.toThrow('ENOENT');
    expect(vi.mocked(track).mock.calls).toEqual([['session_resume_fallback', { label: 'fresh_failed' }]]);
  });

  it('cancelled wins over how the session ended', async () => {
    await expect(trackFallbackOutcome(() => Promise.reject(new Error('killed')), ended(true))).rejects.toThrow();
    expect(vi.mocked(track).mock.calls).toEqual([['session_resume_fallback', { label: 'cancelled' }]]);
  });
});

describe('isMissingSessionError (#1193)', () => {
  it.each([
    ['claude', 'claude CLI exited with code 1 — No conversation found with session ID: s-1'],
    ['claude-cli', 'No conversation found with session ID: s-1'],
    ['codex', 'no rollout found for thread id th-1'],
    ['opencode', 'opencode: opencode no longer has the session this task resumes'],
  ] as const)('recognizes %s saying the session is gone', (backend, message) => {
    expect(isMissingSessionError(message, backend)).toBe(true);
  });

  it.each([
    ['claude', 'authentication failed: session token missing from configuration'],
    ['codex', 'authentication failed: session token missing from configuration'],
    ['codex', 'codex app-server exited with code 1'],
    // The OpenCode path names the session in every URL; only the reopen marker counts.
    ['opencode', 'opencode: POST /session/abc/message → 500 model not found'],
    ['opencode', 'opencode: GET /session/abc → 500 server error'],
    ['cursor', 'No conversation found with session ID: s-1'],
  ] as const)('leaves a %s failure that merely mentions a session alone', (backend, message) => {
    expect(isMissingSessionError(message, backend)).toBe(false);
  });
});

describe('ResumeFallback on a backend that throws instead of emitting (#1193)', () => {
  it('a thrown Codex "no rollout" error arms the fallback', () => {
    const fallback = new ResumeFallback(true, () => {}, () => {}, 'codex');
    expect(fallback.takeFallback(new Error('no rollout found for thread id th-1'))).toEqual([]);
  });

  it('a thrown error only arms it while the resume is unproven', () => {
    const fallback = new ResumeFallback(true, () => {}, () => {}, 'codex');
    fallback.hold({ type: 'text', text: 'alive' });
    expect(fallback.takeFallback(new Error('no rollout found for thread id th-1'))).toBeUndefined();
  });

  it('a Claude-shaped message never arms a Codex guard', () => {
    const fallback = new ResumeFallback(true, () => {}, () => {}, 'codex');
    fallback.hold(MISSING);
    expect(fallback.takeFallback(new Error(MISSING.type === 'error' ? MISSING.message : ''))).toBeUndefined();
  });
});
