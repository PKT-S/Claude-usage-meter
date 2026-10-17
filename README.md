# usage-meter

A Claude Code mod that keeps a live band above the prompt:

```
◆ Opus 5.5 │ ctx ██░░░░░░░░ 42k/200k (21%) │ cache ● hot 4:00 │ ~$1.23 │ last: 10k in (90% cached, 0 written) · 500 out
session ███░░░░░░░ 35% · resets in 2h 10m │ week █████████░ 85% · resets in 3d 4h
mcp  ● Gmail ×2  ○ Claude Docs  ○ claude-in-chrome
```

- **Model**: the session's model, as `/model` shows it.
- **Effort**: the reasoning effort (`/effort`) the last request ran at; it appears after the first reply and follows changes on the next one.
- **Context**: window fill; the bar goes yellow at 60% and red at 80%.
- **Cache**: time left before the prompt cache expires since the last response — `● hot`, `◐ warm` (past half the TTL), `❄ cold`; `● live` while a turn runs.
- **Cost**: the session total `/cost` reports. On a subscription it is labelled `(API est)`: what it would cost at API prices.
- **Last turn**: input tokens, share served from cache, tokens written to cache, output tokens.
- **Usage limits** (subscriptions only): a bar per rate-limit window — the 5-hour `session`, the `week`, a gateway's `spend` limit — with when it resets; yellow at 60%, red at 80%.
- **MCP**: connected servers. `●` with a call count for those used this session, `○` for idle ones.

Shown in the terminal and the desktop app (not VS Code or mobile). Collapse/expand the band with `ctrl+x ctrl+a`.

## Install

At a Claude Code prompt:

```
/plugin install usage-meter --marketplace BastianEG34/usage-meter
```

Answer `y` to add the marketplace and pick the user scope: it then shows in every session.

## Settings

The prompt cache's lifetime can't be read from Claude Code, so it is a setting (`/plugin configure usage-meter@usage-meter`):

| `cacheTtl` | |
| --- | --- |
| `auto` (default) | 1h on a subscription, 5m otherwise |
| `5m` / `1h` | force one |

## Develop

```
claude plugin validate .
claude plugin test .
```

The hooks module is `hooks/register.tsx`; the state contract is `types/index.d.ts`.
