# ha-signal-remote

A small, hardened bridge that turns **Hebrew Signal messages into Home Assistant cover/light/switch commands**.

Send `סגור סלון` ("close salon") to a dedicated Signal number and the living-room shutter closes — with a layer of safety controls (freshness, dedup, clock-health, WebSocket fail-closed, rate limiting, kill switch) so a stale, replayed, or spoofed message can never move a cover unexpectedly.

> Package name: `home-control-bridge`. A single long-running Node.js + TypeScript service designed to run as one container on a Raspberry Pi alongside Home Assistant and signal-cli.

---

## How it works

```
Signal user ──(Hebrew text)──► signal-cli-rest-api ──WS──► bridge ──REST──► Home Assistant
                                                       ◄──WS── (state_changed)
```

- **Receives** messages over an outbound JSON-RPC WebSocket. In deployment the bridge connects only to its own per-bot [`signal-wrapper`](https://github.com/castroi/signal-wrapper) (a sender-binding proxy) using a bearer token; the wrapper pins the bot's number and forwards to the shared [`bbernhard/signal-cli-rest-api`](https://github.com/bbernhard/signal-cli-rest-api) container (`MODE=json-rpc`).
- **Commands** Home Assistant over its REST API (`cover.open_cover` / `close_cover` / `stop_cover`, `light.turn_on` / `turn_off`, `switch.turn_on` / `turn_off`).
- **Tracks** completion by subscribing to HA `state_changed` over a second WebSocket.
- **Replies** to the user over the signal-cli REST endpoint.

All runtime state (dedup cache, pending commands, rate-limit counters, kill-switch flag) is **RAM-only** — no database, no persistent cache. The container has **no inbound ports**; it only makes outbound connections.

### Architecture (hexagonal)

| Layer | Path | Responsibility |
| --- | --- | --- |
| `core/` | `src/core/` | Pure decision logic, no I/O — normalizer, parser, gates, state machine, rate limiter, clock-health, dedup, audit |
| `adapters/` | `src/adapters/` | Thin I/O — `signal`, `ha-rest`, `ha-ws`, `clock-source` |
| `app/` | `src/app/` | Wiring, config, the composition root (`compose.ts`) and `Bridge` pipeline |

The pure core means most behavior is unit-testable without Signal or Home Assistant.

---

## Safety controls

| Control | Behavior |
| --- | --- |
| **Freshness gate** | A command older than 30s is refused with an ask-to-resend (stateless). |
| **Future-timestamp guard** | A timestamp more than 10s in the future routes to the clock-unhealthy path, not a normal refusal. |
| **Dedup cache** | Keyed on `(sourceUuid, timestamp, normalized command)`, 90s TTL — a redelivered Signal message acts once. |
| **Clock health** | External time references checked every 60s; skew > 30s disables covers. If all references are unreachable, covers stay enabled within a 1h last-good grace, then fail safe. **Lights and switches are never affected by clock state.** |
| **WS fail-closed (covers)** | If the HA state WebSocket is down, cover commands are refused — no state tracking means no false acks. Covers re-enable only after the WS is continuously healthy for 10s (anti-flap debounce). **Lights and switches stay operable.** |
| **Rate limiting** | 5/30s per sender + 15/30s global. A valid `כן`/`לא` confirm bypasses the caps via a reserved lane (itself capped at 6/sender/min). |
| **Kill switch** | Blocks all new commands (guaranteed) and best-effort issues `stop_cover` to every in-flight cover. Status/help still reply in safe mode. |
| **Allowlist** | Identity is pinned on Signal `sourceUuid` (ACI), not phone number. Unknown senders are silently dropped (rate-limited log, no message body). |
| **Status disclosure** | `סטטוס` reports live device states, which reveal occupancy patterns (lights on, covers closed). The reply goes only 1:1 to an allowlisted sender, but it persists in Signal history and lock-screen notifications on every allowlisted device. The HA read is shared across concurrent requests and cached for 3s; device states are never written to the audit log. |
| **Privacy-safe audit log** | Logs salted UUID hash, normalized intent, entity, result, latency, reason code — **never the raw message body, token, or PII.** |
| **Safe startup** | On restart, all pending operations are cleared and in-flight commands abandoned (not resumed); refuses action until a fresh command arrives. |

---

## Requirements

- **Node.js 20** (`>=20.19 <21`) and **pnpm** (`pnpm@9.15.9`) for development.
- For deployment: **Docker + Docker Compose v2**.
- A running `bbernhard/signal-cli-rest-api` container (`MODE=json-rpc`) holding the bot's dedicated number, reached through this bot's own `signal-wrapper` (sender-binding proxy) — see [`deploy/ha-signal-remote`](deploy/ha-signal-remote).
- **Home Assistant** reachable on the private network, with a long-lived access token.

---

## Configuration

Secrets are **never committed and never logged**. Most config is env; the wrapper bearer token is a **file-mounted Docker secret** (`SIGNAL_TOKEN_FILE`), not an env var. Copy the template and fill it in:

```sh
cp .env.example .env
```

| Variable | Required | Purpose |
| --- | --- | --- |
| `HA_BASE_URL` | ✓ | Home Assistant base URL, e.g. `http://homeassistant:8123` |
| `HA_TOKEN` | ✓ | HA long-lived access token (privileged — rotate if the Pi is exposed) |
| `SIGNAL_API_URL` | ✓ | The bot's **wrapper** URL (not the raw daemon), e.g. `http://wrapper-ha:8080` |
| `SIGNAL_TOKEN_FILE` / `SIGNAL_TOKEN` | ✓ | Wrapper bearer token. Prefer `SIGNAL_TOKEN_FILE` (a Docker-secret path, kept out of `docker inspect`); `SIGNAL_TOKEN` env is the fallback |
| `BOT_NUMBER` | ✓ | The bot's dedicated Signal number (E.164) |
| `ALLOWLIST_UUIDS` | ✓ | Comma-separated authorized sender ACI UUIDs (at least one) |
| `AUDIT_SALT` | ✓ | Salt for the audit-log UUID hash — generate with `openssl rand -hex 32` |
| `SIGNAL_BACKEND_URL` | | Deployment only — the shared signal-cli's URL for the wrapper's `BACKEND_URL` (default `http://signal-api:8080`) |
| `CLOCK_REFERENCES` | | Comma-separated time-reference URLs; each must serve either a `ts=<epoch seconds>` line (Cloudflare `/cdn-cgi/trace` style) or JSON with `unixtime` in seconds (defaults to Cloudflare trace + worldtimeapi.org) |
| `ALIAS_PATH` | | Path to the alias table (default `/app/config/aliases.yaml`) |

The bridge **fails fast on startup** if any required variable is missing, naming the missing key.

### Alias table

Map household Hebrew speech to HA `entity_id`s. Adding a device is one row here plus HA config — no code change.

```sh
cp config/aliases.example.yaml config/aliases.yaml
```

```yaml
verbs:
  open:    ["פתח", "תפתח", "להרים", "הרם"]
  close:   ["סגור", "תסגור", "להוריד", "הורד"]
  stop:    ["עצור", "תעצור", "הפסק"]
  on:      ["הדלק", "תדליק", "להדליק"]
  off:     ["כבה", "תכבה", "לכבות"]
  open_to:  ["העלה"]      # drive a cover to its configured open_position
  close_to: ["הנמך"]      # drive a cover to its configured close_position
  on_long:  ["הדלק ארוך"] # turn on with the long auto-off timer (multi-word phrase)

entities:
  salon:
    type: cover
    entity_id: cover.living_room
    completion_timeout_ms: 30000
    aliases: ["סלון"]
    open_position: 80      # target for open_to (omit → full open)
    close_position: 30     # target for close_to (omit → full close)
    tolerance_percent: 5   # optional per-cover completion band
  fan:
    type: switch           # on/off toggle — same verbs as a light
    entity_id: switch.fan
    completion_timeout_ms: 5000
    aliases: ["מאוורר"]
    all_on: true           # optional, switches only: "הדלק הכל" may turn it on

scopes:
  all_covers:
    word: "תריסים"
    expands_to_type: cover
  all_toggles:             # optional: enables "כבה הכל" / "הדלק הכל"
    word: "הכל"
    min_interval_s: 10     # optional: min time between two confirmed actions (0 = off)

# The HA scripts the bridge calls to drive covers to a preset position.
position_scripts:
  open: script.covers_up
  close: script.covers_down
  default_tolerance_percent: 3
```

**Preset positions (open_to / close_to).** The full `open`/`close` verbs always run
`cover.open_cover` / `close_cover` (100 / 0). The separate `open_to` / `close_to` verbs
drive a cover to its per-entity `open_position` / `close_position` via the household
`position_scripts` (e.g. `covers_up` / `covers_down`, which accept an `entity_id` list and a
`position`). Completion is confirmed by the observed `current_position` landing within the
tolerance band. Before firing, the bridge reads the cover's live position and **refuses a move
that would reverse direction** (e.g. a `close_to 30` on a cover already at 20) — replying
"already there" rather than moving the wrong way. A preset verb on a cover with no configured
target for that direction falls back to full open/close.

**All lights and switches (`scopes.all_toggles`).** Optional. With it, `כבה הכל` turns off
every light and switch, and `הדלק הכל` turns on every light plus only the switches marked
`all_on: true` — a remotely powered socket or fan is a physical hazard, so switches must opt
in. Covers are never included. Both ask `כן`/`לא` first, are refused while the HA WebSocket is
down (no state tracking), and are limited to one **confirmed** action per `min_interval_s`
(default 10s, `0` = off) for the whole household — a cancelled or expired prompt costs nothing,
and a `כן` that comes too soon is answered `יותר מדי פקודות, נסה עוד רגע` while the prompt
stays open for a retry (each retry also counts toward the 6-per-minute `כן` cap). The prompt
itself expires after 20s, so with `min_interval_s` above 20 a refused `כן` can't succeed
within that prompt — send the command again once the interval has passed. The scope
word must be the whole target (`כבה הכל`, `הדלק את הכל`; also `כבה כל`, since a leading ה is
normalized away) — it never matches inside a longer phrase such as `כבה את כל האורות בסלון`.
The word is validated at load: it may not be a device alias, a verb (or a prefix match of
one), the `תריסים` word or a reserved word, and the config must contain at least one light or
switch.

**Long timer (`on_long` + `long_timer_helper`).** Optional, for a light or switch that a Home
Assistant automation turns off a few minutes after it goes on. `הדלק ארוך גינה` turns on the
device's `long_timer_helper` (an `input_boolean`) and then the light, so the automation can use a
long timer (hours) instead of the short one. The bridge only sets the flag; **the automation owns
the timers and must clear the flag when the light goes off**, so the next plain `הדלק` gets the
short timer again. A device with no helper answers `אין טיימר ארוך למכשיר הזה`; if the helper
can't be turned on, the light is not turned on either (`הפעולה נכשלה`). Not available with `הכל`.

```yaml
entities:
  garden_light:
    type: light
    entity_id: light.garden
    completion_timeout_ms: 5000
    aliases: ["גינה"]
    long_timer_helper: input_boolean.garden_long_timer
```

A matching HA automation (replace your existing auto-off automation for that light; adjust the
5-minute and 3-hour values):

```yaml
input_boolean:
  garden_long_timer:
    name: Garden light long timer

automation:
  - alias: Garden light auto-off
    mode: queued
    triggers:
      - trigger: state
        entity_id: light.garden
        to: "on"
        for: "00:05:00"
        id: short
      - trigger: state
        entity_id: light.garden
        to: "on"
        for: "03:00:00"
        id: long
      - trigger: state
        entity_id: light.garden
        to: "off"
        id: reset
      - trigger: time
        at: "04:00:00"
        id: daily
    actions:
      - choose:
          # Short timer: only when the long timer was not asked for.
          - conditions:
              - condition: trigger
                id: short
              - condition: state
                entity_id: input_boolean.garden_long_timer
                state: "off"
            sequence:
              - action: light.turn_off
                target: { entity_id: light.garden }
          # Long timer: the safety net, always turns the light off.
          - conditions:
              - condition: trigger
                id: long
            sequence:
              - action: light.turn_off
                target: { entity_id: light.garden }
          # Light went off (any way) -> next plain הדלק uses the short timer again.
          - conditions:
              - condition: trigger
                id: reset
            sequence:
              - action: input_boolean.turn_off
                target: { entity_id: input_boolean.garden_long_timer }
          # Daily cleanup of a flag left on (e.g. the light failed to turn on).
          - conditions:
              - condition: trigger
                id: daily
              - condition: state
                entity_id: light.garden
                state: "off"
            sequence:
              - action: input_boolean.turn_off
                target: { entity_id: input_boolean.garden_long_timer }
```

The `for:` triggers measure from when the light turned on, so `הדלק ארוך` on a light that is
already on keeps it on until 3 hours after it was first turned on. A `for:` trigger does not
survive an HA restart, which is equally true of a delay-based auto-off.

**Pausing automations (`automation_pause`).** Optional. `השהה` pauses the household's
*pausable* HA automations for a while; `המשך` ends the pause early. The bridge only starts or
cancels an HA `timer` helper; each automation you want pausable checks that the timer is not running.
The timer ends the pause by itself, so a bridge restart, a lost message or a forgotten `המשך`
can never leave automations off. After the call the bridge reads the timer back (`active` /
`idle`), so a wrong timer id replies `הפעולה נכשלה` rather than a false "paused". `השהה` needs no
`כן`/`לא`: any allowlisted sender can pause the opted-in automations for up to 24 hours. Automations without the check (alarm, leak alerts…) are never
affected. Both words are the whole message; sending `השהה` again restarts the full duration. The
reply is `האוטומציות מושהות ל-5 שעות` / `האוטומציות חזרו לפעול`, or `הפעולה נכשלה`. Not clock- or WebSocket-gated; the kill switch, freshness and rate limit apply.

```yaml
automation_pause:
  timer: timer.automation_pause
  duration_minutes: 300     # optional (1–1440): omit to use the helper's own duration
  pause_word: "השהה"        # optional, default השהה
  resume_word: "המשך"       # optional, default המשך
```

The HA side:

1. **Timer helper** — Settings → Devices & services → Helpers → Create helper → Timer, named
   so its entity is `timer.automation_pause`, with the restore option on so an active pause
   survives an HA restart.
2. **A check in each pausable automation.** For one that acts at once, add it as a condition.
   For one that waits first (light on → wait 5 minutes → off), put it in the *actions*, right
   before the action it should block — a pause started during the wait then still counts.
   Check for "not paused" rather than "idle": if the timer is ever renamed, deleted or
   `unavailable`, the automation then keeps running instead of being blocked forever:

   ```yaml
   - condition: not
     conditions:
       - condition: state
         entity_id: timer.automation_pause
         state: ["active", "paused"]
   ```

3. **Clean up when the pause ends.** A trigger that fired during the pause is skipped, not
   replayed, so a light turned on during the pause would stay on. Turn those off when the timer
   finishes or is cancelled:

   ```yaml
   - alias: Pause ended - turn off forgotten lights
     triggers:
       - trigger: event
         event_type: timer.finished
         event_data:
           entity_id: timer.automation_pause
       - trigger: event
         event_type: timer.cancelled
         event_data:
           entity_id: timer.automation_pause
     actions:
       - action: light.turn_off
         target:
           entity_id:
             - light.garden
   ```

**Help text (`messages.help`).** The `עזרה` / `תפריט` reply is configurable in the same file
under an optional `messages.help` block — edit it freely with no code change. The `{rooms}`,
`{lights}` and `{switches}` placeholders are filled at send time from the first alias of each
configured cover / light / switch entity, so the listed devices never drift from the table, and
`{all}` with the `all_toggles` word, `{long}` with the devices that have a `long_timer_helper`, and `{pause}` / `{resume}` with the
`automation_pause` words; a line whose placeholder resolves to empty (e.g. a
deployment with no lights, no switches, or no `all_toggles` scope) is dropped. If
`messages.help` is absent, a built-in default is used.

---

## Usage (Hebrew commands)

A message is `verb + entity`, e.g. `סגור סלון` (close salon) or `פתח מטבח` (open kitchen). Matching is exact + prefix only — **no fuzzy matching for covers.**

| Word | Meaning |
| --- | --- |
| `פתח` / `סגור` | Full open (100) / full close (0) of a cover |
| `העלה` / `הנמך` | Open / close a cover **to its configured preset position** (words are configurable) |
| `הדלק` / `כבה` | Turn a light **or switch** on / off |
| `הדלק ארוך` | Turn a light or switch on with the **long** auto-off timer — needs `long_timer_helper` on the device and the HA automation above |
| `תריסים` | All-covers scope — prompts a context-bound `כן`/`לא` confirmation (20s expiry) before acting |
| `כבה הכל` / `הדלק הכל` | All lights and switches (on: lights + `all_on` switches) — needs `scopes.all_toggles`; prompts `כן`/`לא` like `תריסים` |
| `השהה` / `המשך` | Pause the pausable HA automations for the configured time / end the pause early — needs `automation_pause` |
| `כן` / `לא` | Yes / No — confirm or cancel a pending all-covers / all-toggles action |
| `סטטוס` | Status — always answered for authorized senders: WS / clock / kill-switch / covers-enabled state, then every configured device (covers as position %, lights/switches as on/off; `לא זמין` when unreadable) |
| `עזרה`, `תפריט` | Help / menu |

Cover feedback is two-stage (`מבצע…` then completion); a single light or switch is single-stage. A confirmed batch (`תריסים`, `הכל`) sends one `מבצע…` and, once every device has finished or timed out, one summary naming any device that didn't (`בוצע, חוץ מ: …`). A command that exceeds its per-entity `completion_timeout_ms` returns a timeout + manual-check reply — never a false success; a device already in the target state counts as done at once. A full cover open is the exception, for any `open` word, `תריסים`, or a preset word on a cover with no configured target: a cover's reported position can be wrong, so the call goes out whatever HA reports, and a cover that started at 100 must report `opening` before `open` at 100 counts as done. If it reports no movement, a single cover gets the timeout + manual-check reply and a batch names it as not responding, even when it really is fully open. `בוצע` always reflects HA's reported position, not a physical check. Sending a new command for a device with a command still pending preempts it there (covers: stop, then the new direction).

---

## Development

```sh
pnpm install
pnpm typecheck     # tsc --noEmit
pnpm lint          # eslint
pnpm test          # vitest run
pnpm test:watch    # vitest (watch)
pnpm build         # tsc -p tsconfig.build.json -> dist/
pnpm start         # node dist/index.js
```

Development follows TDD — write the failing test first. The full release gate is:

```sh
pnpm lint && pnpm typecheck && pnpm test && pnpm audit
```

---

## Deployment

A single hardened container on a private bridge network with no published ports.

```sh
docker compose config        # validate the compose file
docker build -t home-control-bridge .
docker compose up -d
```

The compose service applies: read-only rootfs + `tmpfs:/tmp`, `no-new-privileges`, `cap_drop: ALL`, non-root `node` user, base image pinned by digest, and the alias table mounted read-only.

See [docs/deploy.md](docs/deploy.md) for the full deployment guide and runtime verification commands.

> **Shared-daemon note:** anything that can reach the signal-cli container can send as the bot. Keep it off the LAN, and harden any other container sharing the same signal-cli daemon to the same standard.

---

## Documentation

- [docs/deploy.md](docs/deploy.md) — deployment & hardening
- [docs/dev-testing.md](docs/dev-testing.md) — testing notes
