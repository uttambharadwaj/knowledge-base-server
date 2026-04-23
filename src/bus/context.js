import { mkdirSync, readFileSync, writeFileSync, existsSync, rmSync, realpathSync } from 'fs';
import { createHash } from 'crypto';
import { dirname, join } from 'path';
import { getBusHome } from './config.js';

function normalizeCwd(cwd) {
  const value = typeof cwd === 'string' ? cwd.trim() : '';
  if (!value) return '';
  try {
    return realpathSync(value);
  } catch {
    return value;
  }
}

function requireText(value, name) {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (!trimmed) throw new Error(`${name} is required`);
  return trimmed;
}

function getBindingsDir() {
  return join(getBusHome(), 'bindings');
}

function getBindingPath(agent, cwd) {
  const normalizedAgent = requireText(agent, 'agent');
  const normalizedCwd = normalizeCwd(requireText(cwd, 'cwd'));
  const hash = createHash('sha256').update(normalizedCwd).digest('hex');
  return join(getBindingsDir(), `${normalizedAgent}-${hash}.json`);
}

function readJson(path) {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

export function writeBusBinding({ agent, cwd, channel, reader }) {
  const normalizedAgent = requireText(agent, 'agent');
  const normalizedCwd = normalizeCwd(requireText(cwd, 'cwd'));
  const binding = {
    agent: normalizedAgent,
    cwd: normalizedCwd,
    channel: requireText(channel, 'channel'),
    reader: requireText(reader, 'reader'),
    updated_at: new Date().toISOString(),
  };
  const path = getBindingPath(normalizedAgent, normalizedCwd);
  mkdirSync(getBindingsDir(), { recursive: true });
  writeFileSync(path, JSON.stringify(binding, null, 2) + '\n', 'utf8');
  return binding;
}

export function readBusBinding({ agent, cwd }) {
  const normalizedAgent = requireText(agent, 'agent');
  let current = normalizeCwd(requireText(cwd, 'cwd'));
  while (current) {
    const binding = readJson(getBindingPath(normalizedAgent, current));
    if (binding) {
      return {
        agent: normalizedAgent,
        cwd: current,
        channel: requireText(binding.channel, 'channel'),
        reader: requireText(binding.reader, 'reader'),
        updated_at: binding.updated_at || null,
      };
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

export function clearBusBinding({ agent, cwd }) {
  const path = getBindingPath(agent, cwd);
  if (existsSync(path)) rmSync(path, { force: true });
}
