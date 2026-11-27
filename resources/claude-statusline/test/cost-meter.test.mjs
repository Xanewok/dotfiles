import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

delete process.env.COST_METER_USD;   // the meter reads it once, at import: these tests check the token view
const { costMeter } = await import('../cc/cost-meter.mjs');
const { computeCost, priceFor } = await import('../lib/usage.mjs');

let n = 0;
function turn(model, usage, text = 'ok') {
  n += 1;
  return {
    type: 'assistant',
    timestamp: '2026-11-27T10:00:00.000Z',
    message: { id: `msg_${n}`, model, role: 'assistant', content: [{ type: 'text', text }], usage },
  };
}

function writeJsonl(path, records) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, records.map((r) => JSON.stringify(r)).join('\n') + '\n');
}

// One session in a fresh directory: `main` records, and `subagents` as { relative path: records }.
function meter(mainModel, main, subagents = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'cost-meter-'));
  try {
    const transcript = join(dir, 'session.jsonl');
    writeJsonl(transcript, main);
    for (const [rel, records] of Object.entries(subagents)) {
      writeJsonl(join(dir, 'session', 'subagents', rel), records);
    }
    return costMeter({ model: { id: mainModel }, transcript_path: transcript });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('cache reads weigh at each model\'s own read price', () => {
  const reads = { cache_read_input_tokens: 1_000_000 };
  assert.equal(meter('claude-opus-5-5', [turn('claude-opus-5-5', reads)]), '\u{1F9E0} 50k /seg');
  assert.equal(meter('claude-sonnet-5-5', [turn('claude-sonnet-5-5', reads)]), '\u{1F9E0} 50k /seg');
  assert.equal(meter('claude-fable-5-2', [turn('claude-fable-5-2', reads)]), '\u{1F9E0} 25k /seg');
  assert.equal(meter('claude-opus-5', [turn('claude-opus-5', reads)]), '\u{1F9E0} 100k /seg');
});

test('computeCost prices reads and both write TTLs from the table', () => {
  assert.equal(computeCost({ cache_read: 1_000_000 }, 'claude-opus-5-5').cost_usd, 0.2);
  assert.equal(computeCost({ cache_read: 1_000_000 }, 'claude-fable-5-1').cost_usd, 0.25);
  const writes = { cache_creation: 1_000_000, cache_creation_1h: 400_000 };
  assert.equal(computeCost(writes, 'claude-opus-5-5').cost_usd, 6.2);
});

test('a mixed-model segment sums in main-model input-equivalent tokens', () => {
  const main = [
    turn('claude-opus-5-5', { input_tokens: 10_000 }),
    turn('claude-haiku-5-5', { input_tokens: 1_000_000 }),
  ];
  // 10k + 1M x ($0.10 / $4)
  assert.equal(meter('claude-opus-5-5', main), '\u{1F9E0} 35k /seg');
});

test('a model without a price falls back to fixed weights and marks the number', () => {
  const main = [turn('unpriced-model', { input_tokens: 2_000, output_tokens: 200 })];
  assert.equal(meter('claude-opus-5-5', main), '\u{1F9E0} ~3k /seg');
});

test('a workflow agent nested under subagents/workflows/ is counted', () => {
  const main = [turn('claude-opus-5-5', { input_tokens: 1_000 })];
  const subagents = { 'workflows/wf_1/agent-a.jsonl': [turn('claude-opus-5-5', { input_tokens: 20_000 })] };
  assert.equal(meter('claude-opus-5-5', main, subagents), '\u{1F9E0} 1k + \u{1F916} 20k /seg');
});

test('an assistant turn that mentions compact_boundary is counted', () => {
  const main = [turn('claude-opus-5-5', { input_tokens: 30_000 }, 'a compact_boundary record resets the tally')];
  assert.equal(meter('claude-opus-5-5', main), '\u{1F9E0} 30k /seg');
});

test('a real compact_boundary record starts a new segment', () => {
  const main = [
    turn('claude-opus-5-5', { input_tokens: 40_000 }),
    { type: 'system', subtype: 'compact_boundary', timestamp: '2026-11-27T11:00:00.000Z' },
    turn('claude-opus-5-5', { input_tokens: 7_000 }),
  ];
  assert.equal(meter('claude-opus-5-5', main), '\u{1F9E0} 7k /seg');
});

test('priceFor takes an exact id over a shorter prefix, else the longest prefix', () => {
  assert.equal(priceFor('claude-opus-5-5').input, 4);
  assert.equal(priceFor('claude-opus-5').input, 5);
  assert.equal(priceFor('claude-opus-5-5[1m]').input, 4);
  assert.equal(priceFor('claude-haiku-4-5-20251001').cache_read, 0.1);
  assert.equal(priceFor('claude-unknown-1'), null);
});
