import { atom, read, update } from 'claude-code'
import type {
  Elements,
  ElementTable,
  EngineInterface,
  Register,
  RenderChildren,
  RenderElement,
  SessionPromptCache,
} from 'claude-code'

import type { CacheReading, ContextAlert, McpUsage, Meter } from '../types'

const EMPTY: Meter = {
  model: null,
  effort: null,
  contextTokens: null,
  contextWindow: null,
  contextPercent: null,
  costUsd: null,
  isSubscription: false,
  lastResponseAt: null,
  limits: [],
  lastTurn: null,
  lastTurnCostUsd: null,
}

const meter = atom({ plugin: 'usage-meter', key: 'meter' } as const, EMPTY)
const now = atom({ plugin: 'usage-meter', key: 'now' } as const, 0)
/** The engine's own reading of the prompt cache; null before one, and on a build that reports none. */
const cache = atom({ plugin: 'usage-meter', key: 'cache' } as const, null)
const NO_MCP: McpUsage = { servers: [], calls: {} }
const mcp = atom({ plugin: 'usage-meter', key: 'mcp' } as const, NO_MCP)
/** A main-loop turn is running: the pane has no `isWorking` prop of its own. */
const working = atom({ plugin: 'usage-meter', key: 'working' } as const, false)
/** The person opened the pane with /meter, so it stays when the app that wanted it leaves. */
const paneAsked = atom({ plugin: 'usage-meter', key: 'paneAsked' } as const, false)
const NO_ALERT: ContextAlert = { pending: null, reached: 0 }
/** The context-fill prompt: shown when the fill crosses a threshold, until answered or the fill drops. */
const alert = atom({ plugin: 'usage-meter', key: 'alert' } as const, NO_ALERT)

/** Context-window fills that raise a toast and the "compact?" row, in percent. */
const ALERT_THRESHOLDS: readonly number[] = [25, 50, 75, 100]

/** The highest threshold at or under `percent`; 0 under the first. */
function highestCrossed(percent: number | null): number {
  let top = 0
  for (const t of ALERT_THRESHOLDS) if (percent !== null && percent >= t) top = t
  return top
}

const PANE = 'usage-meter'
const PANE_ARGS = { id: PANE, title: 'Usage meter', rows: 4 }
/** Surfaces that draw panes but no band above the prompt. */
const PANE_SURFACES: ReadonlySet<string> = new Set(['vscode', 'mobile'])

/**
 * How a surface draws the meter: `cells` on the terminal's monospaced grid,
 * `graphical` on the surfaces that draw vectors (the desktop app's band, the
 * VS Code and phone pane), where block characters can come out uneven.
 */
type Layout = 'cells' | 'graphical'

const GRAPHICAL_SURFACES: ReadonlySet<string> = new Set(['desktop', 'vscode', 'mobile'])

function layoutFor(surface: string | null | undefined): Layout {
  return typeof surface === 'string' && GRAPHICAL_SURFACES.has(surface) ? 'graphical' : 'cells'
}

const MINUTE = 60_000
/** Past the cache's end the countdown runs this much longer, so `cold` is drawn before the ticks slow. */
const EXPIRY_GRACE = 2000

function formatTokens(n: number): string {
  // 999,500 and up round to 1000k, so they read as millions.
  if (n >= 999_500) return `${(n / 1_000_000).toFixed(2)}M`
  if (n >= 10_000) return `${Math.round(n / 1000)}k`
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`
  return String(n)
}

/** `mcp__claude_ai_Gmail__create_draft` -> `claude_ai_Gmail` */
function mcpServerOf(tool: string): string | null {
  const match = /^mcp__(.+?)__/.exec(tool)
  return match?.[1] ?? null
}

/** The desktop app's connectors carry an id for a name: `08a16da6-abc5-48f2-89f8-72d998688ba4`. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** `claude_ai_Claude_Docs` -> `Claude Docs`, `claude-in-chrome` stays, an id is cut to its first group: `08a16da6…`. */
function serverLabel(server: string): string {
  if (UUID.test(server)) return `${server.slice(0, 8)}…`
  return server.replace(/^claude_ai_/, '').replace(/_/g, ' ')
}

/** Idle servers the meter names; past this many it counts them instead. */
const IDLE_NAMED = 6

// When the cache countdown ends (ms since the epoch; 0 while none runs): a
// mirror of the meter, so an idle tick reads no state. Module state is lost
// on a reload, and `session.start` runs again then and re-arms it.
let countingUntil = 0

async function armCountdown($: EngineInterface): Promise<void> {
  const [m, reading] = await Promise.all([read($, meter), read($, cache)])
  const { expiresAt, recacheTokens } = cacheOf(reading, m)
  countingUntil = expiresAt === null ? 0 : expiresAt + EXPIRY_GRACE
  // Warn of this expiry, unless it was warned of already: a reading that leaves
  // the expiry where it was arms nothing new. Only of the engine's own reading:
  // the estimate is a guess, and a warning on a guess can be wrong.
  const tokens = recacheTokens ?? m.contextTokens ?? 0
  coolWarning =
    cacheAlertsOn &&
    reading !== null &&
    expiresAt !== null &&
    expiresAt !== warnedOf &&
    tokens >= COOL_WARNING_MIN_TOKENS
      ? { expiresAt, tokens }
      : null
}

/** How long before the cache goes cold the warning shows. */
const COOL_WARNING_LEAD = MINUTE
/** A cache smaller than this is cheap to write again: no warning. */
const COOL_WARNING_MIN_TOKENS = 20_000

// The expiry to warn of, and the one last warned of, so that each is told
// once. Mirrors like `countingUntil`; `session.start` arms them again.
let coolWarning: { expiresAt: number; tokens: number } | null = null
let warnedOf: number | null = null
// The `cacheAlerts` setting, set by `register`.
let cacheAlertsOn = true

/** The cache goes cold within the lead time, and no turn will read it first: say so, once. */
async function checkCoolWarning($: EngineInterface, t: number): Promise<void> {
  const w = coolWarning
  if (w === null || t < w.expiresAt - COOL_WARNING_LEAD) return
  coolWarning = null
  warnedOf = w.expiresAt
  // Past the expiry already (the session slept), or a turn runs and reads it.
  if (t >= w.expiresAt || (await read($, working))) return
  const seconds = Math.max(1, Math.round((w.expiresAt - t) / 1000))
  $.ui.toast(
    `Prompt cache goes cold in ${seconds >= 55 ? '1 min' : `${seconds}s`}: the next message would write ${formatTokens(w.tokens)} tokens again`,
    { timeoutMs: 15_000 },
  )
}

// The session's cost when the running main-loop turn began; null before one,
// and after a reload in the middle of a turn.
let turnStartCost: number | null = null

const TTL_MS: Record<CacheReading['ttl'], number> = { '5m': 5 * MINUTE, '1h': 60 * MINUTE }

function cacheReadingFrom(promptCache: SessionPromptCache): CacheReading {
  return {
    expiresAt: promptCache.expiresAt ?? null,
    ttl: promptCache.ttl,
    recacheTokens: promptCache.recacheTokens ?? null,
  }
}

/**
 * The cache to draw: the engine's reading, else an estimate from the last
 * response, for a Claude Code that does not report the cache: 1h on a
 * subscription, 5m otherwise.
 */
function cacheOf(reading: CacheReading | null, m: Meter): CacheReading {
  if (reading !== null) return reading
  const ttl = m.isSubscription ? '1h' : '5m'
  return { expiresAt: m.lastResponseAt === null ? null : m.lastResponseAt + TTL_MS[ttl], ttl, recacheTokens: null }
}

// Whether a surface that draws the countdown's seconds is attached: the cells
// layout does, the graphical one draws minutes until the last. A mirror, as
// `countingUntil`: an attach, a detach and `session.start` set it again.
let showsSeconds = true

async function refreshTickRate($: EngineInterface, also?: string | null): Promise<void> {
  try {
    const surfaces: (string | null | undefined)[] = [also, ...(await $.session.surfaces())]
    showsSeconds = surfaces.some(s => typeof s === 'string' && layoutFor(s) === 'cells')
  } catch {
    showsSeconds = true
  }
}

/** A refused open (a narrow terminal, no surface that places panes) is not an error. */
function openPane($: EngineInterface): void {
  void $.ui.open(PANE_ARGS).catch(() => undefined)
}

/** What the "compact?" row's buttons do; null while no prompt shows. */
type AlertActions = { percent: number | null; compact: () => void; later: () => void } | null

/** The "compact?" row's Compact: the same call `/compact` makes. It rejects while a turn runs. */
async function compactNow($: EngineInterface): Promise<void> {
  await update($, alert, a => ({ ...a, pending: null }))
  try {
    const done = await $.session.compact()
    if (done.skip !== undefined) $.ui.toast(`Compaction skipped: ${done.skip}`)
  } catch (err) {
    $.ui.toast(`Could not compact: ${err instanceof Error ? err.message : String(err)}`)
    // Offer again: the person can press it once the turn is over.
    await update($, alert, a => ({ ...a, pending: a.reached > 0 ? a.reached : null }))
  }
}

function dismissAlert($: EngineInterface): void {
  void update($, alert, a => ({ ...a, pending: null }))
}

/** The "compact?" row's buttons, for a drawing: null while nothing is pending. */
function alertActionsFor($: EngineInterface, m: Meter, a: ContextAlert): AlertActions {
  if (a.pending === null) return null
  return { percent: m.contextPercent, compact: () => void compactNow($), later: () => dismissAlert($) }
}

/** The fill is at or past a threshold: say so once per crossing, and raise the row. */
async function checkContextAlert($: EngineInterface, percent: number | null): Promise<void> {
  const top = highestCrossed(percent)
  const before = await read($, alert)
  if (top > before.reached) {
    await update($, alert, () => ({ pending: top, reached: top }))
    $.ui.toast(`Context window at ${percent}%: press Compact in the meter, or run /compact`)
  } else if (top < before.reached) {
    // The fill dropped (a compaction, a clear): arm the thresholds above it again.
    await update($, alert, () => ({ pending: null, reached: top }))
  }
}

async function refreshServers($: EngineInterface): Promise<void> {
  const tools = await $.tool.list()
  const servers = [...new Set(tools.filter(t => t.mcp).map(t => mcpServerOf(t.name)))]
    .filter((s): s is string => s !== null)
    .sort()
  await update($, mcp, u => ({
    ...u,
    servers: [...new Set([...servers, ...Object.keys(u.calls)])].sort(),
  }))
}

function formatCountdown(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000))
  const minutes = Math.floor(total / 60)
  const seconds = String(total % 60).padStart(2, '0')
  return `${minutes}:${seconds}`
}

/** Whole minutes (`59m`) until the last one, then as `formatCountdown`: redrawn once a minute, not a second. */
function formatCountdownCoarse(ms: number): string {
  return ms >= MINUTE ? `${Math.floor(ms / MINUTE)}m` : formatCountdown(ms)
}

/** How long the windows with a known length last. */
const WINDOW_MS: Record<string, number> = {
  five_hour: 5 * 60 * MINUTE,
  seven_day: 7 * 24 * 60 * MINUTE,
}

/**
 * The share of a rate-limit window already gone, 0 to 100: where the bar would
 * stand if the limit were spent evenly. Null where the window's length or its
 * end is unknown, or the two do not agree.
 */
function pacePercent(kind: string, resetsAt: string | undefined, t: number): number | null {
  const length = WINDOW_MS[kind]
  if (length === undefined || resetsAt === undefined) return null
  const left = Date.parse(resetsAt) - t
  if (Number.isNaN(left) || left < 0 || left > length) return null
  return ((length - left) / length) * 100
}

/**
 * The share of a window that must be gone before its spend is projected: 30
 * minutes of the session, some 17 hours of the week. Earlier, one long turn
 * would read as a pace.
 */
const FORECAST_FROM = 10

/** Where the spend so far leads, kept up at the same rate. */
type Forecast = {
  /** The percentage used when the window resets; past 100, the limit comes first. */
  atReset: number
  /** Milliseconds until the limit is reached; null when the window resets before. */
  runsOutIn: number | null
}

/** Null where there is no pace to project from, or too little of the window has gone. */
function forecastOf(kind: string, percent: number, pace: number | null): Forecast | null {
  const length = WINDOW_MS[kind]
  if (length === undefined || pace === null || pace < FORECAST_FROM) return null
  const atReset = (percent / pace) * 100
  const elapsed = (length * pace) / 100
  return { atReset, runsOutIn: atReset <= 100 ? null : Math.max(0, ((100 - percent) / percent) * elapsed) }
}

/**
 * A limit's color says whether it will last, not how full it is: 85% with the
 * reset near is fine, 40% a tenth of the way in is not. Without a forecast the
 * level is all there is to go by.
 *
 * Under a window's floor the limit stays green whatever the pace: a third of
 * the 5 hours spent is no cause for alarm yet.
 */
const WARNING_FLOOR: Record<string, number> = { five_hour: 50 }

function limitColor(kind: string, percent: number, forecast: Forecast | null): string {
  const floor = WARNING_FLOOR[kind]
  if (floor !== undefined && percent < floor) return 'success'
  if (forecast === null) return floor !== undefined && percent < 80 ? 'warning' : levelColor(percent)
  if (percent >= 100 || (percent >= 80 && forecast.atReset > 100)) return 'error'
  return forecast.atReset >= 90 ? 'warning' : 'success'
}

/** What stands after a limit's figure: when it resets, and where the spend leads until then. */
function limitDetail(percent: number, resetIn: string | null, forecast: Forecast | null): string | null {
  if (resetIn === null) return null
  const resets = `resets in ${resetIn}`
  if (percent >= 100) return `${resets}, limit reached`
  if (forecast === null) return resets
  return forecast.runsOutIn === null
    ? `${resets} at ~${Math.round(forecast.atReset)}%`
    : `${resets}, out in ~${formatRough(forecast.runsOutIn)}`
}

/** A bar's length in cells, a cell to each 5%: in characters, or in Boxes where a graphical surface has no `Svg`. */
const BAR_CELLS = 20
/** Room for `100%`, set flush right so the figures line up under each other. */
const FIGURE_CELLS = 5

/**
 * The graphical bar, in CSS pixels: a slim track with round ends, `inset` from
 * the drawing's top and bottom so that it sits level with the text beside it.
 */
const SLIM_BAR = { width: 180, height: 8, inset: 3 }
/**
 * Cells the MCP servers get in the graphical layout's right block, wrapping
 * inside them: a long list then grows down, and never pushes the block so wide
 * that it no longer fits beside the gauges.
 */
const MCP_CELLS = 24

/**
 * An `Svg` is drawn apart from the page, so a theme key means nothing in it:
 * the dark theme's own values, which read on a light ground too.
 */
const BAR_HEX: Record<string, string> = {
  success: '#4eba65',
  warning: '#ffc107',
  error: '#ff6b80',
}

/**
 * A level from 0 to 100 as a slim rounded bar; a level past 0 always shows a
 * dot.
 */
function slimBarSvg(percent: number, color: string): string {
  const { width, height, inset } = SLIM_BAR
  const total = height + 2 * inset
  const level = Math.max(0, Math.min(100, percent))
  const filled = level === 0 ? 0 : Math.max(height, Math.round((width * level) / 100))
  const r = height / 2
  const track = `<rect width="${width}" height="${height}" y="${inset}" rx="${r}" fill="#808080" fill-opacity="0.3"/>`
  const fill =
    filled === 0
      ? ''
      : `<rect width="${filled}" height="${height}" y="${inset}" rx="${r}" fill="${BAR_HEX[color] ?? '#999999'}"/>`
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${total}" viewBox="0 0 ${width} ${total}">${track}${fill}</svg>`
}

/** `35%`, or a dash for a level not known. */
function figureOf(percent: number | null): string {
  return percent === null ? '—' : `${Math.round(percent)}%`
}

function filledCells(percent: number, cells = BAR_CELLS): number {
  return Math.max(0, Math.min(cells, Math.round((percent / 100) * cells)))
}

/**
 * The cells bar: `█` for what is used, `░` for the rest. The pace is not drawn
 * in it: a bar shows the real use alone, and the forecast beside it says where
 * that use leads.
 *
 * The `█` run comes as a length: it is drawn as underlined inverse spaces, the
 * same block with a hairline of the ground at its foot, which keeps the bars of
 * two rows apart. The `░` takes no such line: terminals that draw it as a
 * pattern draw the underline in the pattern too.
 */
function barRuns(percent: number): { solid: number; track: string } {
  const filled = filledCells(percent)
  return { solid: filled, track: '░'.repeat(BAR_CELLS - filled) }
}

/** Columns that hold the cells layout's two blocks side by side, every figure in full. */
const FULL_COLUMNS = 128
/** Columns that still hold them once the second block is set closer and the last turn cut short. */
const SIDE_BY_SIDE_COLUMNS = 104

const LIMIT_LABELS: Record<string, string> = {
  five_hour: 'session',
  seven_day: 'week',
  spend_limit: 'spend',
}

/** The windows only a subscription has; a gateway's `spend_limit` bills per token. */
const SUBSCRIPTION_WINDOWS: ReadonlySet<string> = new Set(['five_hour', 'seven_day'])

function isSubscriptionFrom(limits: readonly { kind: string }[]): boolean {
  return limits.some(l => SUBSCRIPTION_WINDOWS.has(l.kind))
}

/** Time until an ISO timestamp, as `formatDuration`; null for none. */
function formatResetIn(resetsAt: string | undefined, t: number): string | null {
  if (resetsAt === undefined) return null
  const ms = Date.parse(resetsAt) - t
  return Number.isNaN(ms) ? null : formatDuration(ms)
}

/** The window ended after its last reading, so the figure is of one that is gone. */
function hasReset(resetsAt: string | undefined, t: number): boolean {
  return resetsAt !== undefined && Date.parse(resetsAt) <= t
}

/** Coarse: `2h 10m`, `3d 4h`, `45m`. */
function formatDuration(ms: number): string {
  const minutes = Math.max(0, Math.ceil(ms / MINUTE))
  const days = Math.floor(minutes / 1440)
  const hours = Math.floor((minutes % 1440) / 60)
  if (days > 0) return `${days}d ${hours}h`
  if (hours > 0) return `${hours}h ${minutes % 60}m`
  return `${minutes}m`
}

/** As `formatDuration`, without the minutes from ten hours up: a projection is no finer. */
function formatRough(ms: number): string {
  const hours = Math.round(ms / (60 * MINUTE))
  return hours >= 10 && hours < 24 ? `${hours}h` : formatDuration(ms)
}

function levelColor(percent: number): string {
  if (percent >= 80) return 'error'
  if (percent >= 60) return 'warning'
  return 'success'
}

/** One turn's cost: a plain figure until it is a dear one. */
function turnCostColor(usd: number): string {
  if (usd >= 2) return 'error'
  if (usd >= 0.5) return 'warning'
  return 'suggestion'
}

function costColor(usd: number): string {
  if (usd >= 5) return 'error'
  if (usd >= 1) return 'warning'
  return 'success'
}

const EFFORT_COLORS: Record<string, string> = {
  low: 'suggestion',
  medium: 'success',
  high: 'warning',
  xhigh: 'autoAccept',
  max: 'error',
}

function hitColor(percent: number): string {
  if (percent >= 70) return 'success'
  if (percent >= 30) return 'warning'
  return 'error'
}

type MeterElements = {
  Box: ElementTable['Box']
  Text: ElementTable['Text']
  Button: ElementTable['Button']
  /** The terminal has none. */
  Svg?: Elements['desktop']['Svg']
}

/** The meter's rows, the same in the band above the prompt and in the pane. */
function meterTree(
  ui: MeterElements,
  m: Meter,
  t: number,
  usage: McpUsage,
  isWorking: boolean,
  promptCache: CacheReading,
  alertActions: AlertActions = null,
  layout: Layout = 'cells',
  columns = Infinity,
): RenderElement {
  const { Box, Text, Button } = ui
  const isGraphical = layout === 'graphical'
  const isTight = !isGraphical && columns >= SIDE_BY_SIDE_COLUMNS && columns < FULL_COLUMNS
  const sep = <Text dimColor> │ </Text>
  const label = (text: string) => <Text dimColor>{text}</Text>

  // Model
  const modelPart = (
    <Box>
      <Text color="claude">◆ </Text>
      <Text color="claude" bold>{m.model ?? '…'}</Text>
      {m.effort === null ? null : (
        <Box>
          {label(' · effort ')}
          <Text color={EFFORT_COLORS[m.effort] ?? 'ide'} bold>{m.effort}</Text>
        </Box>
      )}
    </Box>
  )

  // The gauges: the context window, then the rate-limit windows (the 5-hour
  // session, the week, a gateway's spend limit). Each layout sets them in
  // columns of its own: the name, the bar, `percent` (null: no level known, an
  // empty bar), then `detail`.
  type Gauge = {
    key: string
    name: string
    color: string
    percent: number | null
    detail: RenderChildren
  }
  const gauges: Gauge[] = []
  if (m.contextWindow === null) {
    gauges.push({
      key: 'ctx',
      name: 'ctx',
      color: 'inactive',
      percent: null,
      detail: null,
    })
  } else if (m.contextPercent === null || m.contextTokens === null) {
    gauges.push({
      key: 'ctx',
      name: 'ctx',
      color: 'success',
      percent: 0,
      detail: <Text color="suggestion">0/{formatTokens(m.contextWindow)}</Text>,
    })
  } else {
    const color = levelColor(m.contextPercent)
    gauges.push({
      key: 'ctx',
      name: 'ctx',
      color,
      percent: m.contextPercent,
      detail: (
        <Box>
          <Text color="suggestion" tabular>{formatTokens(m.contextTokens)}</Text>
          <Text dimColor>/{formatTokens(m.contextWindow)}</Text>
        </Box>
      ),
    })
  }
  for (const l of m.limits) {
    const key = `limit-${l.kind}`
    const name = LIMIT_LABELS[l.kind] ?? l.kind
    // Only a response brings a new reading. The new window is not drawn as 0%:
    // another session can have spent from it.
    if (hasReset(l.resetsAt, t)) {
      const detail = label('has reset, updates on next reply')
      gauges.push({ key, name, color: 'inactive', percent: null, detail })
      continue
    }
    const forecast = forecastOf(l.kind, l.percentUsed, pacePercent(l.kind, l.resetsAt, t))
    const detail = limitDetail(l.percentUsed, formatResetIn(l.resetsAt, t), forecast)
    gauges.push({
      key,
      name,
      color: limitColor(l.kind, l.percentUsed, forecast),
      percent: l.percentUsed,
      detail: detail === null ? null : label(detail),
    })
  }

  // Cache temperature
  let cacheValue
  if (isWorking) {
    cacheValue = <Text color="planMode" bold>● live</Text>
  } else if (promptCache.expiresAt === null) {
    cacheValue = label(`○ empty (${promptCache.ttl})`)
  } else {
    const left = promptCache.expiresAt - t
    const [color, state] =
      left <= 0 ? ['error', '❄ cold'] : left > TTL_MS[promptCache.ttl] / 2 ? ['success', '● hot'] : ['warning', '◐ warm']
    cacheValue = (
      <Box>
        <Text color={color}>{state}</Text>
        {left > 0 ? (
          <Text color={color} bold tabular> {isGraphical ? formatCountdownCoarse(left) : formatCountdown(left)}</Text>
        ) : promptCache.recacheTokens === null ? null : (
          label(` · ${formatTokens(promptCache.recacheTokens)} to recache`)
        )}
      </Box>
    )
  }
  // Estimated API cost, and what the last turn added to it
  const notes = m.isSubscription ? ['API est'] : []
  const turnCost = m.lastTurnCostUsd
  const costValue =
    m.costUsd === null ? (
      label('—')
    ) : (
      <Box>
        <Text color={costColor(m.costUsd)} bold>~${m.costUsd.toFixed(2)}</Text>
        {turnCost === null && notes.length === 0 ? null : label(' (')}
        {turnCost === null ? null : (
          <Text color={turnCostColor(turnCost)}>{turnCost < 0.005 ? '+<$0.01' : `+$${turnCost.toFixed(2)}`}</Text>
        )}
        {turnCost === null ? null : label(' last')}
        {notes.length === 0 ? null : label(`${turnCost === null ? '' : ', '}${notes.join(', ')}`)}
        {turnCost === null && notes.length === 0 ? null : label(')')}
      </Box>
    )
  // Last turn's tokens
  let turnValue = null
  if (m.lastTurn !== null) {
    const { input, cacheRead, cacheWrite, output } = m.lastTurn
    const totalIn = input + cacheRead + cacheWrite
    const hit = totalIn === 0 ? 0 : Math.round((cacheRead / totalIn) * 100)
    turnValue = (
      <Box>
        <Text color="ide">{formatTokens(totalIn)} in</Text>
        {label(' (')}
        <Text color={hitColor(hit)}>{hit}% cached</Text>
        {isTight ? null : label(', ')}
        {isTight ? null : <Text color="autoAccept">{formatTokens(cacheWrite)} written</Text>}
        {label(') · ')}
        <Text color="planMode">{formatTokens(output)} out</Text>
      </Box>
    )
  }
  const turnPart =
    turnValue === null ? null : (
      <Box>
        {label('last: ')}
        {turnValue}
      </Box>
    )

  // MCP servers: the ones called this session first, with their call counts.
  const { servers, calls } = usage
  const used = servers.filter(s => (calls[s] ?? 0) > 0).sort((a, b) => calls[b]! - calls[a]!)
  const idle = servers.filter(s => (calls[s] ?? 0) === 0)
  // A session can connect dozens: name the idle ones only while they are few,
  // else count them. /mcp, or the desktop app's Connectors panel, lists them.
  const isIdleCounted = idle.length > IDLE_NAMED
  const mcpEntries = [
    ...used.map(s => (
      <Box key={`used-${s}`}>
        <Text color="success">● {serverLabel(s)}</Text>
        <Text color="suggestion" bold> ×{calls[s]}</Text>
      </Box>
    )),
    ...(isIdleCounted
      ? [<Text key="idle-count" dimColor>○ {idle.length} idle</Text>]
      : idle.map(s => (
          <Text key={`idle-${s}`} dimColor>○ {serverLabel(s)}</Text>
        ))),
  ]

  const mcpBody = servers.length === 0 ? label('none connected') : mcpEntries
  const mcpLine = (
    <Box flexWrap="wrap" columnGap={1}>
      {label('mcp')}
      {mcpBody}
    </Box>
  )

  // The "compact?" row, while a context threshold was crossed and not answered.
  const alertLine =
    alertActions === null ? null : (
      <Box flexWrap="wrap" columnGap={1}>
        <Text color={levelColor(alertActions.percent ?? 0)} bold>
          ⚠ context {alertActions.percent ?? '?'}%
        </Text>
        {label('· compact now?')}
        <Button key="compact" label="Compact" hotkey="c" variant="primary" onPress={alertActions.compact} />
        <Button key="later" label="Later" hotkey="l" role="dismiss" onPress={alertActions.later} />
      </Box>
    )

  if (isGraphical) {
    // Proportional type, and a band as wide as the chat: bordered cells of
    // unequal width cannot line up there, and one column leaves half of it
    // empty. So two blocks, pushed to the band's two edges: the gauges on the
    // left, each a row of fixed columns (name, bar, figure, detail), and on the
    // right the cache, the cost and the MCP servers, a name and a value to a
    // row. Above them the model on the left and the last turn on the right.
    //
    // The right block is kept narrow (short values, the servers in a fixed
    // width) so that it fits beside the gauges in the chat's column; a band
    // too narrow for both wraps it under them, where the one width of the name
    // column keeps the two blocks' values in line.
    const { Svg } = ui
    const row = (key: string, name: string, children: RenderChildren, align: 'center' | 'flex-start' = 'center') => (
      <Box key={key} alignItems={align} columnGap={1}>
        <Box width={nameCells} flexShrink={0}>
          {label(name)}
        </Box>
        {children}
      </Box>
    )
    const gaugeBar = (g: Gauge) => {
      const percent = g.percent ?? 0
      if (Svg !== undefined) {
        return (
          <Svg
            source={slimBarSvg(percent, g.color)}
            alt={g.percent === null ? `${g.name}, no reading` : `${g.name} ${Math.round(percent)}%`}
            width={SLIM_BAR.width}
            height={SLIM_BAR.height + 2 * SLIM_BAR.inset}
          />
        )
      }
      // No vector leaf: the level as filled Boxes.
      const filled = filledCells(percent)
      return (
        <Box key={`bar-${g.key}`} width={BAR_CELLS} height={1} flexShrink={0} backgroundColor="subtle">
          {filled === 0 ? null : (
            <Box key={`fill-${g.key}`} width={filled} height={1} backgroundColor={g.color} />
          )}
        </Box>
      )
    }
    const nameCells = Math.max(...gauges.map(g => g.name.length), 'cache'.length) + 1
    const spread = { flexWrap: 'wrap', justifyContent: 'space-between', columnGap: 4, rowGap: 'xs' } as const
    return (
      <Box flexDirection="column" rowGap="xs">
        <Box {...spread}>
          {modelPart}
          {turnPart}
        </Box>
        <Box {...spread}>
          <Box flexDirection="column" rowGap="xs">
            {gauges.map(g =>
              row(
                `row-${g.key}`,
                g.name,
                <Box alignItems="center" columnGap={1}>
                  {gaugeBar(g)}
                  <Box width={FIGURE_CELLS} flexShrink={0} justifyContent="flex-end">
                    <Text color={g.color} bold tabular>{figureOf(g.percent)}</Text>
                  </Box>
                  {g.detail}
                </Box>,
              ),
            )}
          </Box>
          <Box flexDirection="column" rowGap="xs">
            {row('row-cache', 'cache', cacheValue)}
            {row('row-cost', 'cost', costValue)}
            {row(
              'row-mcp',
              'mcp',
              <Box width={MCP_CELLS} flexWrap="wrap" columnGap={1}>
                {mcpBody}
              </Box>,
              'flex-start',
            )}
          </Box>
        </Box>
        {alertLine}
      </Box>
    )
  }

  // The terminal's grid: under a line for the model and the MCP servers, a row
  // to each gauge and to each figure (the cache, the cost, the last turn), all
  // with the one name column, so the bars are of one length and start under
  // each other, their figures flush right. The rows fall into two columns of
  // equal height, the gauges first; a terminal too narrow for both wraps the
  // second under the first, where the name column keeps the values in line.
  const names = [...gauges.map(g => g.name), 'cache', 'cost', 'last']
  const nameCells = Math.max(...names.map(n => n.length)) + 2
  const half = Math.ceil(names.length / 2)
  // With no width to spare, the second column's names take no more than they need.
  const cellsAt = (index: number) => (isTight && index >= half ? 'cache'.length + 2 : nameCells)
  const row = (key: string, name: string, children: RenderChildren, cells = nameCells) => (
    <Box key={key}>
      {label(name.padEnd(cells))}
      {children}
    </Box>
  )
  const rows = [
    ...gauges.map(g => {
      const runs = barRuns(g.percent ?? 0)
      return row(
        `row-${g.key}`,
        g.name,
        <Box>
          {runs.solid === 0 ? null : <Text color={g.color} inverse underline>{' '.repeat(runs.solid)}</Text>}
          <Text color={g.color}>{runs.track}</Text>
          <Text color={g.color} bold tabular>{figureOf(g.percent).padStart(FIGURE_CELLS)}</Text>
          {g.detail === null ? null : label('  ')}
          {g.detail}
        </Box>,
      )
    }),
    row('row-cache', 'cache', cacheValue, cellsAt(gauges.length)),
    row('row-cost', 'cost', costValue, cellsAt(gauges.length + 1)),
    row('row-last', 'last', turnValue ?? label('—'), cellsAt(gauges.length + 2)),
  ]
  return (
    <Box flexDirection="column">
      <Box flexWrap="wrap">
        {modelPart}
        {sep}
        {mcpLine}
      </Box>
      <Box flexWrap="wrap" columnGap={isTight ? 3 : 4}>
        <Box key="column-left" flexDirection="column">{rows.slice(0, half)}</Box>
        <Box key="column-right" flexDirection="column">{rows.slice(half)}</Box>
      </Box>
      {alertLine}
    </Box>
  )
}

export const register: Register = (on, options) => {
  const alertsOn = options.contextAlerts !== false
  cacheAlertsOn = options.cacheAlerts !== false

  on('session.start', async ($, e, next) => {
    const [usage, model] = await Promise.all([$.session.usage(), $.session.model()])
    await update($, meter, m => ({
      ...m,
      model,
      contextTokens: usage.context.tokens ?? null,
      contextWindow: usage.context.window,
      contextPercent: usage.context.percent ?? null,
      costUsd: usage.cost?.usd ?? null,
      isSubscription: m.isSubscription || isSubscriptionFrom(usage.rateLimits),
      limits: usage.rateLimits.length > 0 ? usage.rateLimits.map(l => ({ ...l })) : m.limits,
    }))
    const { promptCache } = usage
    if (promptCache !== undefined) await update($, cache, () => cacheReadingFrom(promptCache))
    await refreshServers($)
    await $.command.register({ name: 'meter', description: 'Show the usage meter in a pane; `alert <percent>` simulates a context fill' })
    if (e.surface !== null && PANE_SURFACES.has(e.surface)) openPane($)
    const startedAt = await $.clock.now()
    await update($, now, () => startedAt)
    await armCountdown($)
    await refreshTickRate($, e.surface)

    // Redraw as often as what is on screen changes, and no more: each second
    // while a cache countdown shows its seconds (a cells surface is attached,
    // or it is in its last minute), else when its minute turns, and at least
    // once a minute for the rate-limit reset times. A tick that redraws
    // nothing costs no engine call: the time is reckoned from the last
    // reading and the ticks since.
    const minuteOf = (t: number) => (countingUntil > 0 ? Math.floor((countingUntil - EXPIRY_GRACE - t) / MINUTE) : -1)
    let ticks = 0
    let readAt = startedAt
    let shownMinute = Number.NaN
    $.clock.every(1000, async () => {
      ticks += 1
      const isCounting = countingUntil > 0
      const reckoned = readAt + ticks * 1000
      if (coolWarning !== null && reckoned >= coolWarning.expiresAt - COOL_WARNING_LEAD) {
        await checkCoolWarning($, await $.clock.now())
      }
      const isDue =
        isCounting &&
        (showsSeconds || countingUntil - EXPIRY_GRACE - reckoned < MINUTE || minuteOf(reckoned) !== shownMinute)
      if (!isDue && ticks < 60) return
      ticks = 0
      const t = await $.clock.now()
      readAt = t
      shownMinute = minuteOf(t)
      if (isCounting && t > countingUntil) countingUntil = 0
      await update($, now, () => t)
    })

    return next(e)
  })

  on('session.measure', async ($, e, next) => {
    // `rateLimits` is the full current list; `changed` names it when a window
    // appeared, moved or left, so an empty list then means the windows are gone.
    const limitsKnown = e.changed.includes('rateLimits') || e.rateLimits.length > 0
    await update($, meter, m => {
      const limits = limitsKnown ? e.rateLimits.map(l => ({ ...l })) : m.limits
      return {
        ...m,
        contextTokens: e.context.tokens ?? null,
        contextWindow: e.context.window,
        contextPercent: e.context.percent ?? null,
        costUsd: e.cost?.usd ?? m.costUsd,
        isSubscription: limitsKnown ? isSubscriptionFrom(limits) : m.isSubscription,
        limits,
      }
    })
    // Absent though it changed, the cache is gone: an empty reading, since null
    // would fall back to the estimate. Absent and unchanged, it was not reported.
    const { promptCache } = e
    const cacheKnown = promptCache !== undefined || e.changed.includes('promptCache')
    if (promptCache !== undefined) await update($, cache, () => cacheReadingFrom(promptCache))
    else if (cacheKnown) await update($, cache, c => (c === null ? null : { ...c, expiresAt: null, recacheTokens: null }))
    if (limitsKnown || cacheKnown) await armCountdown($)
    if (alertsOn && e.changed.includes('context')) await checkContextAlert($, e.context.percent ?? null)
    return next(e)
  })

  // Only the main loop's turn: a subagent's would otherwise leave `working` set
  // when it starts after the main turn completed.
  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined) {
      await update($, working, () => true)
      turnStartCost = (await $.session.usage()).cost?.usd ?? null
    }
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    if (e.agentId !== undefined) return next(e)
    await update($, working, () => false)

    const [t, model, { promptCache, cost }] = await Promise.all([$.clock.now(), $.session.model(), $.session.usage()])
    if (promptCache !== undefined) await update($, cache, () => cacheReadingFrom(promptCache))
    // The total's growth over the turn: its subagents' and mods' requests count
    // in it too. A total that fell (a /clear in between) tells nothing.
    const spent = cost === undefined || turnStartCost === null ? null : cost.usd - turnStartCost
    turnStartCost = null
    await update($, meter, m => ({
      ...m,
      model,
      costUsd: cost?.usd ?? m.costUsd,
      lastTurnCostUsd: spent === null || spent < 0 ? m.lastTurnCostUsd : spent,
      lastResponseAt: e.usage ? t : m.lastResponseAt,
      lastTurn: e.usage
        ? {
            input: e.usage.input_tokens,
            cacheRead: e.usage.cache_read_input_tokens,
            cacheWrite: e.usage.cache_creation_input_tokens,
            output: e.usage.output_tokens,
          }
        : m.lastTurn,
    }))
    await update($, now, () => t)
    await armCountdown($)
    await refreshServers($)
    return next(e)
  })

  // The engine exposes no effort getter; each main-loop request carries the setting in force.
  on('turn.step', async function* ($, e, next) {
    if (e.agentId === undefined) {
      const effort = e.effort === undefined ? null : String(e.effort)
      await update($, meter, m => (m.effort === effort ? m : { ...m, effort }))
    }
    return yield* next(e)
  })

  // Counted once the call has run: one a hook beneath denies never reached the server.
  on('tool.call', async ($, e, next) => {
    const result = await next(e)
    const server = mcpServerOf(e.tool)
    if (server !== null && result.deny === undefined) {
      // A count that cannot be written is lost; the call's result is not.
      try {
        await update($, mcp, u => ({
          servers: u.servers.includes(server) ? u.servers : [...u.servers, server].sort(),
          calls: { ...u.calls, [server]: (u.calls[server] ?? 0) + 1 },
        }))
      } catch {
        // Nothing to do: the meter shows one call fewer.
      }
    }
    return result
  })

  // A /clear ends the conversation and no `session.start` follows: the cache,
  // the last turn, the window fill and the call counts start over. The effort
  // setting and the account's limits outlive it; the cost total refreshes on
  // the next measurement.
  on('session.end', async ($, e, next) => {
    if (e.reason === 'clear') {
      await update($, meter, m => ({
        ...m,
        lastResponseAt: null,
        lastTurn: null,
        lastTurnCostUsd: null,
        contextTokens: null,
        contextPercent: null,
      }))
      await update($, cache, () => null)
      await update($, mcp, u => ({ ...u, calls: {} }))
      await update($, working, () => false)
      await update($, alert, () => NO_ALERT)
      countingUntil = 0
      coolWarning = null
      turnStartCost = null
    }
    return next(e)
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    // Whatever else draws in this band (another mod's band, the engine's survey) goes beneath the meter.
    const below = await next(e)
    const [m, t, usage, a, reading] = await Promise.all([
      read($, meter),
      read($, now),
      read($, mcp),
      read($, alert),
      read($, cache),
    ])
    const ui = $.ui.resolve(e)
    const { Box } = ui
    return (
      <Box flexDirection="column">
        {meterTree(
          ui,
          m,
          t,
          usage,
          e.props.isWorking,
          cacheOf(reading, m),
          alertActionsFor($, m, a),
          layoutFor(e.surface),
          e.props.bodyColumns,
        )}
        {below}
      </Box>
    )
  })

  // VS Code and the mobile app draw no band above the prompt: there the meter is a pane,
  // which `/meter` opens on the terminal and the desktop app too.
  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const [m, t, usage, isWorking, a, reading] = await Promise.all([
      read($, meter),
      read($, now),
      read($, mcp),
      read($, working),
      read($, alert),
      read($, cache),
    ])
    return meterTree(
      $.ui.resolve(e),
      m,
      t,
      usage,
      isWorking,
      cacheOf(reading, m),
      alertActionsFor($, m, a),
      layoutFor(e.surface),
      e.props.bodyColumns,
    )
  })

  on('command.run', { command: 'meter' }, async ($, e) => {
    // `/meter alert <percent>`: feed the meter a pretend fill, to see the
    // alert without filling the window. The next real measurement corrects it.
    const fake = /^alert\s+(\d{1,3})$/.exec(e.args.trim())
    if (fake !== null) {
      if (!alertsOn) return { text: 'Context alerts are off (contextAlerts).' }
      const percent = Math.min(100, Number(fake[1]))
      await update($, meter, m => ({
        ...m,
        contextPercent: percent,
        contextTokens: m.contextWindow === null ? m.contextTokens : Math.round((m.contextWindow * percent) / 100),
      }))
      await checkContextAlert($, percent)
      return { text: `Pretending the context window is at ${percent}%; the next response's measurement sets it back.` }
    }
    await update($, paneAsked, () => true)
    const opened = await $.ui.open(PANE_ARGS)
    return { text: opened.isPlaced ? 'Usage meter opened.' : `Usage meter waits: ${opened.reason}` }
  })

  on('session.attach', async ($, e, next) => {
    const attached = await next(e)
    if (PANE_SURFACES.has(e.surface)) openPane($)
    await refreshTickRate($, e.surface)
    return attached
  })

  on('session.detach', async ($, e, next) => {
    const detached = await next(e)
    if (PANE_SURFACES.has(e.surface) && !(await read($, paneAsked))) {
      const surfaces = await $.session.surfaces()
      if (!surfaces.some(s => PANE_SURFACES.has(s))) await $.ui.close({ id: PANE })
    }
    await refreshTickRate($)
    return detached
  })
}
