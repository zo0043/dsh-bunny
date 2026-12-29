/**
 * Keyless scripted Mock LLM Cordis plugin for Layer 2 `dsh --profile headless --patch` E2E tests.
 *
 * Zero external package imports: works identically under built `lib/bin.js` and `tsx/esm`.
 * Registers provider `mock` with model `mock` and a configurable `contextWindow`.
 *
 * Environment variables:
 * - `DSH_BUNNY_E2E_SCRIPT`: path to a JSON script file controlling multi-step responses, tool calls,
 *   routed verifier/subagent responses, and error simulation.
 * - `DSH_BUNNY_E2E_CONTEXT_WINDOW`: integer token context window (overrides script/config; default 10000).
 * - `DSH_BUNNY_E2E_DEFAULT_MAX_TOKENS`: optional integer default max output tokens.
 * - `DSH_BUNNY_E2E_REQUEST_LOG`: optional file path to append NDJSON request records for assertions.
 */

import { appendFileSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname } from 'node:path'

export const name = 'scripted-mock-llm'
export const inject = ['llm']

const MOCK_PROVIDER = 'mock'
const MOCK_MODEL = 'mock'
const DEFAULT_CONTEXT_WINDOW = 10_000
const DEFAULT_REPLY = 'Mock model reply.'

/**
 * Parse a positive integer from an env/config value.
 * @param {unknown} value
 * @returns {number | undefined}
 */
function parsePositiveInt(value) {
  if (typeof value === 'number' && Number.isInteger(value) && value > 0) return value
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number.parseInt(value.trim(), 10)
    if (Number.isInteger(parsed) && parsed > 0) return parsed
  }
  return undefined
}

/**
 * Extract plain text from a RequestMessage's content blocks (or string).
 * @param {unknown} content
 * @returns {string}
 */
function extractContentText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((block) => {
      if (block && typeof block === 'object' && typeof block.text === 'string') return block.text
      return ''
    })
    .filter(Boolean)
    .join('\n')
}

/**
 * Extract combined system prompt text from GenerateOptions (`options.system` plus leading system messages).
 * @param {Record<string, unknown>} options
 * @returns {string}
 */
function extractSystemText(options) {
  const parts = []
  if (typeof options.system === 'string' && options.system.length > 0) {
    parts.push(options.system)
  }
  const messages = Array.isArray(options.messages) ? options.messages : []
  for (const msg of messages) {
    if (msg && typeof msg === 'object' && (msg.role === 'system' || msg.role === 'developer')) {
      const text = extractContentText(msg.content)
      if (text) parts.push(text)
    }
  }
  return parts.join('\n')
}

/**
 * Case-insensitive substring check.
 * @param {string} haystack
 * @param {string} needle
 * @returns {boolean}
 */
function includesIgnoreCase(haystack, needle) {
  return haystack.toLowerCase().includes(needle.toLowerCase())
}

/**
 * Check whether an incoming LLM request matches a scripted route rule.
 * @param {Record<string, unknown> | undefined} match
 * @param {Record<string, unknown>} options
 * @returns {boolean}
 */
function matchesRoute(match, options) {
  if (!match || typeof match !== 'object') return false
  if (typeof options.purpose === 'string' && options.purpose.length > 0) {
    if (typeof match.purpose !== 'string' && match.allowAuxiliary !== true) return false
  }
  if (typeof match.purpose === 'string' && options.purpose !== match.purpose) return false
  const messages = Array.isArray(options.messages) ? options.messages : []
  const systemText = extractSystemText(options)
  const allTexts = messages.map((m) => extractContentText(m?.content))
  const userTexts = messages.filter((m) => m?.role === 'user').map((m) => extractContentText(m?.content))
  const lastMsg = messages.at(-1)
  const lastText = lastMsg ? extractContentText(lastMsg.content) : ''
  const toolNames = new Set(
    Array.isArray(options.tools)
      ? options.tools.map((t) => (t && typeof t === 'object' && typeof t.name === 'string' ? t.name : '')).filter(Boolean)
      : [],
  )

  if (typeof match.purpose === 'string' && options.purpose !== match.purpose) return false
  if (typeof match.systemIncludes === 'string' && !includesIgnoreCase(systemText, match.systemIncludes)) return false
  if (typeof match.userIncludes === 'string' && !userTexts.some((t) => includesIgnoreCase(t, match.userIncludes))) return false
  if (typeof match.lastMessageIncludes === 'string' && !includesIgnoreCase(lastText, match.lastMessageIncludes)) return false
  if (typeof match.anyMessageIncludes === 'string' && !allTexts.some((t) => includesIgnoreCase(t, match.anyMessageIncludes))) return false
  if (typeof match.lastRole === 'string' && lastMsg?.role !== match.lastRole) return false
  if (typeof match.hasTool === 'string' && !toolNames.has(match.hasTool)) return false
  if (typeof match.lacksTool === 'string' && toolNames.has(match.lacksTool)) return false
  if (Array.isArray(match.hasTools) && !match.hasTools.every((t) => toolNames.has(t))) return false
  if (Array.isArray(match.lacksTools) && !match.lacksTools.every((t) => !toolNames.has(t))) return false
  return true
}

/**
 * Wait `ms` milliseconds while honoring an optional AbortSignal.
 * @param {number} ms
 * @param {AbortSignal | undefined} signal
 * @returns {Promise<void>}
 */
function sleepWithAbort(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error('Aborted'))
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal?.reason ?? new Error('Aborted'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * Load script JSON from file if configured.
 * @param {string | undefined} scriptPath
 * @returns {Record<string, unknown>}
 */
function loadScript(scriptPath) {
  if (!scriptPath) return {}
  const raw = readFileSync(scriptPath, 'utf8')
  const parsed = JSON.parse(raw)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`scripted-mock-llm: script at "${scriptPath}" must be a JSON object`)
  }
  return parsed
}

/**
 * Interpolate lightweight placeholders such as `{{lastToolText}}` in scripted text replies.
 * @param {string} template
 * @param {Record<string, unknown>} options
 * @returns {string}
 */
function interpolateText(template, options) {
  if (!template.includes('{{')) return template
  const messages = Array.isArray(options.messages) ? options.messages : []
  const lastTool = [...messages].reverse().find((m) => m?.role === 'tool')
  const lastToolText = lastTool ? extractContentText(lastTool.content).trim() : ''
  const lastUser = [...messages].reverse().find((m) => m?.role === 'user')
  const lastUserText = lastUser ? extractContentText(lastUser.content).trim() : ''
  const lastArtifactMatch = lastToolText.match(/\bart_[a-f0-9]+\b/)
  const lastArtifactId = lastArtifactMatch ? lastArtifactMatch[0] : ''
  return template
    .replaceAll('{{lastToolText}}', lastToolText)
    .replaceAll('{{lastUserText}}', lastUserText)
    .replaceAll('{{lastArtifactId}}', lastArtifactId)
}

/**
 * Recursively interpolate template placeholders in scripted tool call arguments.
 * @param {unknown} value
 * @param {Record<string, unknown>} options
 * @returns {unknown}
 */
function interpolateValue(value, options) {
  if (typeof value === 'string') return interpolateText(value, options)
  if (Array.isArray(value)) return value.map((item) => interpolateValue(item, options))
  if (value && typeof value === 'object') {
    /** @type {Record<string, unknown>} */
    const out = {}
    for (const [k, v] of Object.entries(value)) {
      out[k] = interpolateValue(v, options)
    }
    return out
  }
  return value
}

class ScriptedMockAdapter {
  /**
   * @param {{ script: Record<string, unknown>, contextWindow: number, defaultMaxTokens?: number, defaultReply: string, requestLogPath?: string }} opts
   */
  constructor(opts) {
    this.script = opts.script
    this.contextWindow = opts.contextWindow
    this.defaultMaxTokens = opts.defaultMaxTokens
    this.defaultReply = opts.defaultReply
    this.requestLogPath = opts.requestLogPath
    this.callCount = 0
    this.mainCursor = 0
    /** @type {Map<string, number>} */
    this.routeCursors = new Map()
  }

  providerInfo(provider) {
    return { id: provider, name: 'Scripted Mock' }
  }

  providerRetryPolicy(_provider) {
    return undefined
  }

  imageRequestPricing(_provider, _model) {
    return undefined
  }

  imageRequestTarget(_provider, _model, image) {
    return {
      width: image.width,
      height: image.height,
      maxImageBytes: image.bytes,
      imageTargetBytes: image.bytes,
    }
  }

  listModels(provider) {
    return Promise.resolve([
      {
        provider,
        id: MOCK_MODEL,
        name: 'Scripted Mock Model',
        inputModalities: ['text'],
      },
    ])
  }

  resolveModel(provider, model, _signal) {
    /** @type {Record<string, unknown>} */
    const info = {
      provider,
      id: model,
      name: 'Scripted Mock Model',
      context: { contextWindow: this.contextWindow },
      inputModalities: ['text'],
    }
    if (this.defaultMaxTokens !== undefined) {
      info.defaultMaxTokens = this.defaultMaxTokens
    }
    return Promise.resolve(info)
  }

  async prepareCall(provider, model, signal) {
    return {
      model: await this.resolveModel(provider, model, signal),
      stream: (options) => this.stream(options),
    }
  }

  /**
   * Select the next scripted step for `options`.
   * @param {Record<string, unknown>} options
   * @returns {{ routeName: string, stepIndex: number, step: Record<string, unknown> }}
   */
  selectStep(options) {
    const routes = Array.isArray(this.script.routes) ? this.script.routes : []
    for (let i = 0; i < routes.length; i += 1) {
      const route = routes[i]
      if (!route || typeof route !== 'object') continue
      if (!matchesRoute(route.match, options)) continue
      const routeName = typeof route.name === 'string' && route.name ? route.name : `route-${i}`
      const cursorKey = route.perSession ? `${routeName}::${String(options.sessionId ?? 'anon')}` : routeName
      const steps = Array.isArray(route.steps) ? route.steps : []
      const cursor = this.routeCursors.get(cursorKey) ?? 0
      this.routeCursors.set(cursorKey, cursor + 1)
      if (cursor < steps.length) {
        return { routeName, stepIndex: cursor, step: steps[cursor] }
      }
      if (route.repeatLast && steps.length > 0) {
        return { routeName, stepIndex: steps.length - 1, step: steps[steps.length - 1] }
      }
      if (route.fallback && typeof route.fallback === 'object') {
        return { routeName, stepIndex: cursor, step: route.fallback }
      }
      return { routeName, stepIndex: cursor, step: { text: this.defaultReply } }
    }

    // Background auxiliary calls (e.g. session-title) carry `options.purpose`.
    // Never let an unmatched auxiliary call steal a step from the main agent script.
    if (typeof options.purpose === 'string' && options.purpose.length > 0) {
      const auxReply = typeof this.script.auxiliaryReply === 'string' && this.script.auxiliaryReply.length > 0
        ? this.script.auxiliaryReply
        : 'Mock auxiliary reply.'
      return {
        routeName: `auxiliary:${options.purpose}`,
        stepIndex: 0,
        step: { text: auxReply, usage: { inputTokens: 4, outputTokens: 2 } },
      }
    }

    const steps = Array.isArray(this.script.steps) ? this.script.steps : []
    const cursor = this.mainCursor
    this.mainCursor += 1
    if (cursor < steps.length) {
      return { routeName: 'default', stepIndex: cursor, step: steps[cursor] }
    }
    if (this.script.repeatLast && steps.length > 0) {
      return { routeName: 'default', stepIndex: steps.length - 1, step: steps[steps.length - 1] }
    }
    return { routeName: 'default', stepIndex: cursor, step: { text: this.defaultReply } }
  }

  /**
   * Append a diagnostic record if request logging is enabled.
   * @param {number} callIndex
   * @param {string} routeName
   * @param {number} stepIndex
   * @param {Record<string, unknown>} options
   */
  recordRequest(callIndex, routeName, stepIndex, options) {
    if (!this.requestLogPath) return
    const messages = Array.isArray(options.messages) ? options.messages : []
    const lastMsg = messages.at(-1)
    const combinedMessagesText = messages
      .map((m) => `[${String(m?.role ?? 'unknown')}] ${extractContentText(m?.content)}`)
      .join('\n---\n')
      .slice(0, 32_768)
    const entry = {
      callIndex,
      route: routeName,
      stepIndex,
      sessionId: options.sessionId ?? null,
      provider: options.provider,
      model: options.model,
      purpose: options.purpose ?? null,
      toolNames: Array.isArray(options.tools) ? options.tools.map((t) => t?.name).filter(Boolean) : [],
      messageCount: messages.length,
      lastRole: lastMsg?.role ?? null,
      systemText: extractSystemText(options),
      lastMessageText: lastMsg ? extractContentText(lastMsg.content) : '',
      combinedMessagesText,
    }
    mkdirSync(dirname(this.requestLogPath), { recursive: true })
    appendFileSync(this.requestLogPath, `${JSON.stringify(entry)}\n`, 'utf8')
  }

  /**
   * @param {Record<string, unknown>} options
   */
  async * stream(options) {
    options.signal?.throwIfAborted()
    const callIndex = this.callCount
    this.callCount += 1

    const { routeName, stepIndex, step } = this.selectStep(options)
    this.recordRequest(callIndex, routeName, stepIndex, options)

    if (typeof step.delayMs === 'number' && step.delayMs > 0) {
      await sleepWithAbort(step.delayMs, options.signal)
    }

    if (step.error && typeof step.error === 'object') {
      if (step.usage && typeof step.usage === 'object') {
        yield { type: 'usage', usage: step.usage }
      }
      const failure = {
        code: typeof step.error.code === 'string' && step.error.code ? step.error.code : 'SERVER',
        message: typeof step.error.message === 'string' && step.error.message ? step.error.message : 'Scripted mock error',
        ...(typeof step.error.status === 'number' ? { status: step.error.status } : {}),
        ...(typeof step.error.providerRetryAfterMs === 'number' ? { providerRetryAfterMs: step.error.providerRetryAfterMs } : {}),
        ...(typeof step.error.requestId === 'string' ? { requestId: step.error.requestId } : {}),
        ...(typeof step.error.traceId === 'string' ? { traceId: step.error.traceId } : {}),
      }
      yield { type: 'finish', reason: { kind: 'error', failure } }
      return
    }

    if (step.aborted && typeof step.aborted === 'object') {
      const failure = {
        code: typeof step.aborted.code === 'string' && step.aborted.code ? step.aborted.code : 'ABORTED',
        message: typeof step.aborted.message === 'string' && step.aborted.message ? step.aborted.message : 'Scripted mock abort',
      }
      yield { type: 'finish', reason: { kind: 'aborted', failure } }
      return
    }

    let blockIndex = 0

    if (typeof step.reasoning === 'string' && step.reasoning.length > 0) {
      const reasoning = interpolateText(step.reasoning, options)
      yield { type: 'block-start', index: blockIndex, blockType: 'reasoning' }
      yield { type: 'reasoning-delta', index: blockIndex, text: reasoning }
      yield { type: 'block-end', index: blockIndex, block: { type: 'reasoning', text: reasoning } }
      blockIndex += 1
    }

    const rawText = step.json !== undefined
      ? JSON.stringify(step.json)
      : (typeof step.text === 'string' ? step.text : undefined)

    if (typeof rawText === 'string' && rawText.length > 0) {
      const text = interpolateText(rawText, options)
      yield { type: 'block-start', index: blockIndex, blockType: 'text' }
      yield { type: 'text-delta', index: blockIndex, text }
      yield { type: 'block-end', index: blockIndex, block: { type: 'text', text } }
      blockIndex += 1
    }

    const toolCalls = Array.isArray(step.toolCalls) ? step.toolCalls : []
    for (let j = 0; j < toolCalls.length; j += 1) {
      const call = toolCalls[j]
      if (!call || typeof call !== 'object' || typeof call.name !== 'string') continue
      const callId = typeof call.id === 'string' && call.id ? call.id : `mock-call-${callIndex}-${j}`
      const serializedArgs = typeof call.arguments === 'string'
        ? interpolateText(call.arguments, options)
        : JSON.stringify(interpolateValue(call.arguments ?? {}, options))
      yield { type: 'block-start', index: blockIndex, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index: blockIndex, id: callId, name: call.name, argumentsDelta: serializedArgs }
      yield { type: 'block-end', index: blockIndex, block: { type: 'tool-call', id: callId, name: call.name, arguments: serializedArgs } }
      blockIndex += 1
    }

    // If the step emitted no content blocks at all, emit default text so the turn produces a valid assistant message.
    if (blockIndex === 0) {
      const fallback = this.defaultReply
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: fallback }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: fallback } }
    }

    const usage = step.usage && typeof step.usage === 'object'
      ? step.usage
      : { inputTokens: 10, outputTokens: 5 }
    yield { type: 'usage', usage }

    const finishKind = typeof step.finishReason === 'string'
      ? step.finishReason
      : (toolCalls.length > 0 ? 'tool-calls' : 'stop')

    if (finishKind === 'max-tokens') {
      yield {
        type: 'finish',
        reason: {
          kind: 'max-tokens',
          ...(typeof step.maxTokens === 'number' ? { maxTokens: step.maxTokens } : {}),
        },
      }
    } else if (finishKind === 'tool-calls') {
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
    } else {
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
}

/**
 * Cordis plugin entry point.
 * @param {Record<string, any>} ctx
 * @param {Record<string, any>} [config]
 */
export function apply(ctx, config = {}) {
  const scriptPath = process.env.DSH_BUNNY_E2E_SCRIPT || (typeof config.scriptPath === 'string' ? config.scriptPath : undefined)
  const script = loadScript(scriptPath)

  const contextWindow = parsePositiveInt(process.env.DSH_BUNNY_E2E_CONTEXT_WINDOW)
    ?? parsePositiveInt(script.contextWindow)
    ?? parsePositiveInt(config.contextWindow)
    ?? DEFAULT_CONTEXT_WINDOW

  const defaultMaxTokens = parsePositiveInt(process.env.DSH_BUNNY_E2E_DEFAULT_MAX_TOKENS)
    ?? parsePositiveInt(script.defaultMaxTokens)
    ?? parsePositiveInt(config.defaultMaxTokens)

  const defaultReply = typeof script.defaultReply === 'string' && script.defaultReply.length > 0
    ? script.defaultReply
    : (typeof config.reply === 'string' && config.reply.length > 0 ? config.reply : DEFAULT_REPLY)

  const requestLogPath = process.env.DSH_BUNNY_E2E_REQUEST_LOG
    || (typeof script.logFile === 'string' && script.logFile.length > 0 ? script.logFile : undefined)

  const adapter = new ScriptedMockAdapter({
    script,
    contextWindow,
    defaultMaxTokens,
    defaultReply,
    requestLogPath,
  })

  ctx.llm.registerAdapter([MOCK_PROVIDER], adapter)
}
