// Local evidence only. No prompts, messages, task names, thread IDs or tool arguments.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const metricsDirectory = fileURLToPath(new URL('../../.totem-index/delegations/', import.meta.url));
const runId = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const tools = new Set(['commandExecution', 'fileChange', 'mcpToolCall', 'dynamicToolCall',
  'webSearch', 'imageView', 'imageGeneration', 'collabAgentToolCall', 'collabToolCall']);
const validId = id => typeof id === 'string' && id.length > 0 && id.length <= 256;
export const modelName = name => typeof name === 'string' && /^[a-z0-9][a-z0-9._-]{0,79}$/i.test(name)
  && !/^(sk-|gh[pousr]_|github_pat_)/i.test(name) ? name : null;
export const effortName = value => ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'].includes(value) ? value : null;
const count = n => Number.isSafeInteger(n) && n >= 0 ? n : null;

export function newRun(source) {
  return { version: 1, id: randomUUID(), source, waitMs: null, agents: [] };
}

export function agentRecord(startedAt, model, effort) {
  return { kind: null, startedAt, endedAt: null, status: 'unconfirmed', requestedModel: modelName(model),
    requestedEffort: effortName(effort), actualModel: null, actualEffort: null,
    usageScope: null, inputTokens: null, cachedInputTokens: null, outputTokens: null,
    toolCalls: null, findings: null, accepted: null, rework: null };
}

function recordUsage(row, scope, data) {
  if (!data || (row.usageScope === 'threadTotal' && scope !== 'threadTotal')) return;
  const fields = { inputTokens: count(data.inputTokens ?? data.input_tokens),
    cachedInputTokens: count(data.cachedInputTokens ?? data.cached_input_tokens),
    outputTokens: count(data.outputTokens ?? data.output_tokens) };
  if (Object.values(fields).some(value => value !== null)) Object.assign(row, fields, { usageScope: scope });
}

export function notificationThread(params) {
  return params?.threadId ?? params?.thread?.id ?? params?.turn?.threadId ?? params?.item?.senderThreadId;
}

// Per execution. Keep only projected counters for early notifications until the
// parent confirms a successful spawn. Never promote unrelated threads to agents.
export function delegationTracker(now = Date.now) {
  const run = newRun('app-server');
  const threads = new Map(), waiting = new Map(), closedWaits = new Set();
  const intervals = [];
  function thread(id, time) {
    if (!threads.has(id)) threads.set(id, { row: agentRecord(time), confirmed: false, calls: new Set() });
    return threads.get(id);
  }
  function complete(row, state, time) {
    if (row.endedAt !== null) return;
    const raw = state?.status ?? state;
    const status = typeof raw === 'object' && raw && Object.hasOwn(raw, 'completed') ? 'completed' : raw;
    if (['completed', 'failed', 'errored', 'interrupted', 'closed', 'shutdown'].includes(status)) {
      row.status = status;
      row.endedAt = time;
    }
  }
  function observe({ method, params }, root) {
    if (!root || !params) return;
    const id = notificationThread(params) ?? root;
    if (!validId(id)) return;
    const item = params.item;
    const time = now();
    const child = id === root ? null : thread(id, time);
    if (child) {
      const { row, calls } = child;
      if (method === 'thread/started' || method === 'turn/started') {
        const event = params.turn ?? params.thread;
        row.actualModel = modelName(event?.model) ?? row.actualModel;
        row.actualEffort = effortName(event?.reasoningEffort ?? event?.effort) ?? row.actualEffort;
      }
      if (method === 'thread/tokenUsage/updated') {
        // Snapshots replace one another. "last" alone is never a thread total.
        recordUsage(row, 'last', params.tokenUsage?.last);
        recordUsage(row, 'threadTotal', params.tokenUsage?.total);
      }
      if (method === 'turn/completed') {
        recordUsage(row, 'turn', params.turn?.usage);
        complete(row, params.turn, time);
      }
      if (['item/started', 'item/completed'].includes(method) && tools.has(item?.type) && validId(item.id)) {
        calls.add(item.id);
        row.toolCalls = calls.size;
      }
    }
    if (!['collabAgentToolCall', 'collabToolCall'].includes(item?.type) || (child && !child.confirmed)) return;
    if (!child && ['wait', 'waitAgent'].includes(item.tool) && validId(item.id) && !closedWaits.has(item.id)) {
      if (method === 'item/started' && !waiting.has(item.id)) {
        waiting.set(item.id, time);
      } else if (method === 'item/completed' && waiting.has(item.id)) {
        const start = waiting.get(item.id);
        waiting.delete(item.id);
        closedWaits.add(item.id);
        intervals.push([start, Math.max(time, start)]);
      }
    }
    if (method !== 'item/completed') return;
    if (item.tool === 'spawnAgent' && item.status === 'completed' && Array.isArray(item.receiverThreadIds)) {
      for (const receiver of item.receiverThreadIds) {
        if (!validId(receiver) || receiver === root) continue;
        const target = thread(receiver, time);
        if (target.confirmed) continue;
        target.confirmed = true;
        target.row.requestedModel = modelName(item.model);
        target.row.requestedEffort = effortName(item.reasoningEffort ?? item.effort);
        run.agents.push(target.row);
      }
    }
    for (const [receiver, state] of Object.entries(item.agentsStates ?? item.agentStates ?? {})) {
      const target = threads.get(receiver);
      if (!target?.confirmed) continue;
      target.row.actualModel = modelName(state?.model) ?? target.row.actualModel;
      complete(target.row, state, time);
    }
  }
  function snapshot() {
    if (!run.agents.length) return null;
    const record = structuredClone(run);
    // Unfinished waits cannot contribute time or hide a completed interval.
    let until = 0;
    for (const [start, end] of intervals.sort((a, b) => a[0] - b[0])) {
      record.waitMs = (record.waitMs ?? 0) + Math.max(0, end - Math.max(start, until));
      until = Math.max(end, until);
    }
    return record;
  }
  return { observe, snapshot };
}

function location(directory, id) {
  if (!runId.test(id)) throw new Error('Invalid delegation record ID');
  return path.join(directory, id + '.json');
}

export function saveRun(run, directory = metricsDirectory) {
  const file = location(directory, run.id);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (fs.lstatSync(directory).isSymbolicLink()) throw new Error('Refusing linked metrics directory');
  const temp = path.join(directory, randomUUID() + '.tmp');
  fs.writeFileSync(temp, JSON.stringify(run) + '\n', { mode: 0o600, flag: 'wx' });
  try { fs.renameSync(temp, file); } finally { fs.rmSync(temp, { force: true }); }
}

// Even an older or externally edited record must never introduce arbitrary
// fields into the report. Missing evidence stays null, including zero counts.
function projectRow(raw) {
  if (!raw || count(raw.startedAt) === null) throw new Error('Invalid delegation start');
  const row = agentRecord(raw.startedAt, raw.requestedModel, raw.requestedEffort);
  if (['review', 'implementation', 'test', 'research', 'other'].includes(raw.kind)) row.kind = raw.kind;
  if (['completed', 'failed', 'errored', 'interrupted', 'closed', 'shutdown'].includes(raw.status)
      && count(raw.endedAt) !== null && raw.endedAt >= row.startedAt) {
    row.status = raw.status;
    row.endedAt = raw.endedAt;
  }
  row.actualModel = modelName(raw.actualModel);
  row.actualEffort = effortName(raw.actualEffort);
  if (['last', 'turn', 'threadTotal', 'manual'].includes(raw.usageScope)) recordUsage(row, raw.usageScope, raw);
  if (row.inputTokens !== null && row.cachedInputTokens > row.inputTokens) row.cachedInputTokens = null;
  for (const key of ['toolCalls', 'findings', 'accepted', 'rework']) row[key] = count(raw[key]);
  if (row.findings === null || row.accepted > row.findings) row.accepted = null;
  return row;
}

export function readRun(id, directory = metricsDirectory) {
  const file = location(directory, id);
  if (fs.lstatSync(directory).isSymbolicLink() || !fs.lstatSync(file).isFile()) throw new Error('Invalid record path');
  const run = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (run?.id !== id || run.version !== 1 || !['app-server', 'manual'].includes(run.source)
      || !Array.isArray(run.agents) || !run.agents.length) throw new Error('Invalid delegation record');
  return { version: 1, id, source: run.source, waitMs: count(run.waitMs), agents: run.agents.map(projectRow) };
}

export function reports(directory = metricsDirectory) {
  if (!fs.existsSync(directory)) return [];
  return fs.readdirSync(directory).filter(name => name.endsWith('.json') && runId.test(name.slice(0, -5)))
    .map(name => readRun(name.slice(0, -5), directory))
    .sort((a, b) => b.agents[0].startedAt - a.agents[0].startedAt);
}
