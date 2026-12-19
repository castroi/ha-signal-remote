import type { Config, EntityDef, Verb } from './config.js';
import { DEFAULT_TOLERANCE_PERCENT } from './config.js';
import { normalize } from '../core/normalize.js';
import { DedupCache } from '../core/dedup.js';
import { checkFreshness } from '../core/freshness.js';
import { evaluateClockHealth, type ClockUnhealthyReason } from '../core/clock-health.js';
import { RateLimiter } from '../core/rate-limit.js';
import { parseCommand, type Scope } from '../core/parse.js';
import {
  CommandStateMachine,
  type BatchScope,
  type Effect,
  type EntityRef,
  type CoverVerb,
  type ToggleDomain,
  type ToggleVerb,
  type PositionTarget,
} from '../core/state-machine.js';
import { WsHealthGate } from '../adapters/ha-ws.js';
import { KillSwitch } from '../core/kill-switch.js';
import {
  buildStatus,
  formatDevices,
  formatStatus,
  type CoversDisabledReason,
  type DeviceEntry,
  type EntitySnapshot,
} from '../core/status.js';
import { type AuditLogger, type AuditReasonCode } from '../core/audit.js';
import type { HaCallResult } from '../adapters/ha-rest.js';
import type { IncomingEnvelope } from '../adapters/signal.js';

/**
 * App wiring (design §5). Drives the full pipeline:
 *   receive → normalize → dedup → freshness → clock → rate-limit → parse →
 *   state-machine → HA → reply.
 *
 * Safe startup: all RAM state begins cleared; the bridge refuses action until a
 * fresh command arrives and emits "state tracking reinitialized" once. In-flight
 * commands at restart are abandoned, not resumed.
 *
 * Ports (HA REST, Signal send) are injected so the pipeline is testable without
 * hardware.
 */

export interface HaRestPort {
  callCover(entityId: string, verb: CoverVerb): Promise<HaCallResult>;
  /** turn_on / turn_off for the single-stage toggle domains (light, switch). */
  callToggle(domain: ToggleDomain, entityId: string, verb: ToggleVerb): Promise<HaCallResult>;
  /** Start / cancel the automation-pause timer (השהה / המשך). */
  startTimer(entityId: string, durationMinutes?: number): Promise<HaCallResult>;
  cancelTimer(entityId: string): Promise<HaCallResult>;
  /** Turn on the input_boolean long-timer flag before an on_long command. */
  turnOnHelper(entityId: string): Promise<HaCallResult>;
  /** Read a cover's live current_position (0–100); undefined when unreadable/unreported. */
  getCoverPosition(entityId: string): Promise<number | undefined>;
  /** Live state of each entity for סטטוס; undefined when HA is unreachable. */
  getStates(entityIds: readonly string[]): Promise<ReadonlyMap<string, EntitySnapshot> | undefined>;
  /** Drive covers to a preset position via the household HA script. */
  callPositionScript(
    scriptEntityId: string,
    entityIds: readonly string[],
    position: number,
  ): Promise<HaCallResult>;
}

export interface SignalSendPort {
  send(sourceUuid: string, recipient: string, message: string): Promise<boolean>;
}

export interface ClockStatePort {
  /** Current measured skew sample (ms), last good check time, reachability. */
  snapshot(): {
    skewSampleMs: number;
    lastGoodCheckAt: number;
    allReferencesUnreachable: boolean;
  };
}

export interface BridgeDeps {
  readonly config: Config;
  readonly haRest: HaRestPort;
  readonly signal: SignalSendPort;
  readonly clock: ClockStatePort;
  readonly audit?: AuditLogger;
  readonly now?: () => number;
  readonly genCommandId?: () => string;
  readonly emitNotice?: (text: string) => void;
}

const REPLY = {
  reinitialized: 'מעקב מצב אותחל מחדש',
  stale: 'הפקודה ישנה מדי, שלח שוב',
  coversDisabledWs: 'אין כרגע מעקב מצב, התריסים מושבתים זמנית',
  coversDisabledClock: 'בעיית שעון, התריסים מושבתים זמנית',
  rateLimited: 'יותר מדי פקודות, נסה עוד רגע',
  killed: 'המערכת בכיבוי חירום',
  progress: 'מבצע…',
  success: 'בוצע',
  alreadyThere: 'התריס כבר במצב המבוקש',
  positionUnknown: 'לא ניתן לקרוא את מצב התריס',
  failed: 'הפעולה נכשלה',
  preempted: 'הפקודה בוטלה (פקודה חדשה)',
  menu: 'לא הבנתי. נסה: פתח/סגור/עצור + חדר, או "תריסים" לכל התריסים',
  unrecognizedControlReply: 'לא הבנתי. נסה: פתח/סגור/עצור + חדר, או "תריסים" לכל התריסים',
  confirmCancelled: 'בוטל',
  allTogglesVerbs: '"הכל" עובד רק עם הדלק / כבה',
  noTracking: 'אין כרגע מעקב מצב, נסה שוב בעוד רגע',
  requestChanged: 'הבקשה השתנתה, שלח כן שוב',
  nothingToTurnOn: 'אין אורות או מתגים להדלקה',
  noLongTimer: 'אין טיימר ארוך למכשיר הזה',
  paused: 'האוטומציות מושהות',
  resumed: 'האוטומציות חזרו לפעול',
};

export class Bridge {
  private readonly cfg: Config;
  private readonly haRest: HaRestPort;
  private readonly signal: SignalSendPort;
  private readonly clock: ClockStatePort;
  private readonly audit: AuditLogger | undefined;
  private readonly now: () => number;
  private readonly genCommandId: () => string;
  private readonly emitNotice: (text: string) => void;

  private dedup!: DedupCache;
  private rateLimiter!: RateLimiter;
  private stateMachine!: CommandStateMachine;
  private readonly wsGate: WsHealthGate;
  private readonly killSwitch = new KillSwitch();
  private cmdSeq = 0;
  private statusCache:
    | { at: number; snapshots: ReadonlyMap<string, EntitySnapshot> | undefined }
    | undefined;
  private statusInFlight: Promise<ReadonlyMap<string, EntitySnapshot> | undefined> | undefined;
  private reinitialized = false;
  /**
   * Fix item 8 (LOW): latch the most-recently-detected future-timestamp delta
   * so the periodic cover gate reflects it consistently. Set whenever
   * freshness returns 'clock-unhealthy'; cleared by clockHealth() once a good
   * reference check lands after `at` (the reference then vouches for the local
   * clock — a fast *sender* clock is still refused per-envelope by the
   * freshness gate, but must not keep covers globally disabled). The
   * clockHealth() method threads the delta into evaluateClockHealth so
   * coversEnabled() is consistent with the per-envelope path.
   */
  private latchedFutureEnvelope: { deltaMs: number; at: number } | undefined = undefined;
  /** Maps commandId -> the sender to reply to, for state-machine effect routing. */
  private readonly replyTo = new Map<string, { uuid: string; number: string }>();
  /**
   * Maps sourceUuid -> commandId of the live pending_confirm for that sender (item 1).
   * Bound to: same UUID + same pending action + same live expiry window (§5).
   */
  private readonly pendingConfirm = new Map<string, string>();

  constructor(deps: BridgeDeps) {
    this.cfg = deps.config;
    this.haRest = deps.haRest;
    this.signal = deps.signal;
    this.clock = deps.clock;
    this.audit = deps.audit;
    this.now = deps.now ?? Date.now;
    this.genCommandId = deps.genCommandId ?? (() => `cmd-${++this.cmdSeq}`);
    this.emitNotice = deps.emitNotice ?? (() => {});
    this.wsGate = new WsHealthGate({
      debounceMs: this.cfg.tunables.wsHealthyDebounceMs,
      now: this.now,
    });
    this.startup();
  }

  /** Safe startup: clear all RAM state, emit reinitialized once. */
  startup(): void {
    this.dedup = new DedupCache({ ttlMs: this.cfg.tunables.dedupTtlMs, now: this.now });
    this.rateLimiter = new RateLimiter({ tunables: this.cfg.tunables, now: this.now });
    this.stateMachine = new CommandStateMachine({
      now: this.now,
      decisionWindowMs: this.cfg.tunables.haReconnectDecisionWindowMs,
      confirmExpiryMs: this.cfg.tunables.confirmExpiryMs,
    });
    this.replyTo.clear();
    this.pendingConfirm.clear();
    this.latchedFutureEnvelope = undefined;
    this.reinitialized = false;
  }

  onWsConnected(): void {
    this.wsGate.onConnected();
  }
  onWsDisconnected(): void {
    this.wsGate.onDisconnected();
  }

  engageKill(): void {
    const toStop = this.killSwitch.engage(this.stateMachine.issuedCoverEntityIds());
    // Best-effort stop on all in-flight covers.
    for (const entityId of toStop) {
      void this.haRest.callCover(entityId, 'stop');
    }
    // Abandon all tracking: no late replies for commands the kill switch cut off.
    this.stateMachine.clearAll();
    this.replyTo.clear();
    this.pendingConfirm.clear();
  }

  /** Main entrypoint for an incoming Signal envelope. */
  async handleEnvelope(env: IncomingEnvelope): Promise<void> {
    if (!this.reinitialized) {
      this.emitNotice(REPLY.reinitialized);
      this.audit?.log({
        ts: this.now(),
        sourceUuid: env.sourceUuid,
        intent: 'startup',
        entity: undefined,
        result: 'reinitialized',
        latencyMs: undefined,
        reasonCode: undefined,
      });
      this.reinitialized = true;
    }

    const normalized = normalize(env.message);

    // Dedup (RAM, TTL): drop redeliveries.
    if (
      this.dedup.seen({
        sourceUuid: env.sourceUuid,
        envelopeTs: env.timestamp,
        normalizedCommand: normalized,
      })
    ) {
      return;
    }

    // Parse first so reserved control words (סטטוס) bypass freshness/rate gates.
    const parsed = parseCommand(env.message, this.cfg.aliases);
    if (parsed.kind === 'control-reply' && parsed.word === 'סטטוס') {
      await this.reply(env, await this.statusMessage());
      this.audit?.log({
        ts: this.now(),
        sourceUuid: env.sourceUuid,
        intent: 'status',
        entity: undefined,
        result: 'status',
        latencyMs: undefined,
        reasonCode: undefined,
      });
      return;
    }

    // Help/menu — like status, always answered for authorized senders (even in
    // kill-switch safe mode); never a device action, so resolve before the gates.
    if (parsed.kind === 'control-reply' && (parsed.word === 'עזרה' || parsed.word === 'תפריט')) {
      await this.reply(env, this.cfg.aliases.helpText());
      this.audit?.log({
        ts: this.now(),
        sourceUuid: env.sourceUuid,
        intent: 'help',
        entity: undefined,
        result: 'help',
        latencyMs: undefined,
        reasonCode: undefined,
      });
      return;
    }

    // Item 1: כן/לא — confirm flow. Resolve before freshness/rate gates (confirm
    // lane is exempt from normal caps per §5) but still go through dedup above.
    if (parsed.kind === 'control-reply' && (parsed.word === 'כן' || parsed.word === 'לא')) {
      await this.handleConfirmReply(env, parsed.word as 'כן' | 'לא');
      return;
    }

    if (this.killSwitch.blocksCommands()) {
      await this.reply(env, REPLY.killed);
      this.audit?.log({
        ts: this.now(),
        sourceUuid: env.sourceUuid,
        intent: normalized,
        entity: undefined,
        result: 'rejected',
        latencyMs: undefined,
        reasonCode: 'kill-switch',
      });
      return;
    }

    // Freshness gate + future-timestamp guard (item 2).
    const fresh = checkFreshness({
      now: this.now(),
      envelopeTs: env.timestamp,
      tunables: this.cfg.tunables,
    });
    if (fresh.kind === 'stale') {
      await this.reply(env, REPLY.stale);
      this.audit?.log({
        ts: this.now(),
        sourceUuid: env.sourceUuid,
        intent: normalized,
        entity: undefined,
        result: 'rejected',
        latencyMs: undefined,
        reasonCode: 'stale',
      });
      return;
    }
    if (fresh.kind === 'clock-unhealthy') {
      // A future-dated envelope is a clock-disagreement safety event (design §5,
      // go-live gate 8): route to covers safe-mode, not a normal refusal. Covers
      // are disabled; lights are still operable but the command at hand is refused.
      // Fix item 8 (LOW): latch the detected future delta so the ongoing
      // coversEnabled() gate also reflects this clock disagreement consistently.
      const futureDeltaMs = env.timestamp - this.now();
      if (futureDeltaMs > 0) {
        this.latchedFutureEnvelope = { deltaMs: futureDeltaMs, at: this.now() };
      }
      await this.reply(env, REPLY.coversDisabledClock);
      this.audit?.log({
        ts: this.now(),
        sourceUuid: env.sourceUuid,
        intent: normalized,
        entity: undefined,
        result: 'rejected',
        latencyMs: undefined,
        reasonCode: 'clock-unhealthy',
      });
      return;
    }

    // Rate limit (commands; confirms use the confirm lane above).
    if (!this.rateLimiter.allowCommand(env.sourceUuid).allowed) {
      await this.reply(env, REPLY.rateLimited);
      this.audit?.log({
        ts: this.now(),
        sourceUuid: env.sourceUuid,
        intent: normalized,
        entity: undefined,
        result: 'rejected',
        latencyMs: undefined,
        reasonCode: 'rate-limited',
      });
      return;
    }

    switch (parsed.kind) {
      case 'no-verb':
        await this.reply(env, REPLY.menu);
        this.audit?.log({
          ts: this.now(),
          sourceUuid: env.sourceUuid,
          intent: normalized,
          entity: undefined,
          result: 'rejected',
          latencyMs: undefined,
          reasonCode: 'no-verb',
        });
        return;
      case 'control-reply':
        // Defensive fallback: every current reserved word (סטטוס, עזרה, תפריט,
        // כן, לא) is intercepted by a dedicated handler above, so this is reached
        // only if a future reserved word is added without one.
        await this.reply(env, REPLY.unrecognizedControlReply);
        this.audit?.log({
          ts: this.now(),
          sourceUuid: env.sourceUuid,
          intent: normalized,
          entity: undefined,
          result: 'rejected',
          latencyMs: undefined,
          reasonCode: 'unrecognized-control-reply',
        });
        return;
      case 'entity-unknown':
        await this.reply(env, `לא מכיר "${parsed.rejectedWord}". יעדים: ${parsed.validTargets.join(', ')}`);
        this.audit?.log({
          ts: this.now(),
          sourceUuid: env.sourceUuid,
          intent: normalized,
          entity: undefined,
          result: 'rejected',
          latencyMs: undefined,
          reasonCode: 'entity-unknown',
        });
        return;
      case 'ambiguous':
        await this.reply(env, `איזה? ${parsed.candidates.join(', ')}`);
        this.audit?.log({
          ts: this.now(),
          sourceUuid: env.sourceUuid,
          intent: normalized,
          entity: undefined,
          result: 'rejected',
          latencyMs: undefined,
          reasonCode: 'ambiguous',
        });
        return;
      case 'command':
        await this.dispatchCommand(env, parsed.verb, parsed.scope);
        return;
      case 'pause':
      case 'resume':
        await this.handleAutomationPause(env, parsed.kind);
        return;
    }
  }

  /**
   * השהה / המשך: start or cancel the HA automation-pause timer. The pausable
   * automations check that the timer is not running, so HA ends the pause by itself and
   * the bridge keeps no state. Not clock- or WS-gated (a single REST call); the
   * kill switch, freshness and rate limit above still apply.
   */
  private async handleAutomationPause(env: IncomingEnvelope, kind: 'pause' | 'resume'): Promise<void> {
    // The parser only yields pause/resume when the block is configured.
    const cfg = this.cfg.aliases.automationPause!;
    const call =
      kind === 'pause'
        ? await this.haRest.startTimer(cfg.timer, cfg.durationMinutes)
        : await this.haRest.cancelTimer(cfg.timer);
    // HA accepts a service call on a missing entity, so a 2xx alone could ack a
    // pause that never happened (e.g. a typo in the timer id): read the state back.
    let r = call;
    if (call.ok) {
      const states = await this.haRest.getStates([cfg.timer]);
      const want = kind === 'pause' ? 'active' : 'idle';
      if (states?.get(cfg.timer)?.state !== want) r = { ok: false, reason: 'failed' };
    }
    const message = !r.ok
      ? REPLY.failed
      : kind === 'resume'
        ? REPLY.resumed
        : `${REPLY.paused}${pauseDurationText(cfg.durationMinutes)}`;
    await this.reply(env, message);
    this.audit?.log({
      ts: this.now(),
      sourceUuid: env.sourceUuid,
      intent: `${kind} ${cfg.timer}`,
      entity: cfg.timer,
      result: r.ok ? 'issued' : 'failed',
      latencyMs: undefined,
      reasonCode: r.ok ? undefined : 'pause-failed',
    });
  }

  /**
   * Handle a כן/לא confirm reply (item 1).
   *
   * Uses the reserved confirm lane (exempt from normal caps, capped at 6/sender/min).
   * Looks up the sender's live pending_confirm commandId, validates it via the state
   * machine's context binding (same UUID + same action + live window), then executes
   * the resulting effects on כן or cancels on לא.
   */
  private async handleConfirmReply(env: IncomingEnvelope, word: 'כן' | 'לא'): Promise<void> {
    const commandId = this.pendingConfirm.get(env.sourceUuid);

    if (commandId === undefined) {
      // engageKill() drops pending confirms; say why a כן no longer does anything.
      if (word === 'כן' && this.killSwitch.blocksCommands()) {
        await this.reply(env, REPLY.killed);
        this.audit?.log({
          ts: this.now(),
          sourceUuid: env.sourceUuid,
          intent: word,
          entity: undefined,
          result: 'rejected',
          latencyMs: undefined,
          reasonCode: 'kill-switch',
        });
        return;
      }
      // No live pending_confirm for this sender: unrecognized control reply.
      await this.reply(env, REPLY.unrecognizedControlReply);
      this.audit?.log({
        ts: this.now(),
        sourceUuid: env.sourceUuid,
        intent: word,
        entity: undefined,
        result: 'rejected',
        latencyMs: undefined,
        reasonCode: 'unrecognized-control-reply',
      });
      return;
    }

    // Gate through the confirm lane (exempt from normal caps, but capped at 6/min).
    const laneDecision = this.rateLimiter.allowConfirm(env.sourceUuid);
    if (!laneDecision.allowed) {
      await this.reply(env, REPLY.rateLimited);
      this.audit?.log({
        ts: this.now(),
        sourceUuid: env.sourceUuid,
        intent: word,
        entity: undefined,
        result: 'rejected',
        latencyMs: undefined,
        reasonCode: 'confirm-spam',
      });
      return;
    }

    if (word === 'לא') {
      // Cancel: drop the pending record too, so tick() never reports it as failed.
      this.stateMachine.cancelPendingConfirm(commandId);
      this.pendingConfirm.delete(env.sourceUuid);
      await this.reply(env, REPLY.confirmCancelled);
      this.audit?.log({
        ts: this.now(),
        sourceUuid: env.sourceUuid,
        intent: word,
        entity: undefined,
        result: 'rejected',
        latencyMs: undefined,
        reasonCode: undefined,
        commandId,
      });
      return;
    }

    // Supersede guard: after a newer batch replaced an older prompt, a כן stamped
    // no later than that newer command was sent before it and arrived out of
    // order — it was meant for the old prompt, so don't let it confirm the new
    // batch. Both timestamps are sender-side; for the usual one-device sender they
    // share a clock. (A linked device with a fast clock can only cause a spurious
    // refusal until the prompt expires, never a wrong confirm.) The prompt stays
    // pending. It does not catch a כן sent after the newer command was sent.
    const batch = this.stateMachine.batchOf(commandId);
    if (batch?.supersedes && batch.submittedAt !== undefined && env.timestamp <= batch.submittedAt) {
      await this.reply(env, REPLY.requestChanged);
      this.audit?.log({
        ts: this.now(),
        sourceUuid: env.sourceUuid,
        intent: word,
        entity: undefined,
        result: 'rejected',
        latencyMs: undefined,
        reasonCode: 'superseded',
        commandId,
      });
      return;
    }

    // Snapshot the devices so any already at the target count as done (HA emits
    // nothing for a no-op), except a full cover open, which always runs. Read it
    // before the gate re-checks below so no await
    // separates those checks from the confirm.
    const snapshot = await this.haRest.getStates(this.stateMachine.entityIdsOf(commandId));

    // Fix item 3 (MED): Re-check safety gates at confirm time. A כן arriving
    // after the kill switch is engaged or WS/clock went unhealthy must NOT
    // actuate covers. The confirm lane is exempt from rate caps only — not from
    // safety gates (§5 kill-switch + fail-closed design).
    if (this.killSwitch.blocksCommands()) {
      this.dropPendingConfirm(env.sourceUuid, commandId);
      await this.reply(env, REPLY.killed);
      this.audit?.log({
        ts: this.now(),
        sourceUuid: env.sourceUuid,
        intent: word,
        entity: undefined,
        result: 'rejected',
        latencyMs: undefined,
        reasonCode: 'kill-switch',
        commandId,
      });
      return;
    }
    // Covers need WS + clock; lights and switches only need the WS (state tracking).
    const toggles = batch?.scope === 'all-toggles';
    if (toggles ? !this.wsGate.coversEnabled() : !this.coversEnabled()) {
      this.dropPendingConfirm(env.sourceUuid, commandId);
      await this.reply(env, toggles ? REPLY.noTracking : this.coverRefusalMessage());
      this.audit?.log({
        ts: this.now(),
        sourceUuid: env.sourceUuid,
        intent: word,
        entity: undefined,
        result: 'rejected',
        latencyMs: undefined,
        reasonCode: this.wsGate.coversEnabled() ? 'clock-unhealthy' : 'ws-down',
        commandId,
      });
      return;
    }

    // כבה/הדלק הכל: at most one confirmed action per min_interval_s (all senders).
    // Counted only for a כן that will actually confirm, so a cancelled, expired or
    // rejected one costs nothing; when refused the prompt stays pending for a retry.
    // (isAwaitingConfirm and confirm read the clock separately; a deadline crossed
    // in between would only waste one interval, never issue anything.)
    if (
      toggles &&
      this.stateMachine.isAwaitingConfirm(commandId) &&
      !this.rateLimiter.allowAllToggles(this.cfg.aliases.allTogglesMinIntervalMs).allowed
    ) {
      await this.reply(env, REPLY.rateLimited);
      this.audit?.log({
        ts: this.now(),
        sourceUuid: env.sourceUuid,
        intent: word,
        entity: undefined,
        result: 'rejected',
        latencyMs: undefined,
        reasonCode: 'rate-limited',
        commandId,
      });
      return;
    }

    // כן: context-bound confirm through the state machine.
    const result = this.stateMachine.confirm(commandId, env.sourceUuid, snapshot);
    if (!result.accepted) {
      // The state machine rejected it (expired, wrong sender, already resolved,
      // or superseded by a newer batch while the snapshot was read).
      this.dropPendingConfirm(env.sourceUuid, commandId);
      await this.reply(env, REPLY.unrecognizedControlReply);
      this.audit?.log({
        ts: this.now(),
        sourceUuid: env.sourceUuid,
        intent: word,
        entity: undefined,
        result: 'rejected',
        latencyMs: undefined,
        reasonCode: 'unrecognized-control-reply',
        commandId,
      });
      return;
    }

    // Confirmed: clear the pending binding and execute effects (issue all covers).
    this.dropPendingConfirm(env.sourceUuid, commandId);
    await this.runEffects(result.effects);
    this.audit?.log({
      ts: this.now(),
      sourceUuid: env.sourceUuid,
      intent: word,
      entity: undefined,
      result: 'issued',
      latencyMs: undefined,
      reasonCode: undefined,
      commandId,
    });
  }

  /** Clear a sender's pending confirm only if it still points at this command. */
  private dropPendingConfirm(sourceUuid: string, commandId: string): void {
    if (this.pendingConfirm.get(sourceUuid) === commandId) this.pendingConfirm.delete(sourceUuid);
  }

  private async dispatchCommand(env: IncomingEnvelope, verb: Verb, scope: Scope): Promise<void> {
    if (scope.type === 'entity') {
      const entity = this.cfg.aliases.entities.get(scope.entityId);
      if (!entity) {
        await this.reply(env, REPLY.menu);
        return;
      }
      // Covers are gated by WS health + clock health (fail-closed).
      if (entity.type === 'cover' && !this.coversEnabled()) {
        await this.reply(env, this.coverRefusalMessage());
        this.audit?.log({
          ts: this.now(),
          sourceUuid: env.sourceUuid,
          intent: `${verb} ${entity.entityId}`,
          entity: entity.entityId,
          result: 'rejected',
          latencyMs: undefined,
          reasonCode: this.wsGate.coversEnabled() ? 'clock-unhealthy' : 'ws-down',
        });
        return;
      }

      const effectiveVerb = baseVerb(verb);
      // Audit keeps on_long distinct; everything else logs the base verb as before.
      const intent = `${verb === 'on_long' ? verb : effectiveVerb} ${entity.entityId}`;
      // A preset (open_to/close_to) verb with a configured target drives the cover
      // through the household script; an unset target falls through to full open/close.
      const target = this.targetFor(entity, verb);
      if (target) {
        // Read the live position and refuse a move that would reverse direction
        // (issue #1 reversal guard) — the household script guards too, but the
        // bridge pre-check lets a no-op reply distinctly instead of timing out.
        const current = await this.haRest.getCoverPosition(entity.entityId);
        if (current === undefined) {
          await this.reply(env, REPLY.positionUnknown);
          this.audit?.log({
            ts: this.now(),
            sourceUuid: env.sourceUuid,
            intent,
            entity: entity.entityId,
            result: 'rejected',
            latencyMs: undefined,
            reasonCode: 'position-unknown',
          });
          return;
        }
        // A target is only produced for the open_to/close_to verbs, so the
        // direction here is unambiguous.
        const direction = verb === 'open_to' ? 'open' : 'close';
        if (!shouldMove(direction, current, target)) {
          await this.reply(env, REPLY.alreadyThere);
          this.audit?.log({
            ts: this.now(),
            sourceUuid: env.sourceUuid,
            intent,
            entity: entity.entityId,
            result: 'rejected',
            latencyMs: undefined,
            reasonCode: 'noop-already-there',
          });
          return;
        }
      }

      if (verb === 'on_long') {
        // Flag the long timer in HA before the light goes on, so the household
        // auto-off automation sees it. The automation clears it when the light goes off.
        const reject = async (message: string, result: 'rejected' | 'failed', reasonCode: AuditReasonCode) => {
          await this.reply(env, message);
          this.audit?.log({
            ts: this.now(),
            sourceUuid: env.sourceUuid,
            intent,
            entity: entity.entityId,
            result,
            latencyMs: undefined,
            reasonCode,
          });
        };
        if (entity.longTimerHelper === undefined) {
          return reject(REPLY.noLongTimer, 'rejected', 'no-long-timer');
        }
        const flagged = await this.haRest.turnOnHelper(entity.longTimerHelper);
        if (!flagged.ok) return reject(REPLY.failed, 'failed', 'long-timer-helper-failed');
      }

      // Snapshot first: a device already at the target emits no state_changed.
      const snapshot = await this.haRest.getStates([entity.entityId]);
      // The read awaited: re-check the gates that may have closed meanwhile.
      if (this.killSwitch.blocksCommands()) {
        await this.reply(env, REPLY.killed);
        this.audit?.log({
          ts: this.now(),
          sourceUuid: env.sourceUuid,
          intent,
          entity: entity.entityId,
          result: 'rejected',
          latencyMs: undefined,
          reasonCode: 'kill-switch',
        });
        return;
      }
      if (entity.type === 'cover' && !this.coversEnabled()) {
        await this.reply(env, this.coverRefusalMessage());
        this.audit?.log({
          ts: this.now(),
          sourceUuid: env.sourceUuid,
          intent,
          entity: entity.entityId,
          result: 'rejected',
          latencyMs: undefined,
          reasonCode: this.wsGate.coversEnabled() ? 'clock-unhealthy' : 'ws-down',
        });
        return;
      }

      const commandId = this.genCommandId();
      this.replyTo.set(commandId, { uuid: env.sourceUuid, number: env.sourceNumber ?? '' });
      const ref = toRef(entity, target);
      const effects = this.stateMachine.submit({
        commandId,
        sourceUuid: env.sourceUuid,
        verb: effectiveVerb,
        entity: ref,
        snapshot,
      });
      await this.runEffects(effects);
      this.audit?.log({
        ts: this.now(),
        sourceUuid: env.sourceUuid,
        intent,
        entity: entity.entityId,
        result: 'issued',
        latencyMs: undefined,
        reasonCode: undefined,
        commandId,
      });
    } else if (scope.type === 'all-covers') {
      // all-covers: confirm-gated, also fail-closed on WS/clock.
      if (!this.coversEnabled()) {
        await this.reply(env, this.coverRefusalMessage());
        this.audit?.log({
          ts: this.now(),
          sourceUuid: env.sourceUuid,
          intent: `${verb} all-covers`,
          entity: undefined,
          result: 'rejected',
          latencyMs: undefined,
          reasonCode: this.wsGate.coversEnabled() ? 'clock-unhealthy' : 'ws-down',
        });
        return;
      }
      // Each cover carries its own preset target (open_to/close_to); covers with no
      // configured target for this direction fall back to full open/close. The HA
      // script guards direction per cover, so the batch needs no live-position read.
      const entities = this.cfg.aliases.coverEntityIds().map((id) => {
        const e = this.cfg.aliases.entities.get(id)!;
        return toRef(e, this.targetFor(e, verb));
      });
      await this.submitBatch(env, verb, 'all-covers', entities);
    } else {
      await this.dispatchAllToggles(env, verb);
    }
  }

  /**
   * כבה הכל / הדלק הכל: every light and switch (on: lights + all_on switches).
   * Confirm-gated like תריסים but not clock-gated; refused while the WebSocket is
   * down (no state tracking). The rate limit applies at כן (see handleConfirmReply),
   * so a cancelled or expired prompt costs nothing.
   */
  private async dispatchAllToggles(env: IncomingEnvelope, verb: Verb): Promise<void> {
    const reject = async (message: string, reasonCode: AuditReasonCode): Promise<void> => {
      await this.reply(env, message);
      this.audit?.log({
        ts: this.now(),
        sourceUuid: env.sourceUuid,
        intent: `${verb} all-toggles`,
        entity: undefined,
        result: 'rejected',
        latencyMs: undefined,
        reasonCode,
      });
    };
    if (verb !== 'on' && verb !== 'off') return reject(REPLY.allTogglesVerbs, 'unsupported-verb');
    if (!this.wsGate.coversEnabled()) return reject(REPLY.noTracking, 'ws-down');
    const ids = this.cfg.aliases.toggleEntityIds(verb);
    // e.g. הדלק הכל with no lights and no all_on switch: nothing to prompt for.
    if (ids.length === 0) return reject(REPLY.nothingToTurnOn, 'nothing-to-do');
    const entities = ids.map((id) => toRef(this.cfg.aliases.entities.get(id)!));
    await this.submitBatch(env, verb, 'all-toggles', entities);
  }

  /** Prompt for a confirm-gated batch, superseding the sender's earlier pending one. */
  private async submitBatch(
    env: IncomingEnvelope,
    verb: Verb,
    scope: BatchScope,
    entities: EntityRef[],
  ): Promise<void> {
    // Fix item 6: if this sender already has a pending_confirm, cancel the
    // prior command cleanly so it does not emit a spurious failure reply ~20s
    // later. The new command supersedes the old one.
    // An entry whose prompt already expired (even if tick() hasn't processed it
    // yet) is stale, not a supersede.
    const pendingId = this.pendingConfirm.get(env.sourceUuid);
    this.pendingConfirm.delete(env.sourceUuid);
    const priorCommandId =
      pendingId !== undefined && this.stateMachine.isAwaitingConfirm(pendingId) ? pendingId : undefined;
    if (priorCommandId !== undefined) {
      this.stateMachine.cancelPendingConfirm(priorCommandId);
      this.audit?.log({
        ts: this.now(),
        sourceUuid: env.sourceUuid,
        intent: 'confirm',
        entity: undefined,
        result: 'rejected',
        latencyMs: undefined,
        reasonCode: 'superseded',
        commandId: priorCommandId,
      });
    }

    const commandId = this.genCommandId();
    this.replyTo.set(commandId, { uuid: env.sourceUuid, number: env.sourceNumber ?? '' });
    const effects = this.stateMachine.submitAll({
      commandId,
      sourceUuid: env.sourceUuid,
      verb: baseVerb(verb),
      entities,
      scope,
      submittedAt: env.timestamp,
      supersedes: priorCommandId !== undefined,
    });
    // Register the pending confirm so handleConfirmReply can resolve it (item 1).
    this.pendingConfirm.set(env.sourceUuid, commandId);
    await this.runEffects(effects);
    this.audit?.log({
      ts: this.now(),
      sourceUuid: env.sourceUuid,
      intent: `${verb} ${scope}`,
      entity: undefined,
      result: 'confirm_prompt',
      latencyMs: undefined,
      reasonCode: undefined,
      commandId,
    });
  }

  /** Forward an observed HA state into the state machine; reply on resolution. */
  async onStateChanged(entityId: string, state: string, position?: number): Promise<void> {
    const effects = this.stateMachine.observeState(entityId, state, position);
    await this.runEffects(effects);
  }

  /** Time-driven transitions (timeouts, expiries); reply on resolution. */
  async tick(): Promise<void> {
    this.dedup.sweep();
    const effects = this.stateMachine.tick();
    await this.runEffects(effects);
    for (const commandId of this.stateMachine.prune()) this.replyTo.delete(commandId);
  }

  private async runEffects(effects: Effect[]): Promise<void> {
    for (const e of effects) {
      // A batch issues one HA call at a time and envelopes run concurrently, so by
      // the time a call's turn comes its device may be done already (snapshot),
      // taken over by a newer command, or dropped by the kill switch. Only call HA
      // for devices this command is still waiting on. Stops always go out.
      if (
        (e.kind === 'issue-cover' || e.kind === 'issue-cover-position' || e.kind === 'issue-toggle') &&
        !this.stateMachine.isPending(e.commandId, e.entityId)
      ) {
        continue;
      }
      switch (e.kind) {
        case 'issue-cover': {
          this.stateMachine.markDispatched(e.commandId, e.entityId);
          const r = await this.haRest.callCover(e.entityId, e.verb);
          if (!r.ok) {
            // Fix item 4: use per-entity failure so one failed cover does not
            // drop tracking of the other covers in an all-covers command.
            const failEffects = this.stateMachine.markEntityIssueFailed(e.commandId, e.entityId);
            await this.runEffects(failEffects);
          }
          break;
        }
        case 'issue-cover-position': {
          const script =
            e.scriptDirection === 'open'
              ? this.cfg.aliases.positionScripts?.open
              : this.cfg.aliases.positionScripts?.close;
          // positionScripts is guaranteed present whenever a preset target exists
          // (validated at config load), so an issued position effect always has a script.
          const r = script
            ? await this.haRest.callPositionScript(script, [e.entityId], e.position)
            : ({ ok: false, reason: 'failed' } as const);
          if (!r.ok) {
            const failEffects = this.stateMachine.markEntityIssueFailed(e.commandId, e.entityId);
            await this.runEffects(failEffects);
          }
          break;
        }
        case 'issue-cover-stop':
          await this.haRest.callCover(e.entityId, 'stop');
          break;
        case 'issue-toggle': {
          const r = await this.haRest.callToggle(e.domain, e.entityId, e.verb);
          if (!r.ok) {
            const failEffects = this.stateMachine.markEntityIssueFailed(e.commandId, e.entityId);
            await this.runEffects(failEffects);
          }
          break;
        }
        case 'reply-progress':
          await this.replyToCommand(e.commandId, REPLY.progress);
          break;
        case 'reply-success':
          await this.replyToCommand(e.commandId, REPLY.success);
          this.audit?.log({
            ts: this.now(),
            sourceUuid: this.replyTo.get(e.commandId)?.uuid ?? '',
            intent: 'completion',
            entity: undefined,
            result: 'observed_target',
            latencyMs: undefined,
            reasonCode: undefined,
            commandId: e.commandId,
          });
          break;
        case 'reply-timeout':
          await this.replyToCommand(e.commandId, `${e.entityId} לא הגיב. בדוק ידנית.`);
          this.audit?.log({
            ts: this.now(),
            sourceUuid: this.replyTo.get(e.commandId)?.uuid ?? '',
            intent: 'completion',
            entity: e.entityId,
            result: 'timeout',
            latencyMs: undefined,
            reasonCode: undefined,
            commandId: e.commandId,
          });
          break;
        case 'reply-failed':
          await this.replyToCommand(e.commandId, REPLY.failed);
          this.audit?.log({
            ts: this.now(),
            sourceUuid: this.replyTo.get(e.commandId)?.uuid ?? '',
            intent: 'completion',
            entity: undefined,
            result: 'failed',
            latencyMs: undefined,
            reasonCode: undefined,
            commandId: e.commandId,
          });
          break;
        case 'reply-summary': {
          await this.replyToCommand(e.commandId, this.summaryText(e.done, e.failed, e.timedOut));
          const sourceUuid = this.replyTo.get(e.commandId)?.uuid ?? '';
          for (const entity of e.failed) {
            this.audit?.log({
              ts: this.now(),
              sourceUuid,
              intent: 'completion',
              entity,
              result: 'failed',
              latencyMs: undefined,
              reasonCode: 'entity-issue-failed',
              commandId: e.commandId,
            });
          }
          for (const entity of e.timedOut) {
            this.audit?.log({
              ts: this.now(),
              sourceUuid,
              intent: 'completion',
              entity,
              result: 'timeout',
              latencyMs: undefined,
              reasonCode: undefined,
              commandId: e.commandId,
            });
          }
          this.audit?.log({
            ts: this.now(),
            sourceUuid,
            intent: 'completion',
            entity: undefined,
            result: e.timedOut.length > 0 ? 'timeout' : e.failed.length > 0 ? 'failed' : 'observed_target',
            latencyMs: undefined,
            reasonCode: 'summary',
            commandId: e.commandId,
          });
          break;
        }
        case 'reply-preempted':
          await this.replyToCommand(e.commandId, REPLY.preempted);
          this.audit?.log({
            ts: this.now(),
            sourceUuid: this.replyTo.get(e.commandId)?.uuid ?? '',
            intent: 'completion',
            entity: undefined,
            result: 'preempted',
            latencyMs: undefined,
            reasonCode: undefined,
            commandId: e.commandId,
          });
          break;
        case 'reply-confirm-prompt': {
          const action = (e.preset ? PRESET_PROMPT_VERB[e.verb] : undefined) ?? PROMPT_VERB[e.verb];
          const devices = e.scope === 'all-toggles' ? 'האורות והמתגים' : 'התריסים';
          await this.replyToCommand(e.commandId, `${action} את כל ${e.count} ${devices}? כן/לא`);
          break;
        }
      }
    }
  }

  /**
   * One reply for a finished multi-device command, naming devices by their first
   * alias in config order: `בוצע`, `בוצע, חוץ מ: …`, or `הפעולה נכשלה: …`.
   */
  private summaryText(done: string[], failed: string[], timedOut: string[]): string {
    const problems: string[] = [];
    for (const entity of this.cfg.aliases.entities.values()) {
      const name = entity.aliases[0] ?? entity.canonical;
      if (timedOut.includes(entity.entityId)) problems.push(`${name} (לא הגיב)`);
      else if (failed.includes(entity.entityId)) problems.push(`${name} (נכשל)`);
    }
    if (problems.length === 0) return REPLY.success;
    const list = problems.join(', ');
    return done.length > 0 ? `${REPLY.success}, חוץ מ: ${list}` : `${REPLY.failed}: ${list}`;
  }

  private coversEnabled(): boolean {
    if (!this.wsGate.coversEnabled()) return false;
    return this.clockHealth().coversEnabled;
  }

  /**
   * Evaluate clock health, threading the current envelope's future-timestamp delta
   * when available (item 2 / fix item 8). Called from `coversEnabled()` for the
   * ongoing gate and also for `statusMessage()`.
   *
   * Fix item 8 (LOW): `latchedFutureEnvelope` is threaded in so that a
   * future-timestamp detection (per-envelope path) is reflected consistently in
   * the ongoing coversEnabled() evaluation — matching NTP-skew semantics.
   * The latch is released once a good reference check lands after it was set:
   * the reference has then vouched for the local clock, so the disagreement was
   * the sender's clock, which the freshness gate keeps refusing per-envelope.
   * A caller can pass an explicit futureEnvelopeMs to override the latch.
   */
  private clockHealth(futureEnvelopeMs?: number) {
    const snap = this.clock.snapshot();
    if (this.latchedFutureEnvelope && snap.lastGoodCheckAt > this.latchedFutureEnvelope.at) {
      this.latchedFutureEnvelope = undefined;
    }
    return evaluateClockHealth({
      now: this.now(),
      skewSampleMs: snap.skewSampleMs,
      lastGoodCheckAt: snap.lastGoodCheckAt,
      allReferencesUnreachable: snap.allReferencesUnreachable,
      futureEnvelopeMs: futureEnvelopeMs ?? this.latchedFutureEnvelope?.deltaMs,
      tunables: this.cfg.tunables,
    });
  }

  /**
   * Resolve the preset target for a cover under a verb. Returns undefined for
   * lights, non-preset verbs, or a cover with no configured position for that
   * direction (so the command falls through to full open/close).
   */
  private targetFor(entity: EntityDef, verb: Verb): PositionTarget | undefined {
    if (entity.type !== 'cover') return undefined;
    const position =
      verb === 'open_to'
        ? entity.openPosition
        : verb === 'close_to'
          ? entity.closePosition
          : undefined;
    if (position === undefined) return undefined;
    const tolerancePercent =
      entity.tolerancePercent ??
      this.cfg.aliases.positionScripts?.defaultTolerancePercent ??
      DEFAULT_TOLERANCE_PERCENT;
    return { position, tolerancePercent };
  }

  private coverRefusalMessage(): string {
    if (!this.wsGate.coversEnabled()) return REPLY.coversDisabledWs;
    return REPLY.coversDisabledClock;
  }

  /**
   * Health line (computed before any HA call, so it always goes out) plus the
   * per-device section. The device read never fails the reply.
   */
  private async statusMessage(): Promise<string> {
    const health = this.healthLine();
    const entities: DeviceEntry[] = [];
    for (const e of this.cfg.aliases.entities.values()) {
      entities.push({ name: e.aliases[0] ?? e.canonical, type: e.type, entityId: e.entityId });
    }
    if (entities.length === 0) return health;
    let snapshots: ReadonlyMap<string, EntitySnapshot> | undefined;
    try {
      snapshots = await this.deviceSnapshot(entities.map((e) => e.entityId));
    } catch {
      snapshots = undefined;
    }
    return `${health}\n\n${formatDevices(entities, snapshots)}`;
  }

  /**
   * Single-flight + short cache around the HA state read: סטטוס bypasses the rate
   * gate and envelopes are handled concurrently, so without this N messages would
   * fan out into N parallel reads of every entity (security review, finding #1).
   */
  private deviceSnapshot(
    entityIds: readonly string[],
  ): Promise<ReadonlyMap<string, EntitySnapshot> | undefined> {
    if (this.statusCache && this.now() - this.statusCache.at < STATUS_CACHE_MS) {
      return Promise.resolve(this.statusCache.snapshots);
    }
    if (!this.statusInFlight) {
      this.statusInFlight = this.haRest
        .getStates(entityIds)
        .then((snapshots) => {
          this.statusCache = { at: this.now(), snapshots };
          return snapshots;
        })
        .finally(() => {
          this.statusInFlight = undefined;
        });
    }
    return this.statusInFlight;
  }

  private healthLine(): string {
    const clock = this.clockHealth();
    let reason: CoversDisabledReason | undefined;
    if (!this.wsGate.coversEnabled()) reason = 'ws-down';
    else if (clock.status === 'unhealthy') reason = CLOCK_REASON_LABEL[clock.reason];
    return formatStatus(
      buildStatus({
        wsHealthy: this.wsGate.coversEnabled(),
        clockHealthy: clock.status === 'healthy',
        killEngaged: this.killSwitch.engaged(),
        coversEnabled: this.coversEnabled() && !this.killSwitch.engaged(),
        coversDisabledReason: this.killSwitch.engaged() ? 'kill-switch' : reason,
      }),
    );
  }

  private async replyToCommand(commandId: string, message: string): Promise<void> {
    const target = this.replyTo.get(commandId);
    if (!target) return;
    await this.signal.send(target.uuid, target.number, message);
  }

  private async reply(env: IncomingEnvelope, message: string): Promise<void> {
    await this.signal.send(env.sourceUuid, env.sourceNumber ?? '', message);
  }
}

/** How long one סטטוס device snapshot is reused before HA is read again. */
const STATUS_CACHE_MS = 3_000;

/** Infinitive for a batch confirm prompt ("לסגור את כל …?"). */
const PROMPT_VERB: Record<CoverVerb | ToggleVerb, string> = {
  open: 'לפתוח',
  close: 'לסגור',
  stop: 'לעצור',
  on: 'להדליק',
  off: 'לכבות',
};

/** A batch that drives covers to configured positions (open_to / close_to). */
const PRESET_PROMPT_VERB: Partial<Record<CoverVerb | ToggleVerb, string>> = {
  open: 'להרים',
  close: 'להוריד',
};

/** Status label per clock-unhealthy cause, so סטטוס reports the real reason. */
const CLOCK_REASON_LABEL: Record<ClockUnhealthyReason, CoversDisabledReason> = {
  skew: 'clock-skew',
  'future-timestamp': 'clock-future',
  'offline-grace-expired': 'clock-offline',
};

function toRef(entity: EntityDef, target?: PositionTarget): EntityRef {
  const base = {
    entityId: entity.entityId,
    type: entity.type,
    completionTimeoutMs: entity.completionTimeoutMs,
  };
  return target ? { ...base, target } : base;
}

/** " לשעה" / " ל-5 שעות" / " ל-90 דקות"; empty when the timer's own duration applies. */
function pauseDurationText(minutes: number | undefined): string {
  if (minutes === undefined) return '';
  if (minutes % 60 !== 0) return ` ל-${minutes} דקות`;
  const hours = minutes / 60;
  return hours === 1 ? ' לשעה' : ` ל-${hours} שעות`;
}

/** Map a (possibly preset) verb to its base actuation direction. */
function baseVerb(verb: Verb): CoverVerb | ToggleVerb {
  if (verb === 'open_to') return 'open';
  if (verb === 'close_to') return 'close';
  if (verb === 'on_long') return 'on';
  return verb;
}

/**
 * Reversal guard (issue #1): a preset move fires only when the target is more than
 * tolerance away in the requested direction. `open` raises the position toward the
 * target; `close` lowers it. Already-there or wrong-direction is a no-op.
 */
function shouldMove(direction: 'open' | 'close', current: number, target: PositionTarget): boolean {
  return direction === 'open'
    ? target.position - current > target.tolerancePercent
    : current - target.position > target.tolerancePercent;
}
