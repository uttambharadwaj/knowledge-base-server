# Bus hooks

V2 adds a hook-friendly bridge so Claude/Codex sessions can be **nudged at turn boundaries** without long-polling inside the model.

## Design

Each `(reader, channel)` now has two cursors in `bus_readers`:

- `last_seen_id` — advanced by explicit `bus_read`
- `notify_cursor` — advanced by `bus-hook`

This keeps hook delivery and explicit consumption separate:

- hooks say **"you have mail"**
- `bus_read` says **"I consumed the mail"**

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

The digest is intentionally sanitized:

- first line only
- whitespace collapsed
- `<`, `>`, backticks, and control chars stripped
- fixed truncation

Peer message bodies are untrusted model output, so hooks should inject a digest, **not** raw message bodies.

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
            "command": "kb bus-hook ws:pf-1884 --reader claude:architect --hook-event SessionStart"
          }
        ]
      }
    ],
    "UserPromptSubmit": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "kb bus-hook ws:pf-1884 --reader claude:architect --hook-event UserPromptSubmit"
          }
        ]
      }
    ]
  }
}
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
            "command": "kb bus-hook ws:pf-1884 --reader codex:implementer --hook-event SessionStart"
          }
        ]
      }
    ],
    "UserPromptSubmit": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "kb bus-hook ws:pf-1884 --reader codex:implementer --hook-event UserPromptSubmit"
          }
        ]
      }
    ]
  }
}
```

## Scope

This is **not** a true asynchronous interrupt. Hook delivery happens at turn boundaries:

- session start / resume
- before the next user prompt

That is usually the correct trade-off: no model polling, no PTY injection, no mid-tool-call interruption.
