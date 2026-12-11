# usage-meter

A Claude Code mod that keeps a live band above the prompt:

![The usage-meter band above the Claude Code prompt](docs/band.png)

- **Model**: the session's model, as `/model` shows it.
- **Effort**: the reasoning effort (`/effort`) the last request ran at; it appears after the first reply and follows changes on the next one.
- **Context**: window fill; the bar goes yellow at 60% and red at 80%. When the fill crosses 25, 50, 75 or 100% the meter toasts once and shows a `⚠ context 52% · compact now? [ Compact ] [ Later ]` row: Compact runs the same compaction `/compact` does (between turns; while a turn runs it says so and offers again), Later hides the row until the next threshold. The thresholds re-arm once the fill drops, so a compaction or `/clear` starts them over. Click a button, or focus the band (`ctrl+x tab`) and press its hotkey, `c` or `l`.
- **Cache**: time left before the prompt cache expires, as Claude Code reports it — `● hot`, `◐ warm` (past half its lifetime), `❄ cold · 182k to recache` (the tokens the next message writes to the cache again); `● live` while a turn runs. The terminal counts it down by the second; the other surfaces by the minute (`59m`) until the last one, so they redraw once a minute.
- **Cost**: the session total `/cost` reports. On a subscription it is labelled `(API est)`: what it would cost at API prices.
- **Last turn**: input tokens, share served from cache, tokens written to cache, output tokens.
- **Usage limits**: a bar per rate-limit window the account reports — the 5-hour `session`, the `week`, a gateway's `spend` limit — with when it resets. Once a tenth of the `session` or `week` window has gone, the meter projects the spend so far: `resets in 2h 10m at ~61%` is where the limit will stand at the reset, `resets in 3d 4h, out in ~16h` is how soon it runs out. The color follows that forecast: green while the limit lasts, yellow when it would end at 90% or more, red when it runs out before the reset and 80% is already used. Without a forecast it is yellow at 60% and red at 80%. A window that reset since the last reply shows `—` until the next one brings a new figure. The `session` and `week` bars also show the pace, how much of the window has gone by. Under an even spend, a dimmer run after the used part is what that spend would have used by now: room to spare. Ahead of it, the used part is green up to the pace and yellow or red past it. The desktop app, VS Code and the mobile app mark the pace with a line across the bar.
- **MCP**: connected servers. `●` with a call count for those used this session, `○` for idle ones: named while there are six or fewer, counted (`○ 21 idle`) past that. A connector named by an id shows its first group (`08a16da6…`). `/mcp`, or the desktop app's Connectors panel, has the full list.

In the terminal and the desktop app it is a band above the prompt; collapse/expand it with `ctrl+x ctrl+a`. VS Code and the mobile app (watching a session on your computer through Remote Control) have no such band, so there the meter opens as a pane on its own. `/meter` opens that pane on any surface. `/meter alert 25` pretends the context is at 25%, to see the alert without filling the window; the next response's measurement sets it back.

The terminal sets the meter on a grid. The first line has the model, the effort and the MCP servers. Under it, each gauge and each figure is a row with the same name column, so the bars are of one length and start under each other: the gauges are a name, a 20-cell bar, the percentage, then the tokens or the reset time; the cache, the cost and the last turn are a name and a value. The rows fall into two columns of equal height, the gauges first, with an empty row between them so the bars stand apart; under 128 columns the last turn leaves out the tokens written, and a terminal too narrow for both wraps the second under the first, its rows close together, and one too short for the empty rows drops them.

The desktop app sets the band in proportional type, where characters cannot line up. There, and in the pane VS Code and the mobile app show, the meter is two blocks at its two edges instead. On the left, each gauge is a row of fixed columns: name, a slim rounded bar, the percentage, then the tokens or the reset time. On the right, the cache, the cost and the MCP servers are a name and a value to a row. Above them sit the model on the left and the last turn on the right. A window too narrow for both blocks wraps the right one under the left.

## Install

At the prompt of a terminal session:

```
/plugin install usage-meter --marketplace PKT-S/Claude-usage-meter
```

Or from a shell:

```
claude plugin install usage-meter --marketplace PKT-S/Claude-usage-meter
```

Answer `y` to add the marketplace and pick the user scope: it then shows in every session, the ones the desktop app starts for its Code tab included.

### Desktop app

`/plugin` does not run in the desktop app. Either install from a terminal as above, at the user scope, or in the app:

1. Click **+** next to the prompt box, then **Plugins**.
2. **Add marketplace** with `PKT-S/Claude-usage-meter`.
3. **Add plugin**.

The meter shows in sessions started after the install.

## Settings

Set with `/plugin configure usage-meter@usage-meter`, in a terminal session.

| `contextAlerts` | |
| --- | --- |
| `true` (default) | toast at 25/50/75/100% context fill and offer to compact from the meter |
| `false` | the context bar alone |

## Develop

```
claude plugin validate .
claude plugin test .
```

The hooks module is `hooks/register.tsx`; the state contract is `types/index.d.ts`.
