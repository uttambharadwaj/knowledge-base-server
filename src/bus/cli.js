import { readFileSync } from 'fs';
import { clearBusBinding, readBusBinding, writeBusBinding } from './context.js';
import {
  advanceBusNotifications,
  formatBusNotificationDigest,
  readBusInbox,
  readBusNotifications,
  sendBusMessage,
} from './service.js';

function readHookInput() {
  if (process.stdin.isTTY) return {};
  let raw = '';
  try {
    raw = readFileSync(0, 'utf8').trim();
  } catch (error) {
    if (error && typeof error === 'object' && error.code === 'EAGAIN') {
      return {};
    }
    throw error;
  }
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

function readFlag(args, name, fallback = undefined) {
  const index = args.findIndex(arg => arg === name || arg.startsWith(`${name}=`));
  if (index === -1) return fallback;
  const arg = args[index];
  if (arg.includes('=')) return arg.split('=').slice(1).join('=');
  return args[index + 1] ?? fallback;
}

function removeFlags(args, names) {
  const output = [];
  for (let i = 0; i < args.length; i += 1) {
    const current = args[i];
    const flag = names.find(name => current === name || current.startsWith(`${name}=`));
    if (!flag) {
      output.push(current);
      continue;
    }
    if (current === flag) i += 1;
  }
  return output;
}

function printJson(value) {
  console.log(JSON.stringify(value, null, 2));
}

export async function runBusSendCli(args) {
  const sender = readFlag(args, '--sender', process.env.MINO_BUS_SENDER || process.env.USER || 'cli');
  const kind = readFlag(args, '--kind', 'message');
  const thread = readFlag(args, '--thread');
  const reply_to = readFlag(args, '--reply-to');
  const recipient = readFlag(args, '--recipient', readFlag(args, '--to'));
  const deadline = readFlag(args, '--deadline');
  const metadata_json = readFlag(args, '--metadata');
  const expects_reply = args.includes('--expects-reply') ? true : undefined;
  const positional = removeFlags(args, ['--sender', '--kind', '--thread', '--reply-to', '--recipient', '--to', '--deadline', '--metadata']);
  const [channel, ...messageParts] = positional;
  const message = messageParts.join(' ').trim();

  if (!channel || !message) {
    console.error('Usage: bus-send <channel> <message> [--sender <name>] [--kind <kind>] [--thread <thread>] [--reply-to <id>] [--recipient <reader>] [--deadline <iso8601>] [--expects-reply] [--metadata <json>]');
    process.exit(1);
  }

  printJson(sendBusMessage({
    channel,
    sender,
    message,
    kind,
    thread,
    reply_to,
    recipient,
    deadline,
    expects_reply,
    metadata_json,
  }));
}

export async function runBusReadCli(args) {
  const reader = readFlag(args, '--reader');
  const limit = readFlag(args, '--limit', '50');
  const timeout_ms = readFlag(args, '--timeout-ms', '30000');
  const wait = args.includes('--wait');
  const peek = args.includes('--peek');
  const positional = [];
  for (let i = 0; i < args.length; i += 1) {
    const current = args[i];
    if (current === '--wait' || current === '--peek') continue;
    const flagWithValue = ['--reader', '--limit', '--timeout-ms'].find(
      name => current === name || current.startsWith(`${name}=`)
    );
    if (flagWithValue) {
      if (current === flagWithValue) i += 1;
      continue;
    }
    positional.push(current);
  }
  const [channel] = positional;

  if (!channel || !reader) {
    console.error('Usage: bus-read <channel> --reader <name> [--wait] [--timeout-ms <ms>] [--limit <n>] [--peek]');
    process.exit(1);
  }

  printJson(await readBusInbox({
    channel,
    reader,
    wait,
    timeout_ms: Number(timeout_ms),
    limit: Number(limit),
    peek,
  }));
}

export async function runBusHookCli(args) {
  const reader = readFlag(args, '--reader');
  const limit = readFlag(args, '--limit', '5');
  const preview_chars = readFlag(args, '--preview-chars', '80');
  const format = readFlag(args, '--format', 'hook');
  const hookEventName = readFlag(args, '--hook-event', 'UserPromptSubmit');
  const capabilities_json = readFlag(args, '--capabilities');
  const dryRun = args.includes('--dry-run');
  const positional = removeFlags(args, ['--reader', '--limit', '--preview-chars', '--format', '--hook-event', '--capabilities']);
  const filtered = positional.filter(arg => arg !== '--dry-run');
  const [channel] = filtered;

  if (!channel || !reader) {
    console.error('Usage: bus-hook <channel> --reader <name> [--format hook|json|text] [--limit <n>] [--preview-chars <n>] [--hook-event <name>] [--capabilities <json>] [--dry-run]');
    process.exit(1);
  }

  const notifications = readBusNotifications({
    channel,
    reader,
    limit: Number(limit),
    preview_chars: Number(preview_chars),
  });

  if (!dryRun) {
    advanceBusNotifications({ channel, reader, to_id: notifications.advanced_to, capabilities_json });
  }

  if (format === 'json') {
    printJson(notifications);
    return;
  }

  const digest = formatBusNotificationDigest(notifications);
  if (format === 'text') {
    if (digest) console.log(digest);
    return;
  }

  printJson({
    additional_context: digest,
    hookSpecificOutput: {
      hookEventName,
      additionalContext: digest,
    },
  });
}

export async function runBusBindCli(args) {
  const reader = readFlag(args, '--reader');
  const agent = readFlag(args, '--agent');
  const list = args.includes('--list');
  const positional = removeFlags(args, ['--reader', '--agent']);
  const [channel] = positional;
  const cwd = process.cwd();

  if (!agent) {
    console.error('Usage: bus-bind <channel> --reader <name> --agent <claude|codex> | bus-bind --list --agent <claude|codex>');
    process.exit(1);
  }

  if (list) {
    printJson(readBusBinding({ agent, cwd }) ?? { agent, cwd, subscriptions: [] });
    return;
  }

  if (!channel || !reader) {
    console.error('Usage: bus-bind <channel> --reader <name> --agent <claude|codex>');
    process.exit(1);
  }

  printJson(writeBusBinding({ agent, cwd, channel, reader }));
}

export async function runBusUnbindCli(args) {
  const agent = readFlag(args, '--agent');
  const channel = readFlag(args, '--channel');
  const cwd = process.cwd();
  if (!agent) {
    console.error('Usage: bus-unbind --agent <claude|codex> [--channel <channel>]');
    process.exit(1);
  }
  clearBusBinding({ agent, cwd, channel });
  printJson({ ok: true, agent, cwd, channel: channel || null });
}

export async function runBusHookCurrentCli(args) {
  const agent = readFlag(args, '--agent');
  const format = readFlag(args, '--format', 'hook');
  const hookEventName = readFlag(args, '--hook-event', 'UserPromptSubmit');
  const capabilities_json = readFlag(args, '--capabilities');
  const dryRun = args.includes('--dry-run');
  const hookInput = readHookInput();
  const cwd = hookInput.cwd || process.cwd();

  if (!agent) {
    console.error('Usage: bus-hook-current --agent <claude|codex> [--hook-event <name>] [--format hook|json|text] [--dry-run]');
    process.exit(1);
  }

  const binding = readBusBinding({ agent, cwd });
  if (!binding) {
    if (format === 'json') {
      printJson({ agent, cwd, binding: null, total_new: 0 });
      return;
    }
    if (format === 'text') return;
    printJson({
      additional_context: '',
      hookSpecificOutput: {
        hookEventName,
        additionalContext: '',
      },
    });
    return;
  }

  const notifications = binding.subscriptions.map(subscription => readBusNotifications({
    channel: subscription.channel,
    reader: subscription.reader,
    limit: 5,
    preview_chars: 80,
  }));

  if (!dryRun) {
    notifications.forEach(notification => {
      advanceBusNotifications({
        channel: notification.channel,
        reader: notification.reader,
        to_id: notification.advanced_to,
        capabilities_json,
      });
    });
  }

  if (format === 'json') {
    printJson({
      agent,
      cwd,
      binding,
      notifications,
      total_new: notifications.reduce((sum, notification) => sum + notification.total_new, 0),
    });
    return;
  }

  const digests = notifications
    .map(notification => formatBusNotificationDigest(notification))
    .filter(Boolean);
  const digest = digests.join('\n\n');

  if (format === 'text') {
    if (digest) console.log(digest);
    return;
  }

  printJson({
    additional_context: digest,
    hookSpecificOutput: {
      hookEventName,
      additionalContext: digest,
    },
  });
}
