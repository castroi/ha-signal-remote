import { readFileSync } from 'node:fs';
import { parse as parseYaml } from 'yaml';
import { normalize } from '../core/normalize.js';

/**
 * All §9 tunables with their stated initial defaults. Every value is "tune on
 * hardware" but the defaults here must match the design doc exactly.
 */
export interface RateLimitRule {
  readonly max: number;
  readonly windowMs: number;
}

export interface Tunables {
  readonly freshnessWindowMs: number;
  readonly futureToleranceMs: number;
  readonly dedupTtlMs: number;
  readonly wsHealthyDebounceMs: number;
  readonly haReconnectDecisionWindowMs: number;
  readonly reconnectBackoffMinMs: number;
  readonly reconnectBackoffMaxMs: number;
  readonly rateLimitPerSender: RateLimitRule;
  readonly rateLimitGlobal: RateLimitRule;
  readonly confirmLanePerSenderPerMin: number;
  readonly clockSkewThresholdMs: number;
  readonly clockOfflineGraceMs: number;
  readonly confirmExpiryMs: number;
}

export const DEFAULT_TUNABLES: Tunables = {
  freshnessWindowMs: 30_000,
  futureToleranceMs: 10_000,
  dedupTtlMs: 90_000,
  wsHealthyDebounceMs: 10_000,
  haReconnectDecisionWindowMs: 30_000,
  reconnectBackoffMinMs: 1_000,
  reconnectBackoffMaxMs: 30_000,
  rateLimitPerSender: { max: 5, windowMs: 30_000 },
  rateLimitGlobal: { max: 15, windowMs: 30_000 },
  confirmLanePerSenderPerMin: 6,
  clockSkewThresholdMs: 30_000,
  clockOfflineGraceMs: 3_600_000,
  confirmExpiryMs: 20_000,
};

/** Reserved control words — never parsed as device names (design §4). */
export const RESERVED_WORDS: ReadonlySet<string> = new Set([
  'כן',
  'לא',
  'תפריט',
  'עזרה',
  'סטטוס',
  'תריסים',
]);

export type EntityType = 'cover' | 'light' | 'switch';
export type Verb =
  | 'open'
  | 'close'
  | 'stop'
  | 'on'
  | 'off'
  | 'open_to'
  | 'close_to'
  | 'on_long';

export interface EntityDef {
  readonly canonical: string;
  readonly type: EntityType;
  readonly entityId: string;
  readonly completionTimeoutMs: number;
  readonly aliases: readonly string[];
  /** Target position (0–100) for the open_to verb; undefined = no preset (full-only). */
  readonly openPosition?: number | undefined;
  /** Target position (0–100) for the close_to verb; undefined = no preset (full-only). */
  readonly closePosition?: number | undefined;
  /** Completion tolerance band (%); resolved from per-cover override or the script default. */
  readonly tolerancePercent?: number | undefined;
  /** Switches only: also turned on by the all-toggles scope (`הדלק הכל`). */
  readonly allOn?: boolean | undefined;
  /**
   * Lights and switches only: an `input_boolean` the bridge turns on before an
   * on_long command, so the household auto-off automation uses its long timer.
   */
  readonly longTimerHelper?: string | undefined;
}

/** Default completion tolerance band (%) when neither per-cover nor script-level override is set. */
export const DEFAULT_TOLERANCE_PERCENT = 3;

/**
 * Fallback help/menu text when the alias table has no `messages.help`. `{rooms}`,
 * `{lights}` and `{switches}` are filled at render time from the configured
 * entities so the device list never drifts, and `{all}` with the all-toggles
 * scope word; a line whose placeholder resolves to empty is dropped.
 */
export const DEFAULT_HELP_TEMPLATE = [
  '🪟 תריסים — "פתח" / "סגור" / "עצור" + חדר',
  'חדרים: {rooms}',
  '',
  '📐 מצב שמור — "העלה" / "הנמך" + חדר',
  '',
  '💡 אורות — "הדלק" / "כבה" + שם',
  'אורות: {lights}',
  '⏳ טיימר ארוך — "הדלק ארוך" + שם: {long}',
  '⏸️ השהיית אוטומציות — "{pause}" / "{resume}"',
  '',
  '🔌 מתגים — "הדלק" / "כבה" + שם',
  'מתגים: {switches}',
  '',
  '🏠 כל התריסים — שלח "תריסים", ואז כן / לא',
  '🏠 כל האורות והמתגים — "כבה {all}" / "הדלק {all}", ואז כן / לא',
  'ℹ️ מצב המערכת — שלח "סטטוס"',
].join('\n');

/** HA entity-id shape: `domain.object_id` (lowercase letters/underscore . lowercase alphanumeric/underscore). */
const ENTITY_ID_RE = /^[a-z_]+\.[a-z0-9_]+$/;

/** The HA scripts the bridge calls to drive covers to a preset position (design issue #1). */
export interface PositionScripts {
  readonly open: string;
  readonly close: string;
  readonly defaultTolerancePercent: number;
}

/**
 * Pause the household's pausable HA automations by starting an HA `timer`; the
 * automations check that the timer is idle, so the pause ends by itself.
 */
export interface AutomationPause {
  readonly timer: string;
  /** Timer duration sent with timer.start; undefined = the helper's own duration. */
  readonly durationMinutes: number | undefined;
  /** Normalized single-word commands. */
  readonly pauseWord: string;
  readonly resumeWord: string;
  /** The words as configured, for help text. */
  readonly pauseLabel: string;
  readonly resumeLabel: string;
}

interface RawAutomationPause {
  timer: string;
  duration_minutes?: number;
  pause_word?: string;
  resume_word?: string;
}

interface RawAliasFile {
  verbs: Record<string, string[]>;
  entities: Record<
    string,
    {
      type: EntityType;
      entity_id: string;
      completion_timeout_ms: number;
      aliases: string[];
      open_position?: number;
      close_position?: number;
      tolerance_percent?: number;
      all_on?: boolean;
      long_timer_helper?: string;
    }
  >;
  scopes: {
    all_covers: { word: string; expands_to_type: EntityType };
    all_toggles?: { word: string; min_interval_s?: number } | null;
  };
  position_scripts?: { open: string; close: string; default_tolerance_percent?: number };
  automation_pause?: RawAutomationPause | null;
  messages?: { help?: string };
}

export class AliasTable {
  readonly allCoversWord: string;
  /** Normalized all-toggles scope word; undefined when the scope is not configured. */
  readonly allTogglesWord: string | undefined;
  /** The scope word as configured (for help text); empty when not configured. */
  private readonly allTogglesLabel: string;
  /** Minimum time between two confirmed all-toggles actions (any sender); 0 = no limit. */
  readonly allTogglesMinIntervalMs: number;
  readonly entities: ReadonlyMap<string, EntityDef>;
  readonly positionScripts: PositionScripts | undefined;
  readonly automationPause: AutomationPause | undefined;
  private readonly aliasIndex: ReadonlyMap<string, EntityDef>;
  private readonly verbIndex: ReadonlyMap<string, Verb>;
  /** Multi-word verb variants ("הדלק ארוך"), keyed by normalized phrase. */
  private readonly verbPhraseIndex: ReadonlyMap<string, Verb>;
  private readonly helpTemplate: string;

  constructor(raw: RawAliasFile) {
    const entities = new Map<string, EntityDef>();
    const aliasIndex = new Map<string, EntityDef>();

    if (raw.position_scripts) {
      assertValidEntityId(raw.position_scripts.open, 'position_scripts.open');
      assertValidEntityId(raw.position_scripts.close, 'position_scripts.close');
      assertValidPercent(
        raw.position_scripts.default_tolerance_percent,
        'position_scripts',
        'default_tolerance_percent',
      );
    }
    const defaultTolerance =
      raw.position_scripts?.default_tolerance_percent ?? DEFAULT_TOLERANCE_PERCENT;
    this.positionScripts = raw.position_scripts
      ? {
          open: raw.position_scripts.open,
          close: raw.position_scripts.close,
          defaultTolerancePercent: defaultTolerance,
        }
      : undefined;

    let anyPreset = false;
    for (const [canonical, def] of Object.entries(raw.entities)) {
      assertValidEntityId(def.entity_id, `${canonical}.entity_id`);
      assertValidPosition(def.open_position, canonical, 'open_position');
      assertValidPosition(def.close_position, canonical, 'close_position');
      assertValidPercent(def.tolerance_percent, canonical, 'tolerance_percent');
      if (def.all_on !== undefined && (typeof def.all_on !== 'boolean' || def.type !== 'switch')) {
        throw new Error(
          `Alias table invalid: ${canonical}.all_on must be true/false and is only allowed on a switch`,
        );
      }
      if (def.long_timer_helper !== undefined) {
        if (def.type !== 'light' && def.type !== 'switch') {
          throw new Error(
            `Alias table invalid: ${canonical}.long_timer_helper is only allowed on a light or switch`,
          );
        }
        assertValidEntityId(def.long_timer_helper, `${canonical}.long_timer_helper`);
        if (!def.long_timer_helper.startsWith('input_boolean.')) {
          throw new Error(
            `Alias table invalid: ${canonical}.long_timer_helper must be an input_boolean entity`,
          );
        }
      }
      const hasPreset = def.open_position !== undefined || def.close_position !== undefined;
      anyPreset = anyPreset || hasPreset;
      const entity: EntityDef = {
        canonical,
        type: def.type,
        entityId: def.entity_id,
        completionTimeoutMs: def.completion_timeout_ms,
        aliases: def.aliases,
        openPosition: def.open_position,
        closePosition: def.close_position,
        // Resolve the completion band: per-cover override, else the script default.
        // Only meaningful for covers that have a preset target.
        tolerancePercent: hasPreset ? (def.tolerance_percent ?? defaultTolerance) : undefined,
        allOn: def.all_on,
        longTimerHelper: def.long_timer_helper,
      };
      entities.set(entity.entityId, entity);
      for (const alias of def.aliases) {
        if (RESERVED_WORDS.has(alias)) {
          throw new Error(
            `Alias table invalid: reserved control word "${alias}" cannot be an entity alias`,
          );
        }
        // Index by normalized form so lookups against normalized input match.
        aliasIndex.set(normalize(alias), entity);
      }
    }

    // Fail-fast: a preset position is unusable without the scripts that actuate it.
    if (anyPreset && this.positionScripts === undefined) {
      throw new Error(
        'Alias table invalid: an entity defines open_position/close_position but no position_scripts block is configured',
      );
    }

    const verbIndex = new Map<string, Verb>();
    const verbPhraseIndex = new Map<string, Verb>();
    for (const [verb, variants] of Object.entries(raw.verbs)) {
      for (const variant of variants) {
        const norm = normalize(variant);
        // Phrases match whole tokens only: kept out of the prefix-matched single-word
        // index, where "הדלק" would otherwise prefix-match "הדלק ארוך".
        (norm.includes(' ') ? verbPhraseIndex : verbIndex).set(norm, verb as Verb);
      }
    }

    this.entities = entities;
    this.aliasIndex = aliasIndex;
    this.verbIndex = verbIndex;
    this.verbPhraseIndex = verbPhraseIndex;
    this.allCoversWord = normalize(raw.scopes.all_covers.word);
    this.allTogglesWord = validateAllTogglesScope(raw.scopes, this.allCoversWord, aliasIndex, verbIndex, entities);
    this.allTogglesLabel = this.allTogglesWord === undefined ? '' : raw.scopes.all_toggles!.word.trim();
    this.allTogglesMinIntervalMs =
      (raw.scopes.all_toggles?.min_interval_s ?? DEFAULT_ALL_TOGGLES_MIN_INTERVAL_S) * 1000;
    this.automationPause = validateAutomationPause(
      raw.automation_pause,
      [this.allCoversWord, this.allTogglesWord],
      aliasIndex,
      verbIndex,
    );
    this.helpTemplate = raw.messages?.help ?? DEFAULT_HELP_TEMPLATE;
  }

  /**
   * Renders the configured help/menu text (item: configurable help, issue #21).
   * Fills `{rooms}` / `{lights}` / `{switches}` with the display names (first
   * alias) of the configured cover / light / switch entities in config order, and
   * drops any line whose placeholder resolves to empty so there is no dangling
   * label or blank gap.
   */
  helpText(): string {
    const fills: ReadonlyArray<[placeholder: string, value: string]> = [
      ['{rooms}', this.displayNames('cover').join(' · ')],
      ['{lights}', this.displayNames('light').join(' · ')],
      ['{switches}', this.displayNames('switch').join(' · ')],
      ['{all}', this.allTogglesLabel],
      ['{long}', this.longTimerNames().join(' · ')],
      ['{pause}', this.automationPause?.pauseLabel ?? ''],
      ['{resume}', this.automationPause?.resumeLabel ?? ''],
    ];
    return this.helpTemplate
      .split('\n')
      .filter((line) => !fills.some(([ph, value]) => line.includes(ph) && value === ''))
      .map((line) => fills.reduce((l, [ph, value]) => l.split(ph).join(value), line))
      .join('\n');
  }

  /** First (canonical) alias of each entity of a given type, in config order. */
  private displayNames(type: EntityType): string[] {
    const names: string[] = [];
    for (const entity of this.entities.values()) {
      const [first] = entity.aliases;
      if (entity.type === type && first) names.push(first);
    }
    return names;
  }

  /** First alias of each light/switch that has a long_timer_helper, in config order. */
  private longTimerNames(): string[] {
    const names: string[] = [];
    for (const entity of this.entities.values()) {
      const [first] = entity.aliases;
      if (entity.longTimerHelper !== undefined && first) names.push(first);
    }
    return names;
  }

  /**
   * Match a multi-word verb phrase starting at `tokens[start]` (exact, whole tokens,
   * longest first). Returns the verb and how many tokens it spans.
   */
  resolveVerbPhrase(
    tokens: readonly string[],
    start: number,
  ): { verb: Verb; length: number } | undefined {
    for (let end = tokens.length; end > start + 1; end--) {
      const verb = this.verbPhraseIndex.get(tokens.slice(start, end).join(' '));
      if (verb) return { verb, length: end - start };
    }
    return undefined;
  }

  resolveEntity(alias: string): EntityDef | undefined {
    return this.aliasIndex.get(normalize(alias));
  }

  /** Exact or prefix match against verb variants (design §2: no fuzzy). */
  resolveVerb(token: string): Verb | undefined {
    const norm = normalize(token);
    const exact = this.verbIndex.get(norm);
    if (exact) return exact;
    for (const [variant, verb] of this.verbIndex) {
      if (variant.startsWith(norm) || norm.startsWith(variant)) return verb;
    }
    return undefined;
  }

  coverEntityIds(): string[] {
    return [...this.entities.values()].filter((e) => e.type === 'cover').map((e) => e.entityId);
  }

  /**
   * Devices the all-toggles scope acts on, in config order: `off` = every light
   * and switch; `on` = every light plus only switches opted in with `all_on`
   * (a remotely powered socket or fan is a hazard). Never covers.
   */
  toggleEntityIds(verb: 'on' | 'off'): string[] {
    return [...this.entities.values()]
      .filter((e) => e.type === 'light' || (e.type === 'switch' && (verb === 'off' || e.allOn === true)))
      .map((e) => e.entityId);
  }

  /**
   * Returns the canonical (display) alias names for use in user-facing replies such
   * as entity-unknown and ambiguous messages (item 10). The alias index is keyed by
   * normalized form; we return the original alias strings from each EntityDef so the
   * user sees recognizable Hebrew names rather than normalized stems.
   */
  allAliases(): string[] {
    const seen = new Set<string>();
    const result: string[] = [];
    for (const entity of this.entities.values()) {
      for (const alias of entity.aliases) {
        if (!seen.has(alias)) {
          seen.add(alias);
          result.push(alias);
        }
      }
    }
    return result;
  }
}

function assertValidPosition(value: number | undefined, canonical: string, field: string): void {
  if (value === undefined) return;
  if (!Number.isInteger(value) || value < 0 || value > 100) {
    throw new Error(
      `Alias table invalid: ${canonical}.${field} must be an integer 0–100, got ${value}`,
    );
  }
}

/** Same 0–100 integer constraint as a position, used for tolerance bands. */
function assertValidPercent(value: number | undefined, canonical: string, field: string): void {
  assertValidPosition(value, canonical, field);
}

const KNOWN_SCOPES: ReadonlySet<string> = new Set(['all_covers', 'all_toggles']);
const ALL_TOGGLES_KEYS: ReadonlySet<string> = new Set(['word', 'min_interval_s']);
/** Default minimum time between two confirmed כבה/הדלק הכל actions. */
const DEFAULT_ALL_TOGGLES_MIN_INTERVAL_S = 10;
const MAX_ALL_TOGGLES_MIN_INTERVAL_S = 3600;

/**
 * Validate the optional all-toggles scope and return its normalized word. The word
 * must be unambiguous: not a device alias, not a verb variant or a prefix match of
 * one (`resolveVerb` prefix-matches), not the all-covers word, not a reserved word,
 * and at least two letters after normalization.
 */
function validateAllTogglesScope(
  scopes: RawAliasFile['scopes'],
  allCoversWord: string,
  aliasIndex: ReadonlyMap<string, EntityDef>,
  verbIndex: ReadonlyMap<string, Verb>,
  entities: ReadonlyMap<string, EntityDef>,
): string | undefined {
  for (const key of Object.keys(scopes)) {
    if (!KNOWN_SCOPES.has(key)) {
      throw new Error(`Alias table invalid: unknown scope "${key}" under scopes`);
    }
  }
  if (!('all_toggles' in scopes)) return undefined;
  if (scopes.all_toggles === null || typeof scopes.all_toggles !== 'object') {
    throw new Error('Alias table invalid: scopes.all_toggles must contain a word');
  }
  for (const key of Object.keys(scopes.all_toggles)) {
    if (!ALL_TOGGLES_KEYS.has(key)) {
      throw new Error(
        `Alias table invalid: scopes.all_toggles has unknown key "${key}" (expected: word, min_interval_s)`,
      );
    }
  }
  const interval = scopes.all_toggles.min_interval_s;
  if (
    interval !== undefined &&
    (!Number.isInteger(interval) || interval < 0 || interval > MAX_ALL_TOGGLES_MIN_INTERVAL_S)
  ) {
    throw new Error(
      `Alias table invalid: scopes.all_toggles.min_interval_s must be an integer 0–${MAX_ALL_TOGGLES_MIN_INTERVAL_S}, got ${String(interval)}`,
    );
  }

  const raw = scopes.all_toggles.word;
  const word = normalize(typeof raw === 'string' ? raw : '');
  const fail = (why: string): never => {
    throw new Error(`Alias table invalid: scopes.all_toggles.word "${raw}" ${why}`);
  };
  if (word.length < 2) fail('must be at least two letters');
  // The parser matches the scope as a single whole-target token.
  if (word.includes(' ')) fail('must be a single word');
  if (word === allCoversWord) fail('is the all_covers word');
  if ([...RESERVED_WORDS].some((w) => normalize(w) === word)) fail('is a reserved word');
  if (aliasIndex.has(word)) fail('is a device alias');
  for (const variant of verbIndex.keys()) {
    if (variant.startsWith(word) || word.startsWith(variant)) fail('collides with a verb');
  }
  if (![...entities.values()].some((e) => e.type === 'light' || e.type === 'switch')) {
    fail('has no lights or switches to act on');
  }
  return word;
}

const AUTOMATION_PAUSE_KEYS: ReadonlySet<string> = new Set([
  'timer',
  'duration_minutes',
  'pause_word',
  'resume_word',
]);
const MAX_PAUSE_MINUTES = 24 * 60;

/**
 * Validate the optional automation_pause block. Each command is one word, sent as
 * the whole message, so it must not collide with a reserved word, a scope word, a
 * device alias, a verb (or a prefix match of one) or the other pause word.
 */
function validateAutomationPause(
  raw: RawAutomationPause | null | undefined,
  scopeWords: ReadonlyArray<string | undefined>,
  aliasIndex: ReadonlyMap<string, EntityDef>,
  verbIndex: ReadonlyMap<string, Verb>,
): AutomationPause | undefined {
  if (raw === undefined) return undefined;
  if (raw === null || typeof raw !== 'object') {
    throw new Error('Alias table invalid: automation_pause must contain a timer');
  }
  for (const key of Object.keys(raw)) {
    if (!AUTOMATION_PAUSE_KEYS.has(key)) {
      throw new Error(`Alias table invalid: automation_pause has unknown key "${key}"`);
    }
  }
  const timer = typeof raw.timer === 'string' ? raw.timer : '';
  assertValidEntityId(timer, 'automation_pause.timer');
  if (!timer.startsWith('timer.')) {
    throw new Error('Alias table invalid: automation_pause.timer must be a timer entity');
  }
  const minutes = raw.duration_minutes;
  if (
    minutes !== undefined &&
    (!Number.isInteger(minutes) || minutes < 1 || minutes > MAX_PAUSE_MINUTES)
  ) {
    throw new Error(
      `Alias table invalid: automation_pause.duration_minutes must be an integer 1–${MAX_PAUSE_MINUTES}, got ${String(minutes)}`,
    );
  }

  const word = (field: 'pause_word' | 'resume_word', fallback: string): [string, string] => {
    const value: unknown = raw[field] ?? fallback;
    const label = typeof value === 'string' ? value.trim() : '';
    const norm = normalize(label);
    const fail = (why: string): never => {
      throw new Error(`Alias table invalid: automation_pause.${field} "${label}" ${why}`);
    };
    if (norm.length < 2) fail('must be at least two letters');
    if (norm.includes(' ')) fail('must be a single word');
    if ([...RESERVED_WORDS].some((w) => normalize(w) === norm)) fail('is a reserved word');
    if (scopeWords.includes(norm)) fail('is a scope word');
    if (aliasIndex.has(norm)) fail('is a device alias');
    for (const variant of verbIndex.keys()) {
      if (variant.startsWith(norm) || norm.startsWith(variant)) fail('collides with a verb');
    }
    return [norm, label];
  };
  const [pauseWord, pauseLabel] = word('pause_word', 'השהה');
  const [resumeWord, resumeLabel] = word('resume_word', 'המשך');
  if (pauseWord === resumeWord) {
    throw new Error('Alias table invalid: automation_pause pause_word and resume_word must differ');
  }
  return { timer, durationMinutes: minutes, pauseWord, resumeWord, pauseLabel, resumeLabel };
}

/** Reject a malformed HA entity id before it reaches a request URL or body. */
function assertValidEntityId(value: string, field: string): void {
  if (!ENTITY_ID_RE.test(value)) {
    throw new Error(
      `Alias table invalid: ${field} "${value}" is not a valid HA entity id (domain.object_id)`,
    );
  }
}

export function loadAliasTable(path: string): AliasTable {
  const raw = parseYaml(readFileSync(path, 'utf8')) as RawAliasFile;
  return new AliasTable(raw);
}

export interface Secrets {
  readonly haToken: string;
  readonly haBaseUrl: string;
  readonly signalApiUrl: string;
  readonly signalToken: string;
  readonly botNumber: string;
  readonly allowlistUuids: ReadonlySet<string>;
  readonly auditSalt: string;
}

function requireEnv(env: NodeJS.ProcessEnv, key: string): string {
  const value = env[key];
  if (value === undefined || value.trim() === '') {
    throw new Error(`Missing required secret: ${key}`);
  }
  return value;
}

/**
 * Read a secret from `<KEY>_FILE` (a Docker secret, preferred) or `<KEY>` env.
 * Keeps the value out of `docker inspect` when the file form is used.
 */
function requireSecret(env: NodeJS.ProcessEnv, key: string): string {
  const file = env[`${key}_FILE`];
  if (file !== undefined && file.trim() !== '') {
    let v: string;
    try {
      v = readFileSync(file, 'utf8').trim();
    } catch (err) {
      // Surface the failure code + path (never the contents) so a misconfigured
      // secret mount — e.g. a 0600 file the container's uid can't read — is
      // diagnosable, instead of a raw fs stack trace.
      const code = (err as NodeJS.ErrnoException).code ?? 'read error';
      throw new Error(`Cannot read secret file for ${key} (${code}): ${file}`, { cause: err });
    }
    if (v === '') {
      throw new Error(`Secret file for ${key} is empty: ${file}`);
    }
    return v;
  }
  // Env fallback: trim too, so a stray newline/space can't slip into the token.
  // requireEnv already rejects whitespace-only; this also strips a trailing
  // newline from a non-empty value, consistent with the file branch above.
  return requireEnv(env, key).trim();
}

export function loadSecrets(env: NodeJS.ProcessEnv): Secrets {
  const allowlistRaw = requireEnv(env, 'ALLOWLIST_UUIDS');
  const allowlistUuids = new Set(
    allowlistRaw
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0),
  );
  if (allowlistUuids.size === 0) {
    throw new Error('Missing required secret: ALLOWLIST_UUIDS (no UUIDs parsed)');
  }
  return {
    haToken: requireEnv(env, 'HA_TOKEN'),
    haBaseUrl: requireEnv(env, 'HA_BASE_URL'),
    signalApiUrl: requireEnv(env, 'SIGNAL_API_URL'),
    signalToken: requireSecret(env, 'SIGNAL_TOKEN'),
    botNumber: requireEnv(env, 'BOT_NUMBER'),
    allowlistUuids,
    auditSalt: requireEnv(env, 'AUDIT_SALT'),
  };
}

export interface Config {
  readonly tunables: Tunables;
  readonly aliases: AliasTable;
  readonly secrets: Secrets;
}

export interface LoadConfigOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly aliasPath: string;
  readonly tunables?: Tunables;
}

export function loadConfig(opts: LoadConfigOptions): Config {
  return {
    tunables: opts.tunables ?? DEFAULT_TUNABLES,
    aliases: loadAliasTable(opts.aliasPath),
    secrets: loadSecrets(opts.env ?? process.env),
  };
}
