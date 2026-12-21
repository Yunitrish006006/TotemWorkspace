import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { agentRecord, effortName, modelName, newRun, readRun, reports, saveRun } from '../intelligence/agent-runtime/delegation-metrics.mjs';

const options = {
  start: ['kind', 'model', 'effort'],
  finish: ['status', 'actual-model', 'actual-effort', 'input', 'cached', 'output', 'tools', 'wait-ms', 'findings', 'accepted', 'rework'],
  review: ['agent', 'kind', 'findings', 'accepted', 'rework'],
  report: []
};
const select = (value, choices) => choices.includes(value) ? value : null;
function number(value) {
  return /^(0|[1-9]\d*)$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : null;
}
function field(values, key, parse) {
  if (values[key] === undefined) return null;
  const value = parse(values[key]);
  if (value === null) throw new Error('Invalid --' + key);
  return value;
}
function annotate(row, values) {
  const kind = field(values, 'kind', v => select(v, ['review', 'implementation', 'test', 'research', 'other']));
  if (kind) row.kind = kind;
  for (const key of ['findings', 'accepted', 'rework']) {
    if (key in values) row[key] = field(values, key, number);
  }
  if (row.accepted !== null && (row.findings === null || row.accepted > row.findings)) {
    throw new Error('Accepted findings must be within the reported total');
  }
}

function summarize(runs) {
  const agents = runs.flatMap(run => run.agents);
  const assessed = agents.filter(a => a.findings !== null && a.accepted !== null);
  const sum = key => assessed.length ? assessed.reduce((n, a) => n + a[key], 0) : null;
  const accepted = sum('accepted'), findings = sum('findings');
  return {
    runCount: runs.length, agentCount: agents.length, assessed: assessed.length, findings, accepted,
    acceptanceRate: findings ? accepted / findings : null,
    actualModelKnown: agents.filter(a => a.actualModel !== null).length,
    fullTokenCountsKnown: agents.filter(a => ['manual', 'threadTotal'].includes(a.usageScope)
      && a.inputTokens !== null && a.outputTokens !== null && a.cachedInputTokens !== null).length,
    runs: runs.map(run => ({ ...run, agents: run.agents.map((row, index) => ({
      ...row, agent: index + 1, durationMs: row.endedAt === null ? null : Math.max(0, row.endedAt - row.startedAt)
    })) }))
  };
}

export function metricsCommand(args, directory, now = Date.now) {
  const [action, ...rest] = args;
  if (!Object.hasOwn(options, action)) throw new Error('Use start, finish ID, review ID or report [ID]');
  const { values, positionals } = parseArgs({ args: rest, allowPositionals: true,
    options: Object.fromEntries(options[action].map(name => [name, { type: 'string' }])) });
  const [id] = positionals;
  if (positionals.length > 1 || (action === 'start' && id !== undefined)
      || (['finish', 'review'].includes(action) && !id)) throw new Error('Invalid record ID arguments');
  if (action === 'report') return summarize(id ? [readRun(id, directory)] : reports(directory));
  const run = action === 'start' ? newRun('manual') : readRun(id, directory);
  if (action === 'start') {
    run.agents.push(agentRecord(now(), field(values, 'model', modelName), field(values, 'effort', effortName)));
  }
  const index = field(values, 'agent', number) ?? (run.agents.length === 1 ? 1 : null);
  if (!index || index > run.agents.length) throw new Error('Select a valid --agent number from report');
  const row = run.agents[index - 1];
  if (action === 'finish') {
    if (run.source !== 'manual' || row.endedAt !== null) throw new Error('Only open manual records can be finished');
    row.status = field(values, 'status', v => select(v, ['completed', 'failed', 'interrupted']));
    if (!row.status) throw new Error('Explicit --status required');
    row.endedAt = now();
    row.actualModel = field(values, 'actual-model', modelName);
    row.actualEffort = field(values, 'actual-effort', effortName);
    row.toolCalls = field(values, 'tools', number);
    run.waitMs = field(values, 'wait-ms', number);
    if (run.waitMs > row.endedAt - row.startedAt) throw new Error('Wait exceeds observed interval');
    row.inputTokens = field(values, 'input', number);
    row.cachedInputTokens = field(values, 'cached', number);
    row.outputTokens = field(values, 'output', number);
    if (row.inputTokens !== null && row.cachedInputTokens > row.inputTokens) throw new Error('Cached input exceeds total input');
    if ([row.inputTokens, row.cachedInputTokens, row.outputTokens].some(n => n !== null)) row.usageScope = 'manual';
  }
  annotate(row, values);
  saveRun(run, directory);
  return { id: run.id, agent: index, status: row.status };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { console.log(JSON.stringify(metricsCommand(process.argv.slice(2)), null, 2)); }
  catch (error) {
    console.error(error.code || error instanceof SyntaxError ? 'Invalid delegation arguments or local record' : error.message);
    process.exitCode = 1;
  }
}
