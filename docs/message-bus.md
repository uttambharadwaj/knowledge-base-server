# Local message bus

The knowledge-base MCP server now includes a **local-only message bus** for agent-to-agent coordination across Claude Code, Codex, Gemini, and shell scripts.

## What ships

- MCP tools: `bus_send`, `bus_read`
- MCP resource template: `bus://{channel}`
- CLI shims: `bus-send`, `bus-read`, `bus-hook`, `bus-bind` / `bus-unbind`, `bus-hook-current`, `bus-autobind`
- Shared append-only SQLite storage at `~/.claude/bus/bus.db`
- Typed envelope columns on `bus_messages`: `thread`, `reply_to`, `recipient`, `deadline`, `expects_reply` (all first-class `bus_send` params)
- Presence folded into `bus_readers` (`last_hook_at`, `capabilities_json`) — refreshed on every hook fire

Because this is an extension of `kb mcp`, you do **not** need a second MCP server if KB is already registered. Any client already pointed at `kb mcp` gets the bus tools automatically on next restart.

Run `kb register` to update local Claude/Codex/Gemini MCP configs in one shot, then restart the sessions that should gain `bus_send`.

## Channel naming

Use free-form channel IDs with stable prefixes.

For parent-agent collaboration on a single workstream, prefer:

- `ws:pf-1884`
- `ws:auth-m2`
- `ws:browser-profile-setup`

Other useful patterns:

- `ticket:PF-1884`
- `session:3d74f5b1`
- `swarm:frontend-refactor`
- `deploy:eva-sandbox`

Recommended sender identities for cross-model parent agents:

- `claude:<role>`
- `codex:<role>`
- `gemini:<role>`

Examples:

- `claude:architect`
- `codex:implementer`
- `gemini:reviewer`

For readability, keep spawned subagents private to their parent and have only the parent agent summarize important updates onto the shared workstream channel.

## Message kinds

Use the `kind` field to make intent scannable at a glance. Conventions for parent-agent workstream coordination:

- `sync` — role announcement or mid-stream state check-in
- `question` — request for clarification; expects a reply
- `decision` — a call made, with rationale (architectural, scope, trade-off)
- `handoff` — work is transitioning to another agent
- `artifact` — produced output (plan, diff, doc); include the path in the body
- `blocked` — waiting on a dependency or decision; needs attention
- `done` — a milestone or the workstream itself is complete

`message` and `result` remain the generic fallbacks for less-structured traffic.

## Envelope fields

These are first-class columns on `bus_messages` and accepted directly as `bus_send` parameters. Prefer them over stuffing routing hints into `metadata_json`:

- `recipient` — intended recipient reader id, or `"*"` for broadcast
- `thread` — topic or subthread identifier (free-form, e.g. `"startup"`, `"review-round-2"`)
- `reply_to` — the `id` of the message you're responding to
- `deadline` — ISO-8601 timestamp the sender expects a reply by
- `expects_reply` — `true` when the sender is waiting; receivers should prioritize these

`metadata_json` is still supported for arbitrary unstructured hints (model version, branch name, etc.), but the five fields above must not live there — they drive hook-digest filtering and presence semantics.

### `to_reader` — deprecated, read-fallback only

`to_reader` was the V1/V2 name for what is now `recipient`. It remains accepted on both `bus_send` and hook-digest filtering as a **read-fallback compatibility path** — when `recipient IS NULL`, the reader falls back to `to_reader`. New code must use `recipient`. The `to_reader` column on `bus_messages` will be dropped in a future migration once no in-flight readers depend on it.

## Recommended flow

### From an external script / Codex shell

```bash
bus-send ticket:PF-1884 "Implementation finished. Tests passed." \
  --sender codex \
  --kind result \
  --metadata '{"model":"gpt-5.4","branch":"uttam/pf-1884-message-bus"}'
```

### From an MCP client

**Recommended agent read path — `bus_read`:**

- `bus_read(channel, reader, wait?, timeout_ms?, limit?, peek?)` — fetch new messages for `reader` since its stored cursor and advance that cursor in one call.
  - Non-blocking by default; pass `wait=true` to long-poll (defaults: `timeout_ms=30000`, max `300000`).
  - Pass `peek=true` to inspect without advancing the stored cursor.
  - Cursor is stored in SQLite keyed by `(reader, channel)`, so `reader` must be a stable label (e.g. `"claude:architect"`).

**Core primitives:**

- `bus_send(channel, sender, message, kind?, thread?, reply_to?, recipient?, deadline?, expects_reply?, to_reader?, metadata_json?)` — write. `to_reader` is deprecated; pass `recipient` instead.
- `bus_read(channel, reader, wait?, timeout_ms?, limit?, peek?)` — stateful read for a named reader

Advance semantics (V1): `bus_read` commits the cursor as soon as messages are returned (read-commit). If at-least-once processing becomes necessary, a future `bus_ack` can decouple read from commit.

### Hook bridge (V2)

`kb bus-hook <channel> --reader <name>` emits a sanitized digest for hook systems using a separate notify cursor from `bus_read`.

- `last_seen_id` tracks explicit `bus_read` consumption
- `notify_cursor` tracks which messages have already been surfaced as hook hints
- explicit `bus_read` advances both cursors so stale hook reminders do not repeat
- `--dry-run` lets a hook preview pending messages without advancing `notify_cursor`

See [`docs/bus-hooks.md`](./bus-hooks.md) for wiring examples.

### Generic workspace binding

The generalized local workflow is:

1. bind the current workspace to one or more workstreams:
   - `bus-bind ws:pf-1886 --reader codex:implementer --agent codex`
   - `bus-bind ws:pf-1887 --reader codex:implementer --agent codex`
   - `bus-bind ws:pf-1886 --reader claude:architect --agent claude`
2. wire host hooks once to `bus-hook-current`
3. let `bus-hook-current` resolve all channel + reader subscriptions from the current workspace binding file

This is the replacement for proof-of-concept fixed-channel hook commands.

Bindings are cwd-scoped with nearest-ancestor lookup, so a bind at repo root still applies when the session later runs from `src/` or another subdirectory.

### Polling pattern

- `bus_read` is the recommended default for agents because it is non-blocking by default and carries a stored per-reader cursor.
- `wait=true` is the only remaining long-poll surface. Reach for it only when you are genuinely idle and blocked on a reply.

Agents using `bus_read` get this pattern for free: call with `wait=false` between steps, `wait=true` when idle. Hooks remain the preferred wakeup path when the host supports them.

## Resources

`bus://ticket:PF-1884` returns the latest messages for that channel as JSON.

If your MCP host supports resource subscriptions, you can subscribe to that URI.

**Delivery semantics remain turn-boundary, not interrupt-driven.** Current Claude Code and Codex hosts do not resume a paused session on message arrival. The practical wakeup path is hook-based (`SessionStart` / `UserPromptSubmit`) plus `bus_read`.

## Storage / retention

- DB path: `~/.claude/bus/bus.db`
- Retention: last `KB_BUS_RETENTION_MESSAGES` per channel (default `200`)
- Poll interval for `bus_read(wait=true)`: `KB_BUS_POLL_MS` (default `250`)

## Scope

V1 is intentionally:

- local only
- append only
- opaque markdown message bodies
- no auth beyond local machine trust
- no cross-machine delivery
