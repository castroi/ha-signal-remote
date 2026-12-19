/**
 * Home Assistant REST adapter (design §7, §6 A02/A03).
 *
 * Issues service calls over HTTP only — never shell strings. The long-lived token
 * is sent in the Authorization header and is never logged or echoed in errors.
 * Any non-2xx or transport error maps to a `failed` result so the state machine
 * never produces a false success ack.
 */

// CoverVerb, ToggleVerb and ToggleDomain are the canonical declarations in
// state-machine.ts; import and re-export from there to keep a single definition
// (item 11).
import type { CoverVerb, ToggleDomain, ToggleVerb } from '../core/state-machine.js';
export type { CoverVerb, ToggleDomain, ToggleVerb };
import type { EntitySnapshot } from '../core/status.js';

/** Per-read timeout for status snapshots — short so סטטוס stays responsive when HA is down. */
const STATE_READ_TIMEOUT_MS = 3_000;

export type HaCallResult = { ok: true } | { ok: false; reason: 'failed' };

const COVER_SERVICE: Record<CoverVerb, string> = {
  open: 'open_cover',
  close: 'close_cover',
  stop: 'stop_cover',
};

const TOGGLE_SERVICE: Record<ToggleVerb, string> = {
  on: 'turn_on',
  off: 'turn_off',
};

export interface HaRestOptions {
  readonly baseUrl: string;
  readonly token: string;
  /** Injectable for tests; defaults to global fetch. */
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
}

export class HaRestClient {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(opts: HaRestOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/$/, '');
    this.token = opts.token;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.timeoutMs = opts.timeoutMs ?? 10_000;
  }

  callCover(entityId: string, verb: CoverVerb): Promise<HaCallResult> {
    return this.callService('cover', COVER_SERVICE[verb], entityId);
  }

  /** turn_on / turn_off for the single-stage toggle domains (light, switch). */
  callToggle(domain: ToggleDomain, entityId: string, verb: ToggleVerb): Promise<HaCallResult> {
    return this.callService(domain, TOGGLE_SERVICE[verb], entityId);
  }

  /** Turn on an `input_boolean` helper (the long-timer flag for on_long). */
  turnOnHelper(entityId: string): Promise<HaCallResult> {
    return this.callService('input_boolean', 'turn_on', entityId);
  }

  /** Start an HA timer, with an explicit duration (minutes) when given. */
  startTimer(entityId: string, durationMinutes?: number): Promise<HaCallResult> {
    return this.post(`${this.baseUrl}/api/services/timer/start`, {
      entity_id: entityId,
      ...(durationMinutes !== undefined ? { duration: hhmmss(durationMinutes) } : {}),
    });
  }

  /** Cancel an HA timer (back to idle). Harmless when it is already idle. */
  cancelTimer(entityId: string): Promise<HaCallResult> {
    return this.callService('timer', 'cancel', entityId);
  }

  /**
   * Read a cover's live `attributes.current_position` (0–100) via the state endpoint.
   * Returns undefined on any non-2xx, transport error, or a cover that does not report
   * a position — callers must fail-closed (refuse) rather than guess in that case.
   */
  async getCoverPosition(entityId: string): Promise<number | undefined> {
    const url = `${this.baseUrl}/api/states/${encodeURIComponent(entityId)}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await this.fetchImpl(url, {
        method: 'GET',
        headers: { authorization: `Bearer ${this.token}` },
        signal: controller.signal,
      });
      if (!res.ok) return undefined;
      const body = (await res.json()) as { attributes?: { current_position?: number } };
      return body.attributes?.current_position;
    } catch {
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Read the live state of each entity (one GET per id, in parallel) for `סטטוס`.
   * The body is untrusted: an entry is kept only when `state` is a string, and
   * `position` only when `current_position` is an integer 0–100. A failed read just
   * omits that id; returns undefined when every read failed (HA unreachable).
   */
  async getStates(entityIds: readonly string[]): Promise<Map<string, EntitySnapshot> | undefined> {
    const results = await Promise.all(
      entityIds.map(async (id) => [id, await this.readState(id)] as const),
    );
    const states = new Map<string, EntitySnapshot>();
    for (const [id, snap] of results) if (snap) states.set(id, snap);
    return states.size > 0 ? states : undefined;
  }

  private async readState(entityId: string): Promise<EntitySnapshot | undefined> {
    const url = `${this.baseUrl}/api/states/${encodeURIComponent(entityId)}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), STATE_READ_TIMEOUT_MS);
    try {
      const res = await this.fetchImpl(url, {
        method: 'GET',
        headers: { authorization: `Bearer ${this.token}` },
        signal: controller.signal,
      });
      if (!res.ok) return undefined;
      const body = (await res.json()) as { state?: unknown; attributes?: { current_position?: unknown } };
      if (typeof body.state !== 'string') return undefined;
      const pos = body.attributes?.current_position;
      return Number.isInteger(pos) && (pos as number) >= 0 && (pos as number) <= 100
        ? { state: body.state, position: pos as number }
        : { state: body.state };
    } catch {
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Drive covers to a preset position by invoking the household's HA script
   * (`script.turn_on`). The entity list and target position are nested under
   * `variables` so the cover list is never mistaken for the service target.
   */
  callPositionScript(
    scriptEntityId: string,
    entityIds: readonly string[],
    position: number,
  ): Promise<HaCallResult> {
    return this.post(`${this.baseUrl}/api/services/script/turn_on`, {
      entity_id: scriptEntityId,
      variables: { entity_id: entityIds, position },
    });
  }

  private callService(domain: string, service: string, entityId: string): Promise<HaCallResult> {
    return this.post(`${this.baseUrl}/api/services/${domain}/${service}`, { entity_id: entityId });
  }

  private async post(url: string, body: unknown): Promise<HaCallResult> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await this.fetchImpl(url, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${this.token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (!res.ok) {
        // Deliberately do not include response body or token in the result.
        return { ok: false, reason: 'failed' };
      }
      return { ok: true };
    } catch {
      return { ok: false, reason: 'failed' };
    } finally {
      clearTimeout(timer);
    }
  }
}

/** Minutes as the HH:MM:SS time period HA's timer.start accepts. */
function hhmmss(minutes: number): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}:00`;
}
