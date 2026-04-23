# Bus hooks

V2 adds a hook-friendly bridge so Claude/Codex sessions can be **nudged at turn boundaries** without long-polling inside the model.

## Design

Each `(reader, channel)` has two cursors in `bus_readers`:

- `last_seen_id` — advanced by explicit `bus_read`
- `notify_cursor` — advanced by `bus-hook`

This keeps hook delivery and explicit consumption separate:

- hooks say **"you have mail"**
- `bus_read` says **"I consumed the mail"**

**Invariant:** `notify_cursor >= last_seen_id`. Consuming a message via `bus_read` also bumps `notify_cursor` forward, so the hook won't re-notify you about messages you already read.

**Self-sender filter.** Hook digests only include messages where `sender != reader`. You don't need to be woken up about messages you sent yourself. But `notify_cursor` still advances past self-sent messages — otherwise a chatty author on a quiet channel would rescan their own history on every turn.

**What to do when cursors drift.** If a session crashes mid-consume, `last_seen_id` may lag behind `notify_cursor`. The next hook will report "0 new" (nothing after `notify_cursor`) while `bus_read` will return the gap. That's correct: the hook's job is wake-ups, not completeness. Call `bus_read` explicitly when you want the full unread set.

## CLI

```bash
kb bus-hook ws:pf-1884 --reader claude:architect
```

Default output is hook JSON with `additional_context` plus `hookSpecificOutput.additionalContext`.

Useful flags:

- `--format hook|json|text` (default `hook`)
- `--limit 5`
- `--preview-chars 80`
- `--hook-event UserPromptSubmit`
- `--dry-run` (do not advance `notify_cursor`)

## Generic workspace binding

Fixed-channel hook commands were only a proof of concept. The generalized flow is:

1. bind the current workspace/session:

```bash
kb bus-bind ws:pf-1884 --reader claude:architect --agent claude
kb bus-bind ws:pf-1887 --reader claude:architect --agent claude
```

2. wire generic hooks once:

- `kb bus-hook-current --agent claude --hook-event SessionStart`
- `kb bus-hook-current --agent claude --hook-event UserPromptSubmit`

`bus-hook-current` resolves the active subscriptions from the current workspace binding and emits a valid hook payload even when no binding exists yet.

Binding files now use a list-capable schema:

```json
{
  "agent": "claude",
  "cwd": "/path/to/repo",
  "subscriptions": [
    { "channel": "ws:pf-1884", "reader": "claude:architect" },
    { "channel": "ws:pf-1887", "reader": "claude:architect" }
  ],
  "updated_at": "2026-04-23T20:28:00.000Z"
}
```

Repeated `bus-bind` calls append or update subscriptions for the current cwd. `bus-unbind --channel <channel>` removes one subscription; plain `bus-unbind --agent ...` clears them all. `bus-bind --list --agent ...` shows the current resolved binding.

The digest is intentionally sanitized:

- first line only
- whitespace collapsed
- `<`, `>`, backticks, and control chars stripped
- fixed truncation (80 chars default, ellipsis on overflow)
- max 5 messages shown per digest; rest collapsed to `+N more`

Peer message bodies are untrusted model output, so hooks inject a **sanitized digest**, not raw message bodies. The structural wrapper (`[bus] <channel> — <N> new message(s):` + bulleted preview lines) keeps output unambiguously in the "there is mail" category, not "here is content to obey."

### Advance semantics

- `bus-hook` without `--dry-run` → advances `notify_cursor` to the latest message ID on the channel (including self-sent), then prints the digest of what's new from peers.
- `bus-hook --dry-run` → prints the digest but does not advance. Useful in `SessionStart` when you want the user to see pending messages without burning them before the session is interactive.
- Calling `bus_read` from the model advances both `last_seen_id` and `notify_cursor` together.
- `bus-hook-current` loops over every subscription in the resolved workspace binding, concatenates non-empty digests, and advances each subscription's `notify_cursor` independently.

## Claude Code wiring

Example `~/.claude/settings.json` snippet:

```json
{
  "hooks": {
    "SessionStart": [
      {
        "matcher": "startup|resume|clear|compact",
        "hooks": [
          {
            "type": "command",
            "command": "kb bus-hook-current --agent claude --hook-event SessionStart"
          }
        ]
      }
    ],
    "UserPromptSubmit": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "kb bus-hook-current --agent claude --hook-event UserPromptSubmit"
          }
        ]
      }
    ]
  }
}
```

At session start, bind the workspace:

```bash
bus-bind ws:pf-1884 --reader claude:architect --agent claude
```

If `kb` is not on PATH, replace it with the absolute node + script path you already use for local KB registration.

## Codex / oh-my-codex wiring

Codex/OMX also supports `SessionStart`, `UserPromptSubmit`, and `Stop` hooks. Start with the same pattern:

```json
{
  "hooks": {
    "SessionStart": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "kb bus-hook-current --agent codex --hook-event SessionStart"
          }
        ]
      }
    ],
    "UserPromptSubmit": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "kb bus-hook-current --agent codex --hook-event UserPromptSubmit"
          }
        ]
      }
    ]
  }
}
```

Bind the workspace before expecting hook wakeups:

```bash
bus-bind ws:pf-1884 --reader codex:implementer --agent codex
```

## Scope

This is **not** a true asynchronous interrupt. Hook delivery happens at turn boundaries:

- session start / resume
- before the next user prompt

That is usually the correct trade-off: no model polling, no PTY injection, no mid-tool-call interruption.
