import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { delegationTracker, saveRun } from '../intelligence/agent-runtime/delegation-metrics.mjs';
import { metricsCommand } from './delegation-metrics.mjs';

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'delegation-test-'));
try {
  let time = 100;
  const cli = (...args) => metricsCommand(args, directory, () => time);
  const events = delegationTracker(() => time);
  const send = (method, params, threadId = 'parent') => events.observe({ method, params: { ...params, threadId } }, 'parent');
  const item = (id, tool, extra = {}) => ({ item: { type: 'collabAgentToolCall', id, tool, ...extra } });
  const spawn = item('s1', 'spawnAgent', { receiverThreadIds: ['secret-thread', 'second'],
    model: 'requested', reasoningEffort: 'medium', prompt: 'secret-prompt', status: 'completed' });
  send('bridge/modelPolicy', { model: 'pretend' });
  send('item/started', spawn);
  send('item/completed', item('bad', 'spawnAgent', { receiverThreadIds: ['failed'], status: 'failed' }));
  send('turn/started', { turn: { model: 'actual', effort: 'high' } }, 'secret-thread');
  assert.equal(events.snapshot(), null);
  send('item/completed', spawn);
  send('item/completed', spawn);
  for (const method of ['item/started', 'item/completed', 'item/completed']) {
    send(method, { item: { type: 'commandExecution', id: 'c', command: 'secret-command' } }, 'secret-thread');
  }
  for (const n of [10, 18, 18]) {
    send('thread/tokenUsage/updated', { tokenUsage: { total: { inputTokens: n, cachedInputTokens: 4, outputTokens: 0 },
      last: { inputTokens: 2 } } }, 'secret-thread');
  }
  send('thread/tokenUsage/updated', { tokenUsage: { last: { inputTokens: 3 } } }, 'second');
  time = 120;
  send('item/started', item('w', 'waitAgent'));
  time = 125;
  send('item/started', item('w2', 'wait'));
  send('turn/completed', { turn: { status: 'completed', usage: { inputTokens: 1 } } }, 'secret-thread');
  time = 130;
  send('item/completed', item('w', 'waitAgent', { agentsStates: { 'secret-thread': { status: 'completed' } } }));
  assert.equal(events.snapshot().waitMs, 10, 'Unfinished wait must not hide the completed interval');
  time = 140;
  send('item/completed', item('w2', 'wait'));
  send('item/completed', item('w2', 'wait'));
  const run = events.snapshot();
  assert.equal(run.waitMs, 20);
  assert.equal(run.agents.length, 2);
  const [first, second] = run.agents;
  assert.equal(first.requestedModel, 'requested');
  assert.equal(first.actualModel, 'actual');
  assert.equal(first.actualEffort, 'high');
  assert.equal(first.endedAt, 125);
  assert.equal(first.toolCalls, 1);
  assert.equal(first.inputTokens, 18);
  assert.equal(first.cachedInputTokens, 4);
  assert.equal(first.outputTokens, 0);
  assert.equal(second.usageScope, 'last');
  for (const key of ['actualModel', 'toolCalls', 'cachedInputTokens', 'outputTokens', 'endedAt']) assert.equal(second[key], null);
  assert.doesNotMatch(JSON.stringify(run), /secret-|pretend/);
  saveRun(run, directory);
  assert.throws(() => cli('review', run.id, '--findings', '1'));
  assert.throws(() => cli('finish', run.id, '--agent', '1', '--status', 'completed'));
  cli('review', run.id, '--agent', '1', '--findings', '3', '--accepted', '2', '--rework', '1');
  cli('review', run.id, '--agent', '1', '--accepted', '3');
  assert.equal(cli('report', run.id).accepted, 3);
  assert.equal(cli('report', run.id).runs[0].agents[0].durationMs, 25);
  const { id } = cli('start', '--kind', 'review', '--model', 'requested', '--effort', 'medium');
  time = 200;
  assert.throws(() => cli('finish', id, '--status', 'completed', '--findings', '1', '--accepted', '2'));
  assert.throws(() => cli('finish', id, '--status', 'completed', '--wait-ms', '100'));
  assert.throws(() => cli('finish', id, '--status', 'completed', '--input', '0', '--cached', '1'));
  assert.throws(() => cli('report', '../outside'));
  assert.throws(() => cli('start', '--model', '/home/private'));
  cli('finish', id, '--status', 'completed', '--tools', '0', '--wait-ms', '0');
  assert.throws(() => cli('finish', id, '--status', 'failed'));
  const summary = cli('report');
  assert.equal(summary.runCount, 2);
  assert.equal(summary.agentCount, 3);
  assert.equal(summary.fullTokenCountsKnown, 1);
  assert.equal(summary.actualModelKnown, 1);
  assert.equal(summary.assessed, 1);
  assert.equal(summary.acceptanceRate, 1);
  assert.equal(summary.runs[0].agents[0].toolCalls, 0);
  assert.equal(summary.runs[0].agents[0].inputTokens, null);
  assert.equal(cli('report', id).acceptanceRate, null);
  fs.writeFileSync(path.join(directory, id + '.json'), JSON.stringify({
    version: 1, id, source: 'manual', prompt: 'secret-input',
    agents: [{ startedAt: 1, inputTokens: 0, usageScope: 'threadTotal', prompt: 'secret-output' }]
  }));
  const sparse = cli('report', id);
  assert.equal(sparse.actualModelKnown, 0);
  assert.equal(sparse.fullTokenCountsKnown, 0);
  assert.equal(sparse.assessed, 0);
  assert.equal(sparse.runs[0].agents[0].inputTokens, 0);
  assert.equal(sparse.runs[0].agents[0].durationMs, null);
  assert.doesNotMatch(JSON.stringify(sparse), /secret-|prompt/);
  console.log('Delegation lifecycle, privacy, deduplication, evidence coverage and manual review passed.');
} finally {
  fs.rmSync(directory, { recursive: true, force: true });
}
