#!/usr/bin/env node
// cost-meter.mjs — statusLine segment: what continuing costs, so "when to compact" is legible LIVE.
//
// Default unit is TOKENS (set COST_METER_USD=1 for dollars — notional on a flat-rate subscription, where the
// constraint is rate-limit burn + context quality, not money). Shown, all for the CURRENT segment (since the
// last compaction — a new segment starts from the compacted SUMMARY, not the dropped prefix, so these numbers
// reset at each compaction and then climb, which is the "ballooning" signal):
//   🧠 <tok> — MAIN-session burn this segment: every assistant turn re-reads the whole current window (cheap
//              from a warm cache, dear from a cold one), and the window grows each turn, so this sum climbs
//              ~quadratically within a segment (Σ ≈ turns × avg-window). THIS is the number that says "compact — the segment is steep."
//   🤖 <tok> — subagent burn this segment. Subagents run in their own contexts and DON'T inflate the main
//              window, so a fanout / dynamic-workflow burst is invisible to the context meter. Summed from
//              every *.jsonl under <session>/subagents/, workflow agents (workflows/<runId>/) included.
//   Both are main-model input-equivalent tokens: each model's usage priced at its own rates (prices.json),
//   summed, and divided by the main model's input price. A model without a price counts with fixed weights
//   instead, and the number gets a "~" prefix.
//   💸 $/turn — (USD mode only) cost to re-read the whole window once at the main model's cache-read price.
//   ⟳ compact — hint escalating with window fill (soon ≥50%, now ≥75%).
//
// Cheap on the hot render path via a sidecar cache (<projectDir>/.<sessionId>.cost-cache.json): per-file token
// tallies and byte positions persist, so each tick parses only the bytes appended since the last one. The first
// tick on a large session pays one chunked pass.
//
// A segment is a pure (input)=>string ('' => dropped); compose via cc/statusline.mjs. Not standalone-portable
// like context-meter (depends on ../lib/usage.mjs + prices.json — deliberately, so pricing has one source).
import { readFileSync, writeFileSync, readdirSync, existsSync, openSync, readSync, closeSync, statSync, realpathSync } from 'node:fs';
import { join, dirname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeCost, priceFor } from '../lib/usage.mjs';

const PV = 5;                // sidecar format version — bump when the cache shape or the tally's rules change
const USD = process.env.COST_METER_USD === '1';   // default tokens; dollars are notional on a subscription plan
function kfmt(n) { return n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : `${n}`; }

// ── main-window marginal cost (payload-only) ─────────────────────────────────
function marginalPerTurn(input) {
  const cw = input.context_window;
  const model = input.model && input.model.id;
  if (!cw || !cw.context_window_size || !model) return null;
  const window = cw.total_input_tokens || 0;
  if (!window) return null;
  const p = priceFor(model);
  if (!p) return null;
  return { perTurn: (window / 1e6) * p.cache_read, fill: window / cw.context_window_size };
}

// ── file helpers ─────────────────────────────────────────────────────────────
function readBuf(path, start, end) {
  const len = end - start;
  if (len <= 0) return Buffer.alloc(0);
  const fd = openSync(path, 'r');
  try { const buf = Buffer.allocUnsafe(len); const n = readSync(fd, buf, 0, len, start); return buf.subarray(0, n); }
  finally { closeSync(fd); }
}

function emptyUsage() {
  return { input: 0, output: 0, cache_read: 0, cache_creation: 0, cache_creation_1h: 0, cache_creation_5m: 0 };
}
// accumulate one usage record into a per-model bucket (assistant turn or subagent turn).
function addUsage(byModel, model, u) {
  const cc = u.cache_creation || {};
  const k = model || '';
  const a = byModel[k] || emptyUsage();
  a.input += u.input_tokens || 0; a.output += u.output_tokens || 0;
  a.cache_read += u.cache_read_input_tokens || 0; a.cache_creation += u.cache_creation_input_tokens || 0;
  a.cache_creation_1h += cc.ephemeral_1h_input_tokens || 0; a.cache_creation_5m += cc.ephemeral_5m_input_tokens || 0;
  byModel[k] = a;
}
function mergeUsage(into, byModel) {
  for (const [k, u] of Object.entries(byModel)) {
    const a = into[k] || emptyUsage();
    for (const field of Object.keys(a)) a[field] += u[field] || 0;
    into[k] = a;
  }
}
// price a per-model map → {eff, cost, approx}; eff is in main-model input-equivalent tokens.
function weigh(byModel, mainModel) {
  const main = priceFor(mainModel);
  let eff = 0;
  let cost = 0;
  let approx = false;
  for (const [k, u] of Object.entries(byModel)) {
    const c = computeCost(u, k || null).cost_usd;
    if (c != null) cost += c;
    if (c != null && main) {
      eff += (c / main.input) * 1e6;
    } else {
      eff += fixedEffTokens(u);
      approx = true;
    }
  }
  return { eff, cost, approx };
}

// Incremental usage tally over an append-only JSONL. Reads only bytes after `st.pos`, in CHUNK-sized buffers (a
// transcript can exceed V8's maximum string length), and only whole lines, so a record still being written is
// read on the next tick. Assistant records of one API response share message.id and repeat its usage; `st.ids`
// keeps recent ids to count each response once. With `boundaries`, a compact_boundary record starts a new
// segment: the tally resets and `st.since` takes the boundary's timestamp.
const CHUNK = 8 * 1024 * 1024;
const RECENT_IDS = 256;
function newTally() { return { pos: 0, ids: [], byModel: {}, firstTs: null, since: null }; }
function tally(path, st, size, boundaries) {
  let changed = false;
  while (st.pos < size) {
    const buf = readBuf(path, st.pos, Math.min(size, st.pos + CHUNK));
    const end = buf.lastIndexOf(0x0a);
    if (end < 0) {
      if (buf.length < CHUNK) break;            // a partial last line: wait for the rest
      st.pos += buf.length; changed = true;     // one line longer than CHUNK: skip it
      continue;
    }
    for (const line of buf.toString('utf8', 0, end).split('\n')) {
      if (!line) continue;
      if (!st.firstTs && line.indexOf('"timestamp"') >= 0) { try { st.firstTs = JSON.parse(line).timestamp || null; } catch { /* fragment */ } }
      const maybeBoundary = boundaries && line.indexOf('compact_boundary') >= 0;
      if (!maybeBoundary && line.indexOf('"assistant"') < 0) continue;
      let r; try { r = JSON.parse(line); } catch { continue; }
      if (maybeBoundary && r.type === 'system' && r.subtype === 'compact_boundary') {
        st.byModel = {};
        st.ids = [];
        st.since = r.timestamp || null;
        continue;
      }
      if (r.type !== 'assistant') continue;
      const u = r.message && r.message.usage, id = r.message && r.message.id;
      if (!u || !id || st.ids.includes(id)) continue;
      st.ids.push(id); if (st.ids.length > RECENT_IDS) st.ids.shift();
      addUsage(st.byModel, r.message.model || null, u);
    }
    st.pos += end + 1; changed = true;
  }
  return changed;
}
// The fallback for a model without a price: cache reads 0.1x input, 5-minute cache writes 1.25x, 1-hour
// writes 2x, output 5x.
function fixedEffTokens(u) {
  const w1 = u.cache_creation_1h;
  const w5 = Math.max(0, u.cache_creation - w1);
  return u.input + 0.1 * u.cache_read + 1.25 * w5 + 2 * w1 + 5 * u.output;
}

// current-segment SUBAGENT usage: the merged per-model tally of the files whose first turn is at/after the
// segment start. Mutates `cache` (per-file tallies) and returns { sub, dirty }.
function subagentSegmentUsage(transcriptPath, since, cache) {
  const subDir = join(dirname(transcriptPath), basename(transcriptPath, '.jsonl'), 'subagents');
  if (!existsSync(subDir)) return { sub: null, dirty: false };
  let files;
  try {
    files = readdirSync(subDir, { recursive: true }).filter((f) => f.endsWith('.jsonl'));
  } catch {
    return { sub: null, dirty: false };
  }
  let dirty = false;
  const sub = {};
  const live = new Set(files.map((f) => `sub:${f}`));
  for (const f of files) {
    const p = join(subDir, f);
    let st; try { st = statSync(p); } catch { continue; }
    const ck = `sub:${f}`;
    let ent = cache[ck];
    if (!ent || ent.v !== PV || st.size < ent.t.pos) { ent = { v: PV, t: newTally() }; dirty = true; }   // new, stale or truncated
    if (tally(p, ent.t, st.size, false)) dirty = true;
    cache[ck] = ent;
    if (!since || (ent.t.firstTs && ent.t.firstTs >= since)) mergeUsage(sub, ent.t.byModel);
  }
  for (const k of Object.keys(cache)) if (k.startsWith('sub:') && !live.has(k)) { delete cache[k]; dirty = true; }   // prune vanished files
  return { sub: Object.keys(sub).length ? sub : null, dirty };
}

// orchestrate: locate the current segment once (incremental boundary scan), then tally main + subagents,
// sharing (and persisting) one sidecar cache.
function segmentUsage(transcriptPath) {
  const cachePath = join(dirname(transcriptPath), `.${basename(transcriptPath, '.jsonl')}.cost-cache.json`);
  let cache = {}; try { cache = JSON.parse(readFileSync(cachePath, 'utf8')); } catch { /* cold cache */ }
  let dirty = false;

  let size = 0;
  try { size = statSync(transcriptPath).size; } catch { return { main: null, sub: null }; }
  let mt = cache._mainTally;
  if (!mt || mt.v !== PV || size < mt.t.pos) { mt = { v: PV, t: newTally() }; dirty = true; }   // new, stale or truncated
  if (tally(transcriptPath, mt.t, size, true)) dirty = true;
  cache._mainTally = mt; delete cache._main;
  const since = mt.t.since;
  const main = Object.keys(mt.t.byModel).length ? mt.t.byModel : null;
  const { sub, dirty: subDirty } = subagentSegmentUsage(transcriptPath, since, cache);
  if (dirty || subDirty) { try { writeFileSync(cachePath, JSON.stringify(cache)); } catch { /* read-only fs ⇒ recompute next tick */ } }
  return { main, sub };
}

function show(w) {
  const n = USD ? `$${w.cost.toFixed(2)}` : kfmt(w.eff);
  return w.approx ? `~${n}` : n;
}

export function costMeter(input = {}) {
  const m = marginalPerTurn(input);                               // {perTurn, fill} — fill drives the hint
  const mainModel = input.model && input.model.id;
  const tp = input.transcript_path;
  const seg = tp ? safe(() => segmentUsage(tp)) : null;
  const main = seg && seg.main && weigh(seg.main, mainModel);
  const sub = seg && seg.sub && weigh(seg.sub, mainModel);

  const parts = [];
  if (USD && m) parts.push(`\u{1F4B8} $${m.perTurn.toFixed(2)}/turn`);   // 💸 (USD mode only)
  const sp = [];
  if (main) sp.push(`\u{1F9E0} ${show(main)}`);   // 🧠 main this segment
  if (sub)  sp.push(`\u{1F916} ${show(sub)}`);    // 🤖 subagents this segment
  if (sp.length) parts.push(sp.join(' + ') + ' /seg');
  if (!parts.length) return '';
  return parts.join(' · ');
  // "⟳ compact now" lives on the context-meter (it's a verdict on the FILL number, not the burn) — see
  // context-meter.mjs. (Warm/cold is the cache-meter's 🔥/❄️; per-turn ramp lives in cc/session-tokens.mjs.)
}
function safe(fn) { try { return fn(); } catch { return null; } }

// standalone: node cc/cost-meter.mjs  (reads the statusLine payload JSON on stdin)
const isMain = (() => { try { return !!process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } })();
if (isMain) {
  let input = {}; try { input = JSON.parse(readFileSync(0, 'utf8') || '{}'); } catch { /* no/!JSON stdin */ }
  process.stdout.write(costMeter(input));
}
