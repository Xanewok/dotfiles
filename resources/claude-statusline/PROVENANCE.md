# claude-statusline

The Claude Code statusLine and its two node-backed meters. It is **self-contained**: it renders on any
machine with `node`. `install.sh` copies this dir to `~/.config/xanewok-dotfiles/resources/claude-statusline/`
and jq-merges the `statusLine` command into `~/.claude/settings.json` (see `profiles/config.sh`).

## The line
```
759k/1M (76%)  │  🔥 warm 3m  │  🧠 692k /seg  ⟳ compact now  │  ⏱ 27s
   context fill    cache warmth    segment burn (main+sub eff)      responsiveness
```
- **context** (`render_ctx`, pure bash) — window fill; colour green→red as it grows.
- **cache warmth** (`render_cache`, pure bash) — 🔥 warm / ❄️ cold / ⏳ working; from the payload's
  `prompt_cache` when Claude Code sends it, else with the TTL read from transcript traffic.
- **burn** (`cc/cost-meter.mjs`) — 🧠 main + 🤖 subagent effective tokens since the last compaction:
  every model's usage priced from `lib/prices.json` (through `lib/usage.mjs`), in main-model
  input-equivalent tokens. A model missing from the table counts with fixed weights and shows `~`.
- **latency** (`cc/latency-meter.mjs`) — ⏱ mean first-response latency over the last 5 turns (upper
  bound on TTFT; see the file header). Standalone, no pricer.

## Source of truth
Every file here is canonical; edit it in place. Its old source, `bloosh-workspace/.agents`, no longer
exists. `lib/prices.json` is the file that goes stale: when Anthropic reprices or ships a model, update
it from https://platform.claude.com/docs/en/about-claude/pricing.

Not priced, on purpose: Haiku 5.5's higher rate for prompts above 100k tokens (it would need a price per
request, and it adds well under 1% while Haiku is not the main model), web-search fees and fast mode.

Tests: `node --test resources/claude-statusline/test/*.test.mjs`.
