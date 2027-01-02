/**
 * Step 2: Independent Read-Only Verifier runners (`ephemeral-agent` and
 * `subagent-caller`) with strict tool restriction, recursion protection, and
 * guaranteed resource disposal.
 *
 * @module @dsh-bunny/verifier/runner
 */

import { randomUUID } from 'node:crypto'
import { MUTATING_TOOLS } from './changes.js'
import type {
  DshAgent,
  DshAgentOptions,
  DshContentBlock,
  DshLogger,
  DshRuntimeContext,
  DshSession,
  DshSubagentRuntime,
  DshUserMessage,
  ResolvedConfig,
  VerificationVerdict,
} from './types.js'
import { parseVerificationVerdict } from './verdict.js'

/**
 * Delegation and recursive verification tools that MUST NEVER be exposed to
 * an isolated Verifier agent, even if listed in `readOnlyTools`.
 */
export const DELEGATION_DENY_TOOLS: readonly string[] = Object.freeze([
  'subagent',
  'subagent_fork',
  'delegate',
  'spawn_agent',
  'hive_split_work',
  'hive_think_independently',
  'hive_seat_approve',
  'bunny_verify_now',
])

const DELEGATION_DENY_SET = new Set<string>(DELEGATION_DENY_TOOLS)
const RESERVED_TOOL_NAME = 'run_code'

/** Mutating and shell tools that MUST NEVER be exposed to a read-only Verifier. */
export const READ_ONLY_DENY_SET: ReadonlySet<string> = new Set<string>([
  'bash',
  'shell',
  'exec',
  'write',
  'edit',
  'multi_edit',
  'patch',
  'rm',
  'mv',
  'cp',
  'delete',
  'create_file',
  'write_file',
  'edit_file',
  RESERVED_TOOL_NAME,
  ...MUTATING_TOOLS,
  ...DELEGATION_DENY_TOOLS,
])

/** Build a `UserMessage` authored by `bunny-verifier`. */
export function createVerifierUserMessage(text: string): DshUserMessage {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'bunny-verifier' },
  }
}

/** Sanitize `readOnlyTools` by removing mutating, shell, delegation, and reserved tools. */
export function sanitizeReadOnlyTools(readOnlyTools: readonly string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const name of readOnlyTools) {
    const trimmed = name.trim()
    if (trimmed.length === 0 || READ_ONLY_DENY_SET.has(trimmed)) {
      continue
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed)
      out.push(trimmed)
    }
  }
  return out
}

/**
 * Strictly lock a Verifier agent's scoped `ctx.tools` to read-only tools only.
 *
 * - Calls `childCtx.tools.restrict({ allow })` (intersected with inherited
 *   registered tools when present so real DSH `ToolsService.restrict` never
 *   rejects an optional unregistered tool name such as `ls`).
 * - Installs a monotonic `childCtx.tools.guard(...)` backstop rejecting any
 *   non-allowlisted or delegation tool even if registered dynamically later.
 */
export function applyReadOnlyRestriction(
  childCtx: DshRuntimeContext | undefined,
  readOnlyTools: readonly string[],
  logger?: DshLogger,
): void {
  if (!childCtx?.tools) return

  const sanitizedAllow = sanitizeReadOnlyTools(readOnlyTools)
  const allowedSet = new Set(sanitizedAllow)

  let effectiveAllow = sanitizedAllow
  if (typeof childCtx.tools.getAll === 'function') {
    try {
      const inherited = childCtx.tools.getAll()
      if (inherited.length > 0) {
        const knownNames = new Set(inherited.map(t => t.name))
        effectiveAllow = sanitizedAllow.filter(name => knownNames.has(name))
      }
    } catch {
      // If root tool registry isn't ready during setup, fall back to sanitizedAllow.
    }
  }

  if (typeof childCtx.tools.restrict === 'function') {
    try {
      childCtx.tools.restrict({ allow: effectiveAllow })
    } catch (error: unknown) {
      logger?.warn?.(
        `bunny-verifier: tools.restrict({ allow }) failed (${String(error)}); falling back to empty allowlist`,
      )
      try {
        childCtx.tools.restrict({ allow: [] })
      } catch {
        // Guard backstop below still enforces read-only execution.
      }
    }
  }

  if (typeof childCtx.tools.guard === 'function') {
    childCtx.tools.guard((exec) => {
      if (DELEGATION_DENY_SET.has(exec.name)) {
        return {
          reason: `bunny-verifier: delegation/recursive tool "${exec.name}" is forbidden inside the isolated Verifier`,
          info: { name: 'VerifierToolDeniedError', code: 'VERIFIER_DELEGATION_FORBIDDEN' },
        }
      }
      if (!allowedSet.has(exec.name)) {
        return {
          reason: `bunny-verifier: tool "${exec.name}" is not in the Verifier read-only allowlist`,
          info: { name: 'VerifierToolDeniedError', code: 'VERIFIER_TOOL_NOT_ALLOWED' },
        }
      }
      return undefined
    })
  }
}

/** Extract concatenated text from content blocks. */
export function extractTextFromBlocks(blocks: readonly DshContentBlock[] | undefined): string {
  if (!blocks || blocks.length === 0) return ''
  const parts: string[] = []
  for (const block of blocks) {
    if (block.type === 'text' && typeof block.text === 'string' && block.text.length > 0) {
      parts.push(block.text)
    }
  }
  return parts.join('\n').trim()
}

/**
 * Extract the last non-empty assistant text response from a session, matching
 * DSH's canonical `finalAssistantOutput` rule.
 */
export function extractFinalAssistantText(session: DshSession | undefined): string {
  if (!session) return ''

  const events = session.ownEvents?.()
  if (events && events.length > 0) {
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const ev = events[i]
      if (ev?.type === 'assistant/message') {
        const msg = (ev.data as { message?: { content?: readonly DshContentBlock[] } })?.message
        const text = extractTextFromBlocks(msg?.content)
        if (text.length > 0) return text
      }
    }
  }

  const messages = session.deriveMessages?.()
  if (messages && messages.length > 0) {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const msg = messages[i]
      if (msg?.role === 'assistant') {
        const text = extractTextFromBlocks(msg.content)
        if (text.length > 0) return text
      }
    }
  }

  return ''
}

const INTERNAL_USER_MESSAGE_SOURCES = new Set<string>([
  'bunny-verifier',
  'bunny-steward',
  'bunny-state',
  'system',
  'compaction',
  'summary',
])

function extractUserMessagePayload(
  raw: Record<string, unknown> | undefined,
): { text: string; sourceKind: string | undefined } | undefined {
  if (!raw) return undefined
  const nested = raw.message
  const candidate = nested !== null && typeof nested === 'object' && !Array.isArray(nested)
    ? (nested as Record<string, unknown>)
    : raw

  const content = candidate.content
  let text = ''
  if (Array.isArray(content)) {
    text = extractTextFromBlocks(content as readonly DshContentBlock[])
  } else if (typeof content === 'string') {
    text = content.trim()
  }
  if (text.length === 0) return undefined

  const source = candidate.source
  const sourceKind = source !== null && typeof source === 'object'
    ? (typeof (source as { kind?: unknown }).kind === 'string'
        ? (source as { kind: string }).kind
        : undefined)
    : undefined

  return { text, sourceKind }
}

/**
 * Extract the original ground-truth user prompt from a session so blind
 * verification can anchor against the user's actual request instead of the
 * Lead agent's self-assertion prose.
 *
 * Prefers the earliest non-empty `user/message` whose `source.kind` is not an
 * internal steering/system source (`bunny-verifier`, `bunny-steward`, etc.),
 * falling back to the earliest non-empty user message if all are internal.
 */
export function extractInitialUserPrompt(session: DshSession | undefined): string {
  if (!session) return ''

  let fallbackText = ''

  const events = session.ownEvents?.()
  if (events && events.length > 0) {
    for (const ev of events) {
      if (ev?.type !== 'user/message') continue
      const parsed = extractUserMessagePayload(ev.data)
      if (!parsed) continue
      if (fallbackText.length === 0) fallbackText = parsed.text
      if (!parsed.sourceKind || !INTERNAL_USER_MESSAGE_SOURCES.has(parsed.sourceKind)) {
        return parsed.text
      }
    }
    if (fallbackText.length > 0) return fallbackText
  }

  const messages = session.deriveMessages?.()
  if (messages && messages.length > 0) {
    for (const msg of messages) {
      if (msg?.role !== 'user') continue
      const parsed = extractUserMessagePayload(msg as unknown as Record<string, unknown>)
      if (!parsed) continue
      if (fallbackText.length === 0) fallbackText = parsed.text
      if (!parsed.sourceKind || !INTERNAL_USER_MESSAGE_SOURCES.has(parsed.sourceKind)) {
        return parsed.text
      }
    }
    if (fallbackText.length > 0) return fallbackText
  }

  return ''
}

function buildVerifierAgentOptions(parent: DshAgent, config: ResolvedConfig): DshAgentOptions {
  const parentSelection = parent.model?.current?.()
  const provider = config.verifierProvider ?? parentSelection?.provider ?? parent.options?.provider
  const model = config.verifierModel ?? parentSelection?.model ?? parent.options?.model
  return {
    ...(provider !== undefined ? { provider } : {}),
    ...(model !== undefined ? { model } : {}),
    subagentDepth: 1,
  }
}

function createAbortError(reason?: unknown): Error {
  if (reason instanceof Error) return reason
  const err = new Error(typeof reason === 'string' && reason.length > 0 ? reason : 'Verification aborted')
  err.name = 'AbortError'
  return err
}

async function awaitIdleOnce(agent: DshAgent, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    agent.cancel?.('aborted')
    throw createAbortError(signal.reason)
  }

  const idlePromise = agent.whenIdle ? agent.whenIdle() : Promise.resolve()
  if (!signal) {
    await idlePromise
    return
  }

  await new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      agent.cancel?.('aborted')
      reject(createAbortError(signal.reason))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    idlePromise.then(
      () => {
        signal.removeEventListener('abort', onAbort)
        resolve()
      },
      (err: unknown) => {
        signal.removeEventListener('abort', onAbort)
        reject(err)
      },
    )
  })
}

async function waitForAgentIdle(agent: DshAgent, signal?: AbortSignal): Promise<void> {
  // Yield a microtask so asynchronous followup()/steer() loops can transition
  // the agent out of its pre-start idle state before we inspect whenIdle().
  await Promise.resolve()
  await awaitIdleOnce(agent, signal)

  // If whenIdle() resolved immediately before any assistant output landed, yield
  // one macrotask and re-await whenIdle() once in case the loop started on next tick.
  if (typeof agent.whenIdle === 'function' && extractFinalAssistantText(agent.session).length === 0) {
    await new Promise<void>(resolve => setTimeout(resolve, 0))
    await awaitIdleOnce(agent, signal)
  }
}

function extractPromptReturnText(value: unknown): string | undefined {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) {
    const text = extractTextFromBlocks(value as readonly DshContentBlock[])
    return text.length > 0 ? text : undefined
  }
  if (value !== null && typeof value === 'object') {
    const obj = value as { text?: unknown; content?: unknown; output?: unknown }
    if (typeof obj.text === 'string') return obj.text
    if (Array.isArray(obj.content)) {
      const text = extractTextFromBlocks(obj.content as readonly DshContentBlock[])
      if (text.length > 0) return text
    }
    if (Array.isArray(obj.output)) {
      const text = extractTextFromBlocks(obj.output as readonly DshContentBlock[])
      if (text.length > 0) return text
    }
  }
  return undefined
}

export interface VerifierRunnerDeps {
  readonly ctx: DshRuntimeContext
  readonly activeVerifierSessions: Set<string>
  readonly pendingSubagentRestrictions: Map<string, readonly string[]>
}

export interface RunVerifierInput {
  readonly agent: DshAgent
  readonly turn: number
  readonly promptText: string
  readonly config: ResolvedConfig
  readonly signal?: AbortSignal
}

/**
 * Default isolation mode: create an anonymous ephemeral agent via
 * `ctx.agents.create(...)` with no `subagent/catalog` pollution, lock its tools
 * to `readOnlyTools`, collect its JSON verdict, and unconditionally dispose it.
 */
export async function runEphemeralVerifier(
  deps: VerifierRunnerDeps,
  input: RunVerifierInput,
): Promise<VerificationVerdict> {
  const { ctx, activeVerifierSessions } = deps
  const { agent, promptText, config, signal } = input

  signal?.throwIfAborted()

  const verifierSessionId = `bunny-verifier-${randomUUID()}`
  const trackedIds = new Set<string>([verifierSessionId])
  activeVerifierSessions.add(verifierSessionId)

  let restrictionApplied = false
  let handle: { readonly agent: DshAgent; dispose(): Promise<void> } | undefined

  try {
    const cwd = agent.session.header?.cwd
    const agentOptions = buildVerifierAgentOptions(agent, config)

    handle = await ctx.agents.create({
      sessionId: verifierSessionId,
      agentOptions,
      meta: {
        ...(cwd !== undefined ? { cwd } : {}),
        delegationDepth: 1,
      },
      setup: (childCtx, childAgent) => {
        if (childAgent?.session?.id) {
          trackedIds.add(childAgent.session.id)
          activeVerifierSessions.add(childAgent.session.id)
        }
        applyReadOnlyRestriction(childCtx, config.readOnlyTools, ctx.logger)
        restrictionApplied = true
      },
      ...(signal === undefined ? {} : { signal }),
    })

    const childAgent = handle.agent
    if (childAgent.session?.id) {
      trackedIds.add(childAgent.session.id)
      activeVerifierSessions.add(childAgent.session.id)
    }
    if (childAgent.id) {
      trackedIds.add(childAgent.id)
      activeVerifierSessions.add(childAgent.id)
    }

    if (!restrictionApplied && childAgent.ctx) {
      applyReadOnlyRestriction(childAgent.ctx, config.readOnlyTools, ctx.logger)
      restrictionApplied = true
    }

    let rawText = ''
    if (typeof childAgent.prompt === 'function') {
      const promptRes = await childAgent.prompt(
        promptText,
        signal === undefined ? undefined : { signal },
      )
      rawText = extractPromptReturnText(promptRes) ?? extractFinalAssistantText(childAgent.session)
    } else if (typeof childAgent.followup === 'function') {
      childAgent.followup(createVerifierUserMessage(promptText))
      await waitForAgentIdle(childAgent, signal)
      rawText = extractFinalAssistantText(childAgent.session)
    } else {
      childAgent.steer(createVerifierUserMessage(promptText))
      await waitForAgentIdle(childAgent, signal)
      rawText = extractFinalAssistantText(childAgent.session)
    }

    const parsed = parseVerificationVerdict(rawText)
    return {
      ...parsed,
      source: 'ephemeral-agent',
    }
  } finally {
    if (handle !== undefined) {
      try {
        await handle.dispose()
      } catch (disposeError: unknown) {
        ctx.logger.warn(`bunny-verifier: failed to dispose ephemeral verifier agent: ${String(disposeError)}`)
      }
    }
    for (const id of trackedIds) {
      activeVerifierSessions.delete(id)
    }
  }
}

/**
 * Optional isolation mode: launch a `delivery: 'caller'` subagent via
 * `ctx.get('subagents').startActivation(...)` with read-only restrictions applied
 * in `agent/created`. Falls back cleanly to `ephemeral-agent` if `subagents` is
 * unavailable.
 */
export async function runSubagentCallerVerifier(
  deps: VerifierRunnerDeps,
  input: RunVerifierInput,
): Promise<VerificationVerdict> {
  const { ctx, activeVerifierSessions, pendingSubagentRestrictions } = deps
  const { agent, turn, promptText, config, signal } = input

  const subagents = ctx.get<DshSubagentRuntime>('subagents')
  if (!subagents || typeof subagents.startActivation !== 'function') {
    ctx.logger.debug?.('bunny-verifier: subagents service unavailable; falling back to ephemeral-agent isolation')
    return runEphemeralVerifier(deps, input)
  }

  signal?.throwIfAborted()

  const effectiveSignal = signal ?? new AbortController().signal
  const shortHex = randomUUID().replace(/-/g, '').slice(0, 8).toLowerCase()
  const childId = `bunny-verifier-${shortHex}`
  // Valid DSH subagent name: 1-32 lowercase letters, digits, or hyphens starting with a letter.
  const subagentName = `verifier-${Math.max(0, Math.trunc(turn))}-${shortHex}`.slice(0, 32)

  activeVerifierSessions.add(childId)
  pendingSubagentRestrictions.set(childId, config.readOnlyTools)

  let activation: {
    readonly childId: string
    readonly result: Promise<{ readonly output: readonly DshContentBlock[]; readonly diagnostic?: string; readonly stopReason: string }>
    dispose(): Promise<void>
  } | undefined

  try {
    const cwd = agent.session.header?.cwd
    const agentOptions = buildVerifierAgentOptions(agent, config)

    activation = await subagents.startActivation({
      provider: 'spawn',
      label: `bunny-verifier turn ${turn}`,
      name: subagentName,
      childId,
      ...(cwd !== undefined ? { cwd } : {}),
      prompt: [{ type: 'text', text: promptText }],
      parent: agent,
      signal: effectiveSignal,
      delivery: 'caller',
      agentOptions,
      maxDepth: 1,
    })

    if (activation.childId && activation.childId !== childId) {
      activeVerifierSessions.add(activation.childId)
    }

    const subResult = await activation.result
    if (subResult.stopReason !== 'completed') {
      const detail = subResult.diagnostic
        ? `Verifier subagent ended with ${subResult.stopReason}: ${subResult.diagnostic}`
        : `Verifier subagent ended with stopReason=${subResult.stopReason}`
      return {
        passed: false,
        source: 'subagent-caller',
        issues: [detail],
        requiredFixes: ['Review the workspace changes and re-run verification once the verifier can complete.'],
      }
    }

    const rawText = extractTextFromBlocks(subResult.output)
    const parsed = parseVerificationVerdict(rawText)
    return {
      ...parsed,
      source: 'subagent-caller',
    }
  } finally {
    pendingSubagentRestrictions.delete(childId)
    if (activation !== undefined) {
      try {
        await activation.dispose()
      } catch (disposeError: unknown) {
        ctx.logger.warn(`bunny-verifier: failed to dispose subagent verifier activation: ${String(disposeError)}`)
      }
      activeVerifierSessions.delete(activation.childId)
    }
    activeVerifierSessions.delete(childId)
  }
}
