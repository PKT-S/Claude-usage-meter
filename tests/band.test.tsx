import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On, RenderSurface, SessionPromptCache } from 'claude-code'

const BAND = {
  plugin: 'usage-meter',
  component: 'AbovePrompt',
  props: {
    hasSurvey: false,
    isCollapsed: false,
    isWorking: false,
    maxRows: 10,
    bodyColumns: 200,
    scroll: { offset: 0, bodyRows: 10 },
    view: {},
  },
} as const

const PANE = {
  plugin: 'usage-meter',
  component: 'Pane',
  requestId: 'usage-meter',
  props: {
    title: 'Usage meter',
    isFocused: false,
    bodyColumns: 60,
    placement: 'inline',
    scroll: { offset: 0, bodyRows: 4 },
    view: {},
  },
} as const

// What the engine was asked about panes, and the surfaces it draws on.
const engine = {
  opened: [] as string[],
  closed: [] as string[],
  surfaces: ['terminal'] as RenderSurface[],
  toasts: [] as string[],
  compactions: 0,
  // What `$.session.usage()` says of the prompt cache; undefined, as a build that reports none.
  promptCache: undefined as SessionPromptCache | undefined,
  // The session's cost total as `$.session.usage()` reads it.
  costUsd: 1.234,
}

// Stands in for the engine: a session on Opus 5.5 with a 200k window, then one turn.
// `below` is what draws beneath the meter in the band (a survey, another mod's band).
// `setup` registers a test's own hooks beneath the plugin, before the engine is first called.
// `tools` stands in for the session's tool list.
type Tool = { name: string; description: string; mcp: boolean }
const TOOLS: Tool[] = [
  { name: 'Read', description: 'Reads a file.', mcp: false },
  { name: 'mcp__claude_ai_Gmail__create_draft', description: 'Drafts.', mcp: true },
  { name: 'mcp__claude_ai_Gmail__search', description: 'Searches.', mcp: true },
  { name: 'mcp__claude-in-chrome__navigate', description: 'Navigates.', mcp: true },
]
const mcpTool = (server: string): Tool => ({ name: `mcp__${server}__run`, description: 'Runs.', mcp: true })

async function oneTurn($: Engine, on: On, below?: string, setup?: (on: On) => void, tools: Tool[] = TOOLS) {
  const clock = mock.clock(on, { now: 1_000_000 })
  setup?.(on)
  on('ui.render', { component: 'AbovePrompt' }, ($, e) => {
    const { Box, Text } = $.ui.resolve(e)
    return below === undefined ? <Box key="below" /> : <Text key="below">{below}</Text>
  })
  on('session.model', async () => ({ value: 'Opus 5.5' }))
  engine.promptCache = undefined
  engine.costUsd = 1.234
  on('session.usage', async () => ({
    value: {
      startedAt: 0,
      context: { window: 200_000 },
      rateLimits: [],
      cost: { usd: engine.costUsd },
      ...(engine.promptCache === undefined ? {} : { promptCache: engine.promptCache }),
    },
  }))
  on('tool.list', async () => ({ value: tools }))
  on('tool.call', async () => ({ result: 'ok', text: 'ok' }))
  on('session.start', async (_$, e) => ({ cwd: e.cwd }))
  on('session.end', async (_$, e) => ({ sessionId: e.sessionId }))
  engine.toasts = []
  on('ui.toast', async (_$, e) => {
    engine.toasts.push(e.text)
    return { value: undefined }
  })
  engine.compactions = 0
  on('session.compact', async (_$, e) => {
    engine.compactions += 1
    return { messages: [{ role: 'assistant', text: 'summary', toolUses: [] }] }
  })
  on('session.measure', async (_$, e) => ({ changed: e.changed }))
  on('turn.complete', async (_$, e) => ({ text: '', usage: e.usage }))
  on('turn.start', async (_$, e) => ({ turnId: e.turnId }))
  on('command.register', async (_$, e) => ({ value: { command: e.name } }))
  engine.opened = []
  engine.closed = []
  engine.surfaces = ['terminal']
  on('ui.open', async (_$, e) => {
    engine.opened.push(e.id)
    return { value: { isPlaced: true } }
  })
  on('ui.close', async (_$, e) => {
    engine.closed.push(e.id)
    return { value: undefined }
  })
  on('session.surfaces', async () => ({ value: engine.surfaces }))
  on('session.attach', async (_$, e) => ({ clientId: e.clientId }))
  on('session.detach', async (_$, e) => ({ clientId: e.clientId }))
  on('turn.step', async function* (_$, e) {
    return { turnId: e.turnId, index: e.index, answer: 'done', toolUses: [], stopReason: 'end_turn', usage: null }
  })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.session.measure({
    context: { tokens: 42_000, window: 200_000, percent: 21 },
    rateLimits: [],
    cost: { usd: 1.234 },
    changed: ['context', 'cost'],
  })
  await step($, { effort: 'high' })
  await $.turn.complete({
    reason: 'answer',
    answer: 'done',
    durationMs: 1000,
    isAborted: false,
    turnId: 't1',
    usage: {
      model: 'claude-opus-5-5',
      input_tokens: 1000,
      cache_read_input_tokens: 9000,
      cache_creation_input_tokens: 0,
      output_tokens: 500,
    },
  })
  return clock
}

// One model request, read to its end.
async function step($: Engine, input: { effort?: string; agentId?: string }) {
  const stream = $.turn.step({ turnId: 't1', index: 0, model: 'claude-opus-5-5', messageCount: 1, ...input } as never)
  for await (const _ of stream);
  return stream.result
}

// A terminal bar's solid run is drawn as underlined inverse spaces: here it reads as the `█` it looks like.
type Drawn = { text: string; props: Record<string, unknown> }
const isSolid = (t: Drawn) => t.props.inverse === true && t.props.underline === true
const textOf = async (ui: { findAll: (q: { type: string }) => Promise<Drawn[]> }) =>
  (await ui.findAll({ type: 'Text' })).map(t => (isSolid(t) ? '█'.repeat(t.text.length) : t.text)).join('')

test('shows model, context, cost and a hot cache on every surface', async ($, on) => {
  const clock = await oneTurn($, on)
  await clock.advance(60_000)

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...BAND, surface })
    const text = await textOf(ui)
    expect(text).toContain('Opus 5.5 · effort high')
    // The figure in a column of its own, before the tokens; the terminal pads its columns with spaces.
    expect(text).toContain(surface === 'terminal' ? 'ctx    ████░░░░░░░░░░░░░░░░  21%  42k/200k' : '21%42k/200k')
    expect(text).toContain('~$1.23')
    expect(text).toContain(surface === 'terminal' ? 'cache  ● hot 4:00' : 'cache● hot 4m')
    if (surface === 'terminal') expect(text).toContain('last   10k in (90% cached, 0 written) · 500 out')
    expect(text).toContain('90% cached')
    await ui.unmount()
  }
})

test('with no reading of the cache, it is taken to go cold 5m after the last response', async ($, on) => {
  const clock = await oneTurn($, on)
  await clock.advance(6 * 60_000)

  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await textOf(ui)).toContain('cold')
})

// A measurement of the prompt cache alone; undefined once the engine has none to report.
const measureCache = ($: Engine, promptCache?: SessionPromptCache) =>
  $.session.measure({
    context: { tokens: 42_000, window: 200_000, percent: 21 },
    rateLimits: [],
    ...(promptCache === undefined ? {} : { promptCache }),
    changed: ['promptCache'],
  })

test("the countdown runs to the engine's own expiry, and a cold cache says what it costs", async ($, on) => {
  const clock = await oneTurn($, on)
  // An hour's cache, read half an hour ago, though the account has no subscription window.
  const reading = { isWarm: true, ttl: '1h', recacheTokens: 182_400 } as const
  await measureCache($, { ...reading, expiresAt: 1_000_000 + 31 * 60_000 })
  await clock.advance(30_000)

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...BAND, surface })
    const text = await textOf(ui)
    expect(text).toContain(surface === 'terminal' ? 'cache  ● hot 30:30' : 'cache● hot 30m')
    expect(text).not.toContain('to recache')
    await ui.unmount()
  }

  await clock.advance(60_000)
  const warm = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await textOf(warm)).toContain('cache  ◐ warm 29:30')
  await warm.unmount()

  await measureCache($, { ...reading, expiresAt: 1_000_000 + 100_000 })
  await clock.advance(15_000)
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...BAND, surface })
    expect(await textOf(ui)).toContain('❄ cold · 182k to recache')
    await ui.unmount()
  }
})

test('a cold cache of unknown size is cold alone', async ($, on) => {
  await oneTurn($, on)
  await measureCache($, { isWarm: false, expiresAt: 999_000, ttl: '5m' })
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  const text = await textOf(ui)
  expect(text).toContain('❄ cold')
  expect(text).not.toContain('recache')
})

test('the cache is empty when nothing is cached', async ($, on) => {
  await oneTurn($, on)
  await measureCache($, { isWarm: false, ttl: '1h' })
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await textOf(ui)).toContain('cache  ○ empty (1h)')
})

test('a cache the engine drops reads as empty, not as the estimate', async ($, on) => {
  await oneTurn($, on)
  await measureCache($, { isWarm: true, expiresAt: 1_000_000 + 50 * 60_000, ttl: '1h', recacheTokens: 90_000 })
  await measureCache($)
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await textOf(ui)).toContain('cache  ○ empty (1h)')
})

test("a turn's end and a session's start read the cache without waiting for a measurement", async ($, on) => {
  await oneTurn($, on)
  engine.promptCache = { isWarm: true, expiresAt: 1_000_000 + 50 * 60_000, ttl: '1h', recacheTokens: 90_000 }
  await $.turn.complete({ reason: 'answer', answer: 'done', durationMs: 1, isAborted: false, turnId: 't2' })
  let ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await textOf(ui)).toContain('cache  ● hot 50:00')
  await ui.unmount()

  // Resumed later, its cache long gone.
  engine.promptCache = { isWarm: false, expiresAt: 400_000, ttl: '1h', recacheTokens: 90_000 }
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await textOf(ui)).toContain('cache  ❄ cold · 90k to recache')
})

// A main-loop turn from start to end, the session's cost total moving from `before` to `after`.
async function costedTurn($: Engine, before: number, after: number, turnId: string) {
  engine.costUsd = before
  await $.turn.start({ text: 'go', turnId })
  engine.costUsd = after
  await $.turn.complete({ reason: 'answer', answer: 'done', durationMs: 1, isAborted: false, turnId })
}

// The cost row's figures and the color of the turn's share.
async function costRow($: Engine, surface: 'terminal' | 'desktop' = 'terminal') {
  const ui = await $.ui.mount({ ...BAND, surface })
  const text = await textOf(ui)
  const share = (await ui.findAll({ type: 'Text' })).find(t => t.text.startsWith('+'))
  await ui.unmount()
  return { text, color: share?.props.color }
}

test("the cost row says what the last turn added, its subagents' share in it", async ($, on) => {
  await oneTurn($, on)
  // Before a turn with a start and an end, the total alone.
  let row = await costRow($)
  expect(row.text).toContain('cost   ~$1.23')
  expect(row.text).not.toContain('last)')

  await costedTurn($, 1.234, 1.664, 't2')
  row = await costRow($)
  expect(row.text).toContain('cost   ~$1.66 (+$0.43 last)')
  expect(row.color).toBe('suggestion')
  // Under half a cent, a figure that does not round to nothing.
  await costedTurn($, 1.664, 1.6643, 't2b')
  expect((await costRow($)).text).toContain('~$1.66 (+<$0.01 last)')

  await costedTurn($, 1.664, 2.364, 't3')
  expect((await costRow($)).color).toBe('warning')
  await costedTurn($, 2.364, 4.864, 't4')
  row = await costRow($, 'desktop')
  expect(row.text).toContain('cost~$4.86 (+$2.50 last)')
  expect(row.color).toBe('error')
})

test("on a subscription the turn's share comes with the API estimate note", async ($, on) => {
  await oneTurn($, on)
  await $.session.measure({
    context: { tokens: 42_000, window: 200_000, percent: 21 },
    rateLimits: [{ kind: 'five_hour', percentUsed: 10, resetsAt: new Date(1_000_000 + 3_600_000).toISOString() }],
    changed: ['rateLimits'],
  })
  await costedTurn($, 1.234, 1.334, 't2')
  expect((await costRow($)).text).toContain('~$1.33 (+$0.10 last, API est)')
})

test('a turn across a /clear, or with no total to read, adds nothing', async ($, on) => {
  await oneTurn($, on)
  await costedTurn($, 5, 0.2, 't2')
  expect((await costRow($)).text).not.toContain('last)')

  await $.session.end({ sessionId: 's', reason: 'clear' } as never)
  await costedTurn($, 0.2, 0.3, 't3')
  expect((await costRow($)).text).toContain('(+$0.10 last)')
  await $.session.end({ sessionId: 's', reason: 'clear' } as never)
  expect((await costRow($)).text).not.toContain('last)')
})

const COOL_TOAST = 'Prompt cache goes cold in 1 min: the next message would write 182k tokens again'

test('a minute before a large cache goes cold, a toast says so, once', async ($, on) => {
  const clock = await oneTurn($, on)
  const reading = { isWarm: true, ttl: '1h', recacheTokens: 182_400 } as const
  await measureCache($, { ...reading, expiresAt: 1_000_000 + 90_000 })
  await clock.advance(29_000)
  expect(engine.toasts).toEqual([])
  await clock.advance(2000)
  expect(engine.toasts).toEqual([COOL_TOAST])
  // The same expiry read again, and the expiry itself: nothing more.
  await measureCache($, { ...reading, expiresAt: 1_000_000 + 90_000 })
  await clock.advance(70_000)
  expect(engine.toasts).toEqual([COOL_TOAST])

  // A new request moves the expiry: that one is told of too.
  await measureCache($, { ...reading, expiresAt: 1_000_000 + 101_000 + 61_000 })
  await clock.advance(2000)
  expect(engine.toasts).toEqual([COOL_TOAST, COOL_TOAST])
})

test('no cool warning for a small cache, a running turn, or the estimate', async ($, on) => {
  const clock = await oneTurn($, on)
  // The estimate alone (no reading from the engine): 5 minutes, 42k in the window.
  await clock.advance(4.5 * 60_000)
  expect(engine.toasts).toEqual([])

  await measureCache($, { isWarm: true, ttl: '1h', recacheTokens: 12_000, expiresAt: 1_270_000 + 61_000 })
  await clock.advance(3000)
  expect(engine.toasts).toEqual([])

  await measureCache($, { isWarm: true, ttl: '1h', recacheTokens: 182_400, expiresAt: 1_273_000 + 70_000 })
  await $.turn.start({ text: 'go', turnId: 't2' })
  await clock.advance(12_000)
  expect(engine.toasts).toEqual([])
})

test('cacheAlerts off: no cool warning', { options: { cacheAlerts: false } }, async ($, on) => {
  const clock = await oneTurn($, on)
  await measureCache($, { isWarm: true, ttl: '1h', recacheTokens: 182_400, expiresAt: 1_000_000 + 61_000 })
  await clock.advance(3000)
  expect(engine.toasts).toEqual([])
})

test('stays up while a survey holds the band, the survey beneath it', async ($, on) => {
  await oneTurn($, on, 'How is Claude doing?')

  const ui = await $.ui.mount({ ...BAND, surface: 'terminal', props: { ...BAND.props, hasSurvey: true } })
  const text = await textOf(ui)
  expect(text).toContain('Opus 5.5')
  expect(text).toContain('How is Claude doing?')
})

test("keeps another mod's band beneath the meter", async ($, on) => {
  await oneTurn($, on, 'Last: 1m12s (est 1m30s)')

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...BAND, surface })
    const text = await textOf(ui)
    expect(text).toContain('Opus 5.5')
    expect(text).toContain('Last: 1m12s (est 1m30s)')
    await ui.unmount()
  }
})

test("shows the main loop's effort, not a subagent's", async ($, on) => {
  await oneTurn($, on)
  await step($, { effort: 'low', agentId: 'sub-1' })
  let ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await textOf(ui)).toContain('effort high')
  await ui.unmount()

  await step($, { effort: 'max' })
  ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await textOf(ui)).toContain('effort max')
})

test('lists connected MCP servers, the ones called this session with their counts', async ($, on) => {
  await oneTurn($, on)
  await $.tool.call({ tool: 'mcp__claude_ai_Gmail__search', q: 'x' } as never)
  await $.tool.call({ tool: 'mcp__claude_ai_Gmail__create_draft', to: 'y' } as never)

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...BAND, surface })
    const text = await textOf(ui)
    expect(text).toContain('mcp')
    expect(text).toContain('● Gmail ×2')
    expect(text).toContain('○ claude-in-chrome')
    await ui.unmount()
  }
})

test('draws a bar for each rate-limit window with its reset time', async ($, on) => {
  await oneTurn($, on)
  const at = (ms: number) => new Date(1_000_000 + ms).toISOString()
  await $.session.measure({
    context: { tokens: 42_000, window: 200_000, percent: 21 },
    rateLimits: [
      { kind: 'five_hour', percentUsed: 34.5, resetsAt: at((2 * 60 + 10) * 60_000) },
      { kind: 'seven_day', percentUsed: 85, resetsAt: at((3 * 24 + 4) * 3_600_000) },
    ],
    changed: ['rateLimits'],
  })

  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  const text = await textOf(ui)
  // The bars show the use alone; the pace is in the forecast after the reset time.
  expect(text).toContain('session  ███████░░░░░░░░░░░░░  35%  resets in 2h 10m at ~61%')
  expect(text).toContain('week     █████████████████░░░  85%  resets in 3d 4h, out in ~16h')
  expect(text).not.toContain('▒')
  expect(text).not.toContain('▓')
  expect(text).toContain('(API est)')
  // Two columns of equal height, no bordered cells: the three gauges, then the cache, the cost and the last turn.
  const rows = ['row-ctx', 'row-limit-five_hour', 'row-limit-seven_day', 'row-cache', 'row-cost', 'row-last']
  for (const key of ['column-left', 'column-right', ...rows]) {
    expect(await ui.find({ type: 'Box', key })).toBeDefined()
  }
  expect(text.indexOf('week ')).toBeLessThan(text.indexOf('cache '))
  expect((await ui.findAll({ type: 'Box' })).filter(b => b.props.borderStyle !== undefined)).toEqual([])
})

const HOUR = 3_600_000
const WINDOW_HOURS = { five_hour: 5, seven_day: 7 * 24 }

// The one limit's row on the terminal and its color, `gone` (0 to 1) into its window.
async function limitRow($: Engine, kind: keyof typeof WINDOW_HOURS, percentUsed: number, gone: number) {
  const resetsAt = new Date(1_000_000 + WINDOW_HOURS[kind] * HOUR * (1 - gone)).toISOString()
  await $.session.measure({
    context: { tokens: 42_000, window: 200_000, percent: 21 },
    rateLimits: [{ kind, percentUsed, resetsAt }],
    changed: ['rateLimits'],
  })
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  const text = await textOf(ui)
  const figure = (await ui.findAll({ type: 'Text' })).find(t => t.text === `${percentUsed}%`.padStart(5))
  await ui.unmount()
  return { text, color: figure?.props.color }
}

test('in a terminal of medium width the last turn is cut short, so the columns stay side by side', async ($, on) => {
  await oneTurn($, on)
  await limitRow($, 'seven_day', 50, 0.95)
  const textAt = async (bodyColumns: number) => {
    const ui = await $.ui.mount({ ...BAND, surface: 'terminal', props: { ...BAND.props, bodyColumns } })
    const text = await textOf(ui)
    await ui.unmount()
    return text
  }
  expect(await textAt(128)).toContain('last   10k in (90% cached, 0 written) · 500 out')
  expect(await textAt(110)).toContain('last   10k in (90% cached) · 500 out')
  // Wrapped under the gauges it has a line of its own.
  expect(await textAt(100)).toContain('last   10k in (90% cached, 0 written) · 500 out')
})

test("a limit's color follows where the spend leads, not how full the bar is", async ($, on) => {
  await oneTurn($, on)
  const cases = [
    // Nearly full, but the reset comes first.
    { used: 85, gone: 0.97, color: 'success', says: 'at ~88%' },
    { used: 50, gone: 0.95, color: 'success', says: 'at ~53%' },
    // Little used, yet three times too fast.
    { used: 45, gone: 0.15, color: 'warning', says: 'out in ~1d 6h' },
    { used: 95, gone: 0.98, color: 'warning', says: 'at ~97%' },
    { used: 82, gone: 0.5, color: 'error', says: 'out in ~18h' },
    { used: 100, gone: 0.5, color: 'error', says: 'limit reached' },
  ]
  for (const { used, gone, color, says } of cases) {
    const row = await limitRow($, 'seven_day', used, gone)
    expect(row.text).toContain(says)
    expect(row.color).toBe(color)
  }
})

test('the session stays green under 50%, however fast it is spent', async ($, on) => {
  await oneTurn($, on)
  // A third of the window gone and 35% spent: out before the reset, yet green.
  let row = await limitRow($, 'five_hour', 35, 0.3)
  expect(row.text).toContain('out in ~')
  expect(row.color).toBe('success')
  row = await limitRow($, 'five_hour', 49, 0.3)
  expect(row.color).toBe('success')
  // From 50% the forecast sets it again.
  row = await limitRow($, 'five_hour', 50, 0.3)
  expect(row.color).toBe('warning')
  row = await limitRow($, 'five_hour', 50, 0.9)
  expect(row.color).toBe('success')
  // With no forecast yet, yellow from 50%, red from 80%.
  expect((await limitRow($, 'five_hour', 50, 0.05)).color).toBe('warning')
  expect((await limitRow($, 'five_hour', 80, 0.05)).color).toBe('error')
  // The week keeps its own rule: 35% a tenth of the way in is yellow.
  expect((await limitRow($, 'seven_day', 35, 0.1)).color).not.toBe('success')
})

test('too early in a window there is no forecast, and the level sets the color', async ($, on) => {
  await oneTurn($, on)
  let row = await limitRow($, 'five_hour', 9, 0.05)
  expect(row.text).toContain('9%  resets in 4h 45m')
  expect(row.text).not.toContain('~9')
  expect(row.text).not.toContain('out in')
  expect(row.color).toBe('success')

  row = await limitRow($, 'five_hour', 65, 0.05)
  expect(row.color).toBe('warning')
})

test('a window that reset while the session sat idle drops its old figure', async ($, on) => {
  const clock = await oneTurn($, on)
  const { text } = await limitRow($, 'five_hour', 72, 0.9)
  expect(text).toContain('72%  resets in 30m at ~80%')
  await clock.advance(32 * 60_000)

  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await textOf(ui)).toContain('session  ░░░░░░░░░░░░░░░░░░░░    —  has reset, updates on next reply')
  await ui.unmount()
  const desktop = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(await textOf(desktop)).toContain('session—has reset, updates on next reply')
  expect((await desktop.findAll({ type: 'Svg' })).map(b => b.props.alt)).toEqual(['ctx 21%', 'session, no reading'])
})

test('a window with no known end or length carries no forecast', async ($, on) => {
  await oneTurn($, on)
  const at = (ms: number) => new Date(1_000_000 + ms).toISOString()
  await $.session.measure({
    context: { tokens: 42_000, window: 200_000, percent: 21 },
    rateLimits: [
      { kind: 'five_hour', percentUsed: 34.5 },
      // Further off than the window is long: not a reading to draw a mark from.
      { kind: 'seven_day', percentUsed: 50, resetsAt: at(9 * 24 * 3_600_000) },
      { kind: 'spend_limit', percentUsed: 12, resetsAt: at(3_600_000) },
    ],
    changed: ['rateLimits'],
  })

  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  const text = await textOf(ui)
  expect(text).toContain('session  ███████░░░░░░░░░░░░░  35%')
  expect(text).toContain('week     ██████████░░░░░░░░░░  50%')
  expect(text).toContain('spend    ██░░░░░░░░░░░░░░░░░░  12%  resets in 1h 0m')
  expect(text).not.toContain('▒')
  expect(text).not.toContain('▓')
  await ui.unmount()

  const desktop = await $.ui.mount({ ...BAND, surface: 'desktop' })
  const bars = (await desktop.findAll({ type: 'Svg' })).map(b => b.props)
  expect(bars.map(b => b.alt)).toEqual(['ctx 21%', 'session 35%', 'week 50%', 'spend 12%'])
  expect(bars.some(b => String(b.source).includes('<rect x='))).toBe(false)
})

test('the desktop app draws two blocks of rows, the gauges with slim vector bars', async ($, on) => {
  await oneTurn($, on)
  const at = (ms: number) => new Date(1_000_000 + ms).toISOString()
  await $.session.measure({
    context: { tokens: 42_000, window: 200_000, percent: 21 },
    rateLimits: [
      { kind: 'five_hour', percentUsed: 34.5, resetsAt: at((2 * 60 + 10) * 60_000) },
      { kind: 'seven_day', percentUsed: 120 },
    ],
    changed: ['rateLimits'],
  })

  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  const text = await textOf(ui)
  expect(text).not.toContain('█')
  expect(text).not.toContain('░')
  // The model and the last turn, then the gauges, then the cache, the cost and the MCP servers.
  expect(text).toContain('Opus 5.5 · effort highlast: 10k in (90% cached, 0 written) · 500 outctx21%42k/200k')
  expect(text).toContain('session35%resets in 2h 10m at ~61%')
  expect(text).toContain('week120%cache● hot 60mcost~$1.23 (API est)mcp○ claude-in-chrome○ Gmail')

  const bars = (await ui.findAll({ type: 'Svg' })).map(b => b.props)
  expect(bars.map(b => b.alt)).toEqual(['ctx 21%', 'session 35%', 'week 120%'])
  // No pace mark across a bar: the use alone.
  expect(bars.some(b => String(b.source).includes('<rect x='))).toBe(false)
  const fillOf = (source: unknown) => /.*<rect width="(\d+)" [^>]*fill="(#[0-9a-f]{6})"\/>/.exec(String(source))?.slice(1)
  expect(fillOf(bars[0]?.source)).toEqual(['38', '#4eba65'])
  expect(fillOf(bars[1]?.source)).toEqual(['62', '#4eba65'])
  // Past the limit, the bar is full, never wider than its track.
  expect(fillOf(bars[2]?.source)).toEqual(['180', '#ff6b80'])
  expect(bars.every(b => b.width === 180 && b.height === 14)).toBe(true)
  // One row to a gauge and to a figure, none in a bordered cell.
  for (const key of ['row-ctx', 'row-limit-five_hour', 'row-limit-seven_day', 'row-cache', 'row-cost', 'row-mcp']) {
    expect(await ui.find({ type: 'Box', key })).toBeDefined()
  }
  expect((await ui.findAll({ type: 'Box' })).filter(b => b.props.borderStyle !== undefined)).toEqual([])
  await ui.unmount()

  // The pane on the desktop app (/meter) draws the same way; the terminal's keeps the characters.
  const pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await textOf(pane)).not.toContain('█')
  await pane.unmount()
  const inline = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await textOf(inline)).toContain('ctx      ████░░░░░░░░░░░░░░░░  21%  42k/200k')
})

test('up to six idle MCP servers are named, an id by its first group', async ($, on) => {
  const id = (n: number) => `${String(n).padStart(8, '0')}-abc5-48f2-89f8-72d998688ba4`
  await oneTurn($, on, undefined, undefined, [
    ...Array.from({ length: 5 }, (_, n) => mcpTool(id(n))),
    mcpTool('ccd_session'),
    mcpTool('claude_ai_Gmail'),
    mcpTool('atlassian'),
  ])
  await $.tool.call({ tool: `mcp__${id(3)}__run` } as never)
  await $.tool.call({ tool: 'mcp__claude_ai_Gmail__run', q: 'x' } as never)
  await $.tool.call({ tool: 'mcp__claude_ai_Gmail__run', q: 'y' } as never)

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...BAND, surface })
    const text = await textOf(ui)
    expect(text).toContain('● Gmail ×2')
    expect(text).toContain('● 00000003… ×1')
    expect(text).toContain('○ 00000000…')
    expect(text).toContain('○ ccd session')
    expect(text).not.toContain('idle')
    expect(text).not.toContain(id(0))
    await ui.unmount()
  }
})

test('past six idle MCP servers the meter shows their count, in the band and the pane', async ($, on) => {
  await oneTurn(
    $,
    on,
    undefined,
    undefined,
    Array.from({ length: 9 }, (_, n) => mcpTool(`server${n}`)),
  )
  await $.tool.call({ tool: 'mcp__server4__run' } as never)

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...BAND, surface })
    const text = await textOf(ui)
    expect(text).toContain('● server4 ×1')
    expect(text).toContain('○ 8 idle')
    expect(text).not.toContain('server0')
    await ui.unmount()
  }

  const pane = await $.ui.mount({ ...PANE, surface: 'vscode' })
  expect(await textOf(pane)).toContain('○ 8 idle')
})

test('VS Code and the phone get the meter as a pane while attached', async ($, on) => {
  await oneTurn($, on)
  expect(engine.opened).toEqual([])

  engine.surfaces = ['terminal', 'mobile']
  await $.session.attach({ surface: 'mobile', clientId: 'phone' })
  expect(engine.opened).toEqual(['usage-meter'])

  for (const surface of ['vscode', 'mobile'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    const text = await textOf(ui)
    expect(text).toContain('Opus 5.5 · effort high')
    expect(text).toContain('ctx21%42k/200k')
    expect(text).toContain('cache● hot 5m')
    expect((await ui.findAll({ type: 'Svg' })).map(b => b.props.alt)).toEqual(['ctx 21%'])
    await ui.unmount()
  }

  engine.surfaces = ['terminal']
  await $.session.detach({ surface: 'mobile', clientId: 'phone', reason: 'detach' })
  expect(engine.closed).toEqual(['usage-meter'])
})

test('/meter opens the pane anywhere and keeps it when the phone leaves', async ($, on) => {
  await oneTurn($, on)
  const ran = await $.command.run({ command: 'meter', args: '' } as never)
  expect(JSON.stringify(ran)).toContain('Usage meter opened.')
  expect(engine.opened).toEqual(['usage-meter'])

  await $.session.detach({ surface: 'mobile', clientId: 'phone', reason: 'detach' })
  expect(engine.closed).toEqual([])
})

test('the pane shows the cache as live while a turn runs', async ($, on) => {
  await oneTurn($, on)
  await $.turn.start({ text: 'hi', turnId: 't2' })
  const ui = await $.ui.mount({ ...PANE, surface: 'vscode' })
  expect(await textOf(ui)).toContain('cache● live')
  await ui.unmount()
  const inline = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await textOf(inline)).toContain('cache  ● live')
})

test("a subagent's turn does not leave the pane live", async ($, on) => {
  await oneTurn($, on)
  await $.turn.start({ text: 'child', turnId: 't3', agentId: 'sub-1' } as never)
  const ui = await $.ui.mount({ ...PANE, surface: 'vscode' })
  expect(await textOf(ui)).not.toContain('live')
  expect(await textOf(ui)).toContain('cache● hot')
})

test('a denied MCP call is not counted', async ($, on) => {
  await oneTurn($, on, undefined, on =>
    on('tool.call', { tool: 'mcp__claude_ai_Gmail__search' }, async () => ({ deny: 'blocked' })),
  )
  await $.tool.call({ tool: 'mcp__claude_ai_Gmail__search', q: 'x' } as never)
  await $.tool.call({ tool: 'mcp__claude_ai_Gmail__create_draft', to: 'y' } as never)

  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await textOf(ui)).toContain('● Gmail ×1')
})

test('with no terminal attached the countdown is redrawn by the minute, by the second in its last', async ($, on) => {
  const clock = await oneTurn($, on)
  engine.surfaces = ['desktop']
  await $.session.attach({ surface: 'desktop', clientId: 'app' })

  // 90 seconds of the 5 minutes gone. The one redraw was when 4:00 turned to 3:59,
  // so a surface that draws seconds would show that reading, not 3:30.
  await clock.advance(90_000)
  let ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(await textOf(ui)).toContain('cache● hot 3m')
  await ui.unmount()
  let stale = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await textOf(stale)).toContain('cache  ● hot 3:59')
  await stale.unmount()

  // In the last minute every second is drawn.
  await clock.advance(165_000)
  ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(await textOf(ui)).toContain('cache◐ warm 0:45')
  await ui.unmount()

  await clock.advance(50_000)
  ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(await textOf(ui)).toContain('cache❄ cold')
  await ui.unmount()

  // A terminal attaches: every second again.
  await $.turn.complete({
    reason: 'answer',
    answer: 'done',
    durationMs: 1000,
    isAborted: false,
    turnId: 't2',
    usage: {
      model: 'claude-opus-5-5',
      input_tokens: 1000,
      cache_read_input_tokens: 9000,
      cache_creation_input_tokens: 0,
      output_tokens: 500,
    },
  })
  engine.surfaces = ['desktop', 'terminal']
  await $.session.attach({ surface: 'terminal', clientId: 'tty' })
  await clock.advance(30_000)
  stale = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await textOf(stale)).toContain('cache  ● hot 4:30')
})

test("a gateway's spend limit alone is not a subscription", async ($, on) => {
  await oneTurn($, on)
  await $.session.measure({
    context: { tokens: 42_000, window: 200_000, percent: 21 },
    rateLimits: [{ kind: 'spend_limit', percentUsed: 12 }],
    changed: ['rateLimits'],
  })

  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  const text = await textOf(ui)
  expect(text).toContain('spend  ██░░░░░░░░░░░░░░░░░░  12%')
  expect(text).not.toContain('(API est)')
  expect(text).toContain('~$1.23')
})

test('the limit bars leave when the windows leave', async ($, on) => {
  await oneTurn($, on)
  const measure = (rateLimits: { kind: string; percentUsed: number }[]) =>
    $.session.measure({
      context: { tokens: 42_000, window: 200_000, percent: 21 },
      rateLimits,
      changed: ['rateLimits'],
    })
  await measure([{ kind: 'five_hour', percentUsed: 34.5 }])
  let ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await textOf(ui)).toContain('session  ███████░░░░░░░░░░░░░  35%')
  expect(await textOf(ui)).toContain('(API est)')
  await ui.unmount()

  await measure([])
  ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  const text = await textOf(ui)
  expect(text).not.toContain('session ')
  expect(text).not.toContain('(API est)')
})

test('/clear starts the cache, the fill and the call counts over', async ($, on) => {
  await oneTurn($, on)
  await $.tool.call({ tool: 'mcp__claude_ai_Gmail__search', q: 'x' } as never)
  await measureCache($, { isWarm: true, expiresAt: 1_000_000 + 60_000, ttl: '5m', recacheTokens: 42_000 })
  await $.session.end({ reason: 'clear', sessionId: 's1', resume: { id: 's1' } })

  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  const text = await textOf(ui)
  expect(text).toContain('cache  ○ empty')
  expect(text).toContain('ctx    ░░░░░░░░░░░░░░░░░░░░   0%  0/200k')
  expect(text).toContain('last   —')
  expect(text).toContain('○ Gmail')
  expect(text).toContain('effort high')
})

// A measurement of the context fill alone.
const fill = ($: Engine, percent: number) =>
  $.session.measure({
    context: { tokens: percent * 2000, window: 200_000, percent },
    rateLimits: [],
    changed: ['context'],
  })

test('crossing a context threshold toasts once and offers to compact', async ($, on) => {
  await oneTurn($, on)
  expect(engine.toasts).toEqual([])

  await fill($, 52)
  expect(engine.toasts).toEqual(['Context window at 52%: press Compact in the meter, or run /compact'])
  let ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  let text = await textOf(ui)
  expect(text).toContain('⚠ context 52%')
  expect(text).toContain('compact now?')
  await ui.press({ key: 'later' })
  expect(await textOf(ui)).not.toContain('compact now?')
  await ui.unmount()

  // Still in the same band: no second prompt.
  await fill($, 60)
  ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await textOf(ui)).not.toContain('compact now?')
  expect(engine.toasts.length).toBe(1)
  await ui.unmount()

  // The next threshold: prompted again.
  await fill($, 76)
  ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await textOf(ui)).toContain('⚠ context 76%')
  expect(engine.toasts.length).toBe(2)
})

test('Compact runs the compaction and the thresholds re-arm once the fill drops', async ($, on) => {
  await oneTurn($, on)
  await fill($, 30)

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...BAND, surface })
    expect(await textOf(ui)).toContain('compact now?')
    await ui.unmount()
  }
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  await ui.press({ key: 'compact' })
  expect(engine.compactions).toBe(1)
  expect(await textOf(ui)).not.toContain('compact now?')
  await ui.unmount()

  await fill($, 8)
  await fill($, 27)
  const again = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await textOf(again)).toContain('⚠ context 27%')
  expect(engine.toasts.length).toBe(2)
})

test('the pane carries the compact row too', async ($, on) => {
  await oneTurn($, on)
  await fill($, 80)
  const ui = await $.ui.mount({ ...PANE, surface: 'vscode' })
  expect(await textOf(ui)).toContain('⚠ context 80%')
  await ui.press({ key: 'compact' })
  expect(engine.compactions).toBe(1)
})

test('contextAlerts off: no toast and no row', { options: { contextAlerts: false } }, async ($, on) => {
  await oneTurn($, on)
  await fill($, 90)
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await textOf(ui)).not.toContain('compact now?')
  expect(engine.toasts).toEqual([])
})

test('/meter alert <percent> simulates a fill and the next measurement corrects it', async ($, on) => {
  await oneTurn($, on)
  const ran = await $.command.run({ command: 'meter', args: 'alert 25' } as never)
  expect(JSON.stringify(ran)).toContain('Pretending the context window is at 25%')
  expect(engine.opened).toEqual([])
  expect(engine.toasts.length).toBe(1)

  let ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  let text = await textOf(ui)
  expect(text).toContain('⚠ context 25%')
  expect(text).toContain('  25%  50k/200k')
  await ui.unmount()

  await fill($, 20)
  ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  text = await textOf(ui)
  expect(text).not.toContain('compact now?')
  expect(text).toContain('  20%  40k/200k')
})
