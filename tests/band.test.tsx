import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On, RenderSurface } from 'claude-code'

const BAND = {
  plugin: 'usage-meter',
  component: 'AbovePrompt',
  props: {
    hasSurvey: false,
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
const engine = { opened: [] as string[], closed: [] as string[], surfaces: ['terminal'] as RenderSurface[] }

// Stands in for the engine: a session on Opus 5.5 with a 200k window, then one turn.
// `below` is what draws beneath the meter in the band (a survey, another mod's band).
// `setup` registers a test's own hooks beneath the plugin, before the engine is first called.
async function oneTurn($: Engine, on: On, below?: string, setup?: (on: On) => void) {
  const clock = mock.clock(on, { now: 1_000_000 })
  setup?.(on)
  on('ui.render', { component: 'AbovePrompt' }, ($, e) => {
    const { Box, Text } = $.ui.resolve(e)
    return below === undefined ? <Box key="below" /> : <Text key="below">{below}</Text>
  })
  on('session.model', async () => ({ value: 'Opus 5.5' }))
  on('session.usage', async () => ({
    value: { startedAt: 0, context: { window: 200_000 }, rateLimits: [], cost: { usd: 0 } },
  }))
  on('tool.list', async () => ({
    value: [
      { name: 'Read', description: 'Reads a file.', mcp: false },
      { name: 'mcp__claude_ai_Gmail__create_draft', description: 'Drafts.', mcp: true },
      { name: 'mcp__claude_ai_Gmail__search', description: 'Searches.', mcp: true },
      { name: 'mcp__claude-in-chrome__navigate', description: 'Navigates.', mcp: true },
    ],
  }))
  on('tool.call', async () => ({ result: 'ok', text: 'ok' }))
  on('session.start', async (_$, e) => ({ cwd: e.cwd }))
  on('session.end', async (_$, e) => ({ sessionId: e.sessionId }))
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

const textOf = async (ui: { findAll: (q: { type: string }) => Promise<{ text: string }[]> }) =>
  (await ui.findAll({ type: 'Text' })).map(t => t.text).join('')

test('shows model, context, cost and a hot cache on every surface', async ($, on) => {
  const clock = await oneTurn($, on)
  await clock.advance(60_000)

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...BAND, surface })
    const text = await textOf(ui)
    expect(text).toContain('Opus 5.5 · effort high')
    expect(text).toContain('42k/200k (21%)')
    expect(text).toContain('~$1.23')
    expect(text).toContain('cache ● hot 4:00')
    expect(text).toContain('90% cached')
    await ui.unmount()
  }
})

test('the cache goes cold after the 5m TTL', async ($, on) => {
  const clock = await oneTurn($, on)
  await clock.advance(6 * 60_000)

  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await textOf(ui)).toContain('cold')
})

test('a 1h TTL keeps it warm past 5 minutes', { options: { cacheTtl: '1h' } }, async ($, on) => {
  const clock = await oneTurn($, on)
  await clock.advance(40 * 60_000)

  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await textOf(ui)).toContain('cache ◐ warm 20:00')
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

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...BAND, surface })
    const text = await textOf(ui)
    expect(text).toContain('session ███░░░░░░░ 35% · resets in 2h 10m')
    expect(text).toContain('week █████████░ 85% · resets in 3d 4h')
    expect(text).toContain('(API est)')
    await ui.unmount()
  }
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
    expect(text).toContain('42k/200k (21%)')
    expect(text).toContain('cache ● hot 5:00')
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
  expect(await textOf(ui)).toContain('cache ● live')
})

test("a subagent's turn does not leave the pane live", async ($, on) => {
  await oneTurn($, on)
  await $.turn.start({ text: 'child', turnId: 't3', agentId: 'sub-1' } as never)
  const ui = await $.ui.mount({ ...PANE, surface: 'vscode' })
  expect(await textOf(ui)).not.toContain('live')
  expect(await textOf(ui)).toContain('cache ● hot')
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

test("a gateway's spend limit alone is not a subscription", async ($, on) => {
  await oneTurn($, on)
  await $.session.measure({
    context: { tokens: 42_000, window: 200_000, percent: 21 },
    rateLimits: [{ kind: 'spend_limit', percentUsed: 12 }],
    changed: ['rateLimits'],
  })

  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  const text = await textOf(ui)
  expect(text).toContain('spend █░░░░░░░░░ 12%')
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
  expect(await textOf(ui)).toContain('session ███░░░░░░░ 35%')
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
  await $.session.end({ reason: 'clear', sessionId: 's1', resume: { id: 's1' } })

  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  const text = await textOf(ui)
  expect(text).toContain('cache ○ empty')
  expect(text).toContain('0/200k')
  expect(text).toContain('○ Gmail')
  expect(text).toContain('effort high')
})
