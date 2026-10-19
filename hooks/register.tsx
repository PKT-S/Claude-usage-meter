import { atom, read, update } from 'claude-code'
import type { ElementTable, EngineInterface, Register, RenderChildren, RenderElement } from 'claude-code'

import type { McpUsage, Meter } from '../types'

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
}

const meter = atom({ plugin: 'usage-meter', key: 'meter' } as const, EMPTY)
const now = atom({ plugin: 'usage-meter', key: 'now' } as const, 0)
const NO_MCP: McpUsage = { servers: [], calls: {} }
const mcp = atom({ plugin: 'usage-meter', key: 'mcp' } as const, NO_MCP)
/** A main-loop turn is running: the pane has no `isWorking` prop of its own. */
const working = atom({ plugin: 'usage-meter', key: 'working' } as const, false)
/** The person opened the pane with /meter, so it stays when the app that wanted it leaves. */
const paneAsked = atom({ plugin: 'usage-meter', key: 'paneAsked' } as const, false)

const PANE = 'usage-meter'
const PANE_ARGS = { id: PANE, title: 'Usage meter', rows: 4 }
/** Surfaces that draw panes but no band above the prompt. */
const PANE_SURFACES: ReadonlySet<string> = new Set(['vscode', 'mobile'])

const MINUTE = 60_000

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

/** `claude_ai_Claude_Docs` -> `Claude Docs`, `claude-in-chrome` stays. */
function serverLabel(server: string): string {
  return server.replace(/^claude_ai_/, '').replace(/_/g, ' ')
}

// When the cache countdown ends (ms since the epoch; 0 while none runs): a
// mirror of the meter, so an idle tick reads no state. Module state is lost
// on a reload, and `session.start` runs again then and re-arms it.
let countingUntil = 0

async function armCountdown($: EngineInterface, ttlFor: (m: Meter) => number): Promise<void> {
  const m = await read($, meter)
  countingUntil = m.lastResponseAt === null ? 0 : m.lastResponseAt + ttlFor(m) + 2000
}

/** A refused open (a narrow terminal, no surface that places panes) is not an error. */
function openPane($: EngineInterface): void {
  void $.ui.open(PANE_ARGS).catch(() => undefined)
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

function bar(percent: number, cells = 10): string {
  const filled = Math.min(cells, Math.round((percent / 100) * cells))
  return '█'.repeat(filled) + '░'.repeat(cells - filled)
}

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

/** Time until an ISO timestamp, coarse: `2h 10m`, `3d 4h`, `45m`. */
function formatResetIn(resetsAt: string | undefined, t: number): string | null {
  if (resetsAt === undefined) return null
  const ms = Date.parse(resetsAt) - t
  if (Number.isNaN(ms)) return null
  const minutes = Math.max(0, Math.ceil(ms / MINUTE))
  const days = Math.floor(minutes / 1440)
  const hours = Math.floor((minutes % 1440) / 60)
  if (days > 0) return `${days}d ${hours}h`
  if (hours > 0) return `${hours}h ${minutes % 60}m`
  return `${minutes}m`
}

function contextColor(percent: number): string {
  if (percent >= 80) return 'error'
  if (percent >= 60) return 'warning'
  return 'success'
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

type MeterElements = { Box: ElementTable['Box']; Text: ElementTable['Text'] }

/** The meter's rows, the same in the band above the prompt and in the pane. */
function meterTree(
  ui: MeterElements,
  m: Meter,
  t: number,
  usage: McpUsage,
  isWorking: boolean,
  ttl: number,
): RenderElement {
  const { Box, Text } = ui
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

  // A bordered cell, its border the colour of what it holds.
  const cell = (key: string, color: string, children: RenderChildren) => (
    <Box key={key} borderStyle="round" borderColor={color} paddingX={1}>
      {children}
    </Box>
  )

  // The gauges: the context window, then the rate-limit windows (the 5-hour
  // session, the week, a gateway's spend limit).
  type Gauge = { key: string; name: string; color: string; body: RenderChildren }
  const gauges: Gauge[] = []
  if (m.contextWindow === null) {
    gauges.push({ key: 'ctx', name: 'ctx', color: 'inactive', body: label('—') })
  } else if (m.contextPercent === null || m.contextTokens === null) {
    gauges.push({
      key: 'ctx',
      name: 'ctx',
      color: 'success',
      body: (
        <Box>
          <Text color="success">{bar(0)}</Text>
          <Text color="suggestion"> 0/{formatTokens(m.contextWindow)}</Text>
        </Box>
      ),
    })
  } else {
    const color = contextColor(m.contextPercent)
    gauges.push({
      key: 'ctx',
      name: 'ctx',
      color,
      body: (
        <Box>
          <Text color={color}>{bar(m.contextPercent)}</Text>
          <Text color="suggestion"> {formatTokens(m.contextTokens)}</Text>
          <Text dimColor>/{formatTokens(m.contextWindow)}</Text>
          <Text color={color} bold> ({m.contextPercent}%)</Text>
        </Box>
      ),
    })
  }
  for (const l of m.limits) {
    const color = contextColor(l.percentUsed)
    const resetIn = formatResetIn(l.resetsAt, t)
    gauges.push({
      key: `limit-${l.kind}`,
      name: LIMIT_LABELS[l.kind] ?? l.kind,
      color,
      body: (
        <Box>
          <Text color={color}>{bar(Math.min(100, l.percentUsed))}</Text>
          <Text color={color} bold> {Math.round(l.percentUsed)}%</Text>
          {resetIn === null ? null : label(` · resets in ${resetIn}`)}
        </Box>
      ),
    })
  }

  // Cache temperature
  const ttlLabel = ttl === 60 * MINUTE ? '1h' : '5m'
  let cachePart
  if (isWorking) {
    cachePart = (
      <Box>
        {label('cache ')}
        <Text color="planMode" bold>● live</Text>
      </Box>
    )
  } else if (m.lastResponseAt === null) {
    cachePart = label(`cache ○ empty (${ttlLabel})`)
  } else {
    const left = m.lastResponseAt + ttl - t
    const [color, state] =
      left <= 0 ? ['error', '❄ cold'] : left > ttl / 2 ? ['success', '● hot'] : ['warning', '◐ warm']
    cachePart = (
      <Box>
        {label('cache ')}
        <Text color={color}>{state}</Text>
        {left > 0 ? <Text color={color} bold> {formatCountdown(left)}</Text> : null}
      </Box>
    )
  }

  // Estimated API cost
  const costPart =
    m.costUsd === null ? (
      label('cost —')
    ) : (
      <Box>
        <Text color={costColor(m.costUsd)} bold>~${m.costUsd.toFixed(2)}</Text>
        {m.isSubscription ? label(' (API est)') : null}
      </Box>
    )

  // Last turn's tokens
  let turnPart = null
  if (m.lastTurn !== null) {
    const { input, cacheRead, cacheWrite, output } = m.lastTurn
    const totalIn = input + cacheRead + cacheWrite
    const hit = totalIn === 0 ? 0 : Math.round((cacheRead / totalIn) * 100)
    turnPart = (
      <Box>
        {label('last: ')}
        <Text color="ide">{formatTokens(totalIn)} in</Text>
        {label(' (')}
        <Text color={hitColor(hit)}>{hit}% cached</Text>
        {label(', ')}
        <Text color="autoAccept">{formatTokens(cacheWrite)} written</Text>
        {label(') · ')}
        <Text color="planMode">{formatTokens(output)} out</Text>
      </Box>
    )
  }

  // MCP servers: the ones called this session first, with their call counts.
  const { servers, calls } = usage
  const used = servers.filter(s => (calls[s] ?? 0) > 0).sort((a, b) => calls[b]! - calls[a]!)
  const idle = servers.filter(s => (calls[s] ?? 0) === 0)
  const mcpEntries = [
    ...used.map(s => (
      <Box key={`used-${s}`}>
        <Text color="success">● {serverLabel(s)}</Text>
        <Text color="suggestion" bold> ×{calls[s]}</Text>
      </Box>
    )),
    ...idle.map(s => (
      <Text key={`idle-${s}`} dimColor>○ {serverLabel(s)}</Text>
    )),
  ]

  const meterLine = (
    <Box flexWrap="wrap">
      {modelPart}
      {sep}
      {cachePart}
      {sep}
      {costPart}
      {turnPart === null ? null : sep}
      {turnPart}
    </Box>
  )

  // Every gauge side by side, each in its own cell.
  const barsLine = (
    <Box flexWrap="wrap">
      {gauges.map(g =>
        cell(
          g.key,
          g.color,
          <Box>
            {label(`${g.name} `)}
            {g.body}
          </Box>,
        ),
      )}
    </Box>
  )

  const mcpLine = (
    <Box flexWrap="wrap" columnGap={1}>
      {label('mcp')}
      {servers.length === 0 ? label('none connected') : mcpEntries}
    </Box>
  )

  return (
    <Box flexDirection="column">
      {meterLine}
      {barsLine}
      {mcpLine}
    </Box>
  )
}

export const register: Register = (on, options) => {
  const ttlSetting = String(options.cacheTtl ?? 'auto')

  const ttlFor = (m: Meter): number => {
    if (ttlSetting === '1h') return 60 * MINUTE
    if (ttlSetting === '5m') return 5 * MINUTE
    return m.isSubscription ? 60 * MINUTE : 5 * MINUTE
  }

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
    await refreshServers($)
    await $.command.register({ name: 'meter', description: 'Show the usage meter in a pane' })
    if (e.surface !== null && PANE_SURFACES.has(e.surface)) openPane($)
    const startedAt = await $.clock.now()
    await update($, now, () => startedAt)
    await armCountdown($, ttlFor)

    // Tick every second while a cache countdown runs, else once a minute
    // for the rate-limit reset times; an idle tick costs no engine call.
    let idleTicks = 0
    $.clock.every(1000, async () => {
      const isCounting = countingUntil > 0
      if (!isCounting && ++idleTicks < 60) return
      idleTicks = 0
      const t = await $.clock.now()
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
    if (limitsKnown) await armCountdown($, ttlFor)
    return next(e)
  })

  // Only the main loop's turn: a subagent's would otherwise leave `working` set
  // when it starts after the main turn completed.
  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined) await update($, working, () => true)
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    if (e.agentId !== undefined) return next(e)
    await update($, working, () => false)

    const [t, model] = await Promise.all([$.clock.now(), $.session.model()])
    await update($, meter, m => ({
      ...m,
      model,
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
    await armCountdown($, ttlFor)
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
      await update($, mcp, u => ({
        servers: u.servers.includes(server) ? u.servers : [...u.servers, server].sort(),
        calls: { ...u.calls, [server]: (u.calls[server] ?? 0) + 1 },
      }))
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
        contextTokens: null,
        contextPercent: null,
      }))
      await update($, mcp, u => ({ ...u, calls: {} }))
      await update($, working, () => false)
      countingUntil = 0
    }
    return next(e)
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    // Whatever else draws in this band (another mod's band, the engine's survey) goes beneath the meter.
    const below = await next(e)
    const [m, t, usage] = await Promise.all([read($, meter), read($, now), read($, mcp)])
    const ui = $.ui.resolve(e)
    const { Box } = ui
    return (
      <Box flexDirection="column">
        {meterTree(ui, m, t, usage, e.props.isWorking, ttlFor(m))}
        {below}
      </Box>
    )
  })

  // VS Code and the mobile app draw no band above the prompt: there the meter is a pane.
  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const [m, t, usage, isWorking] = await Promise.all([
      read($, meter),
      read($, now),
      read($, mcp),
      read($, working),
    ])
    return meterTree($.ui.resolve(e), m, t, usage, isWorking, ttlFor(m))
  })

  on('command.run', { command: 'meter' }, async $ => {
    await update($, paneAsked, () => true)
    const opened = await $.ui.open(PANE_ARGS)
    return { text: opened.isPlaced ? 'Usage meter opened.' : `Usage meter waits: ${opened.reason}` }
  })

  on('session.attach', async ($, e, next) => {
    const attached = await next(e)
    if (PANE_SURFACES.has(e.surface)) openPane($)
    return attached
  })

  on('session.detach', async ($, e, next) => {
    const detached = await next(e)
    if (PANE_SURFACES.has(e.surface) && !(await read($, paneAsked))) {
      const surfaces = await $.session.surfaces()
      if (!surfaces.some(s => PANE_SURFACES.has(s))) await $.ui.close({ id: PANE })
    }
    return detached
  })
}
