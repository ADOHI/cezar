import type { AgentBackend, AgentEvent, AgentSession, ContentBlock } from '../core/agent-runner.ts';
import type { DispatchPendingReport } from '@open-mercato/cezar-contract';
import { isClaudeMissingSessionError } from '../core/claude-cli-runner.ts';
import { isOpencodeMissingSessionError } from '../core/opencode-server-runner.ts';
import type { UiEvent } from '../core/ui-events.ts';
import { track } from '../telemetry.ts';

/** v2 bookkeeping a dead resume still emits; any other v2 event is the session doing work. */
const HELD_UI_EVENTS = new Set<UiEvent['type']>([
  'session.started',
  'session.error',
  'turn.started',
  'turn.completed',
  'usage.updated',
]);

type MessageOptions = Pick<NonNullable<Parameters<AgentSession['sendMessage']>[1]>, 'userAuthored'>;
export type ResumeMessage = { content: ContentBlock[]; options?: MessageOptions; report?: DispatchPendingReport };

/** Reports and queued inputs predate any native prompt. Only a fresh human
 *  send can reply. Legacy runners confirm on admission, OpenCode on POST. */
export function sendWithDelivery(
  session: AgentSession,
  message: ResumeMessage,
  settle: (delivered: boolean) => void,
  send = session.sendMessage.bind(session),
): boolean {
  if (session.openingDelivery) {
    return send(message.content, {
      userAuthored: message.options?.userAuthored !== false,
      allowNativeReply: false,
      onDelivery: settle,
    });
  }
  const admitted = send(message.content, message.options);
  if (admitted) settle(true);
  return admitted;
}

/**
 * True only when the backend explicitly says the session being resumed is gone (#1193) — never
 * for auth, model or server failures that merely mention a session or thread.
 */
export function isMissingSessionError(message: string, backend: AgentBackend): boolean {
  if (backend === 'claude' || backend === 'claude-cli') return isClaudeMissingSessionError(message);
  if (backend === 'codex') return /\bno rollout found for thread\b/i.test(message);
  if (backend === 'opencode') return isOpencodeMissingSessionError(message);
  return false;
}

/**
 * Guards one resumed session against a conversation the backend no longer has (Claude prunes
 * transcripts after `cleanupPeriodDays`; Codex and OpenCode lose threads too, #1193). Until the
 * resume shows signs of life its errors and turn bookkeeping are held back, and messages sent into it are remembered, so a fresh session
 * can take over without the failed attempt in the thread or the user's messages lost with it.
 * Shared by both resume sites — `runContinuation` and `runAgentStep` (AGENTS.md § construction sites).
 */
export class ResumeFallback {
  private pending: boolean;
  private missing = false;
  private failed = false;
  private retired = false;
  private held: AgentEvent[] = [];
  private heldUi: UiEvent[] = [];
  private sent: ResumeMessage[] = [];
  private acknowledgements: (() => void)[] = [];
  private transport?: { session: AgentSession; send: AgentSession['sendMessage'] };

  constructor(
    resuming: boolean,
    /** Where a held error goes once it turns out to be a real failure. */
    private readonly emit: (event: AgentEvent) => void,
    /** Where a held v2 event goes once the session is proven alive or really failed. */
    private readonly emitUi: (event: UiEvent) => void,
    private readonly backend: AgentBackend = 'claude',
  ) {
    this.pending = resuming;
  }

  /** True when `event` was held back; the caller still treats a held error as the session's. */
  hold(event: AgentEvent): boolean {
    if (!this.pending) return false;
    if (event.type === 'error') {
      this.failed = true;
      if (isMissingSessionError(event.message, this.backend)) this.missing = true;
      this.held.push(event);
      return true;
    }
    // Once an error is held, the dying attempt's turn bookkeeping goes with it.
    if (this.failed && (event.type === 'turn-end' || event.type === 'note' || event.type === 'done')) {
      this.held.push(event);
      return true;
    }
    const alive =
      event.type === 'text' ||
      event.type === 'tool-call' ||
      event.type === 'tool-result' ||
      event.type === 'image' ||
      event.type === 'turn-end';
    if (alive) this.complete();
    return false;
  }

  /** The v2 twin of `hold`: true when `event` was held back. */
  holdUi(event: UiEvent): boolean {
    if (!this.pending) return false;
    if (event.type === 'session.error' && event.fatal) {
      this.failed = true;
      if (isMissingSessionError(event.message, this.backend)) this.missing = true;
    }
    if (HELD_UI_EVENTS.has(event.type) || this.failed) {
      this.heldUi.push(event);
      return true;
    }
    this.complete();
    return false;
  }

  /** Keep the provenance of follow-ups sent before the resume was proven. */
  track(session: AgentSession): AgentSession {
    const send = session.sendMessage.bind(session);
    this.transport = { session, send };
    session.sendMessage = (content, options) => {
      const message = {
        content,
        options: options && { userAuthored: options.userAuthored },
      };
      let failed = false;
      const confirmed = options?.onDelivery;
      const admitted = send(content, options && confirmed ? {
        ...options,
        onDelivery: (delivered) => {
          failed = !delivered;
          const index = this.sent.indexOf(message);
          if (failed && index >= 0) this.sent.splice(index, 1);
          confirmed(delivered);
        },
      } : options);
      if (admitted && !failed && this.pending) this.sent.push(message);
      return admitted;
    };
    return session;
  }

  /** Retain durable report identity so a refused replay can be retried. */
  sendReport(content: ContentBlock[], report: DispatchPendingReport, accept: () => void, failed?: () => void): boolean {
    return this.sendReplay({ content, options: { userAuthored: false }, report }, accept, (delivered) => {
      if (!delivered) failed?.();
    });
  }

  /** A workflow-owned input stays in that queue until receipt and resume proof. */
  sendQueued(message: ResumeMessage, accept: () => void, settle: (delivered: boolean) => void): boolean {
    if (!this.transport) return false;
    const { session, send } = this.transport;
    return sendWithDelivery(session, message, (delivered) => {
      if (!delivered) settle(false);
      else this.acceptWhenProven(() => {
        accept();
        settle(true);
      });
    }, send);
  }

  sendReplay(message: ResumeMessage, accept: () => void, settle: (delivered: boolean) => void): boolean {
    if (!this.transport) return false;
    const { session, send } = this.transport;
    const admitted = sendWithDelivery(session, message, (delivered) => {
      if (delivered && message.report) this.acceptWhenProven(accept);
      settle(delivered);
    }, send);
    if (admitted && this.pending) this.sent.push(message);
    return admitted;
  }

  acceptWhenProven(accept: () => void): void {
    if (this.retired) return;
    if (this.pending) this.acknowledgements.push(accept);
    else accept();
  }

  /**
   * The resumed session failed. When it failed because the conversation is gone, returns the
   * messages to replay into a fresh session and drops everything held; otherwise releases what
   * was held and returns undefined. Fires at most once — the fresh session is never a resume.
   * `failure` is what the session threw: Codex rejects a dead `thread/resume` without an error event.
   */
  takeFallback(failure?: unknown): ResumeMessage[] | undefined {
    const thrown = failure instanceof Error ? failure.message : failure === undefined ? '' : String(failure);
    if (this.pending && thrown && isMissingSessionError(thrown, this.backend)) this.missing = true;
    this.acknowledgements = [];
    this.retired = true;
    if (!this.missing) {
      this.release();
      return undefined;
    }
    const replay = this.sent;
    this.pending = false;
    this.missing = false;
    this.held = [];
    this.heldUi = [];
    this.sent = [];
    return replay;
  }

  /** A real event or clean result proves that the resumed session owns its input. */
  complete(): void {
    if (!this.pending || this.failed) return;
    this.pending = false;
    this.sent = [];
    const acknowledgements = this.acknowledgements;
    this.acknowledgements = [];
    for (const accept of acknowledgements) accept();
    this.release();
  }

  private release(): void {
    const held = this.held;
    const heldUi = this.heldUi;
    this.held = [];
    this.heldUi = [];
    for (const event of heldUi) this.emitUi(event);
    for (const event of held) this.emit(event);
  }
}

/** A failing resume usually exits by itself, and its exit line is what says WHY — interrupting
 *  at once races that line (and a SIGTERM'd CLI exits "clean"). Stop it only if it lingers. */
const RESUME_ERROR_GRACE_MS = 2_000;

export function interruptAfterGrace(session: AgentSession | undefined): void {
  if (!session) return;
  setTimeout(() => session.interrupt(), RESUME_ERROR_GRACE_MS).unref?.();
}

/** No session id in the text: the store's secret redaction would print it as `[REDACTED]`. */
export const MISSING_SESSION_NOTE =
  "the agent no longer has this conversation (its session was removed) — continuing in a fresh session with this task's saved context";

/**
 * Awaits the fresh session that replaced a pruned resume and sends `session_resume_fallback` with
 * how it ended (#1438). Shared by both resume sites so their outcomes cannot drift.
 */
export async function trackFallbackOutcome<T>(
  /** Launches the fresh session and returns its result — inside, so a launch that throws still counts. */
  fresh: () => Promise<T>,
  ended: { cancelled: () => boolean; sessionError: () => string | undefined },
): Promise<T> {
  let threw = false;
  try {
    return await fresh();
  } catch (err) {
    threw = true;
    throw err;
  } finally {
    const label = ended.cancelled() ? 'cancelled' : threw || ended.sessionError() !== undefined ? 'fresh_failed' : 'recovered';
    track('session_resume_fallback', { label });
  }
}
