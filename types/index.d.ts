export type Meter = {
  model: string | null
  /** Reasoning effort of the last main-loop request (`high`, or a token budget); null before one. */
  effort: string | null
  contextTokens: number | null
  contextWindow: number | null
  contextPercent: number | null
  costUsd: number | null
  isSubscription: boolean
  lastResponseAt: number | null
  /** Rate-limit windows (`five_hour`, `seven_day`, ...); empty off a subscription. */
  limits: { kind: string; percentUsed: number; resetsAt?: string }[]
  lastTurn: {
    input: number
    cacheRead: number
    cacheWrite: number
    output: number
  } | null
  /** What the last main-loop turn added to `costUsd`, its subagents' requests included; null where not known. */
  lastTurnCostUsd: number | null
}

/** The main conversation's prompt cache, as the engine last reported it. */
export type CacheReading = {
  /** Milliseconds since the epoch; null when nothing is cached. */
  expiresAt: number | null
  ttl: '5m' | '1h'
  /** Tokens the next request writes again if the cache is cold; null where not known. */
  recacheTokens: number | null
}

/** The context-fill prompt: `pending` is the threshold whose "compact?" row shows, `reached` the highest announced at the current fill. */
export type ContextAlert = {
  pending: number | null
  reached: number
}

export type McpUsage = {
  /** Connected MCP servers, by the name their tools carry (`claude_ai_Gmail`). */
  servers: string[]
  /** MCP tool calls made this session, per server. */
  calls: Record<string, number>
}

declare module 'claude-code' {
  interface PluginState {
    'usage-meter': {
      meter: Meter
      now: number
      cache: CacheReading | null
      mcp: McpUsage
      working: boolean
      paneAsked: boolean
      alert: ContextAlert
    }
  }
}
