import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', 'statusline-cache.sh');

// HOME is a temp dir because the script snapshots rate_limits under $HOME/.claude; the node meters are switched
// off so only the bash segments render.
function render(payload) {
  const home = mkdtempSync(join(tmpdir(), 'statusline-'));
  try {
    const env = { ...process.env, HOME: home, COST_METER_BIN: '/nonexistent', LATENCY_METER_BIN: '/nonexistent' };
    const r = spawnSync('bash', [SCRIPT], { input: JSON.stringify(payload), encoding: 'utf8', env });
    return r.stdout;
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

const now = () => Math.floor(Date.now() / 1000);

test('a fractional rate-limit percentage renders the budget', () => {
  const out = render({
    rate_limits: {
      five_hour: { used_percentage: 62.5, resets_at: now() + 7200 },
      seven_day: { used_percentage: 10, resets_at: now() + 5 * 86400 },
    },
  });
  assert.match(out, /\u{1F50B} 5h .*38%/u);
});

test('prompt_cache warm shows the minutes left to expires_at', () => {
  const out = render({ prompt_cache: { warm: true, ttl: '1h', expires_at: now() + 630, recache_tokens_if_cold: 120000 } });
  assert.equal(out, '\u{1F525}[10m]');
});

test('prompt_cache cold shows the rewrite the next turn pays', () => {
  const out = render({ prompt_cache: { warm: false, expires_at: null, recache_tokens_if_cold: 120000 } });
  assert.equal(out, '❄️ COLD · next 120k');
});

test('prompt_cache past expires_at is cold even when it says warm', () => {
  const out = render({ prompt_cache: { warm: true, expires_at: now() - 5, recache_tokens_if_cold: 45000 } });
  assert.equal(out, '❄️ COLD · next 45k');
});

test('mid-turn shows working even when prompt_cache is present', () => {
  const dir = mkdtempSync(join(tmpdir(), 'statusline-tp-'));
  try {
    const transcript = join(dir, 'session.jsonl');
    const record = { type: 'assistant', timestamp: new Date().toISOString(), message: { stop_reason: 'tool_use' } };
    writeFileSync(transcript, JSON.stringify(record) + '\n');
    const prompt_cache = { warm: true, expires_at: now() + 630, recache_tokens_if_cold: 120000 };
    assert.equal(render({ transcript_path: transcript, prompt_cache }), '⏳');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('without prompt_cache the warmth comes from the transcript', () => {
  const dir = mkdtempSync(join(tmpdir(), 'statusline-tp-'));
  try {
    const transcript = join(dir, 'session.jsonl');
    const record = {
      type: 'assistant',
      timestamp: new Date(Date.now() - 90_000).toISOString(),
      message: { stop_reason: 'end_turn', usage: { cache_creation: { ephemeral_1h_input_tokens: 1000 } } },
    };
    writeFileSync(transcript, JSON.stringify(record) + '\n');
    assert.equal(render({ transcript_path: transcript }), '\u{1F525}[58m]');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
