/**
 * Layer 1 mock DSH 0.4.0-alpha.1 services for `@dsh-bunny/*` unit tests.
 *
 * Exports:
 * - `createMockToolsService`
 * - `createMockSystemPrompt`
 * - `createMockTokenMeter`
 * - `createMockLlm`
 * - `createMockToolResultPruner`
 * - `createMockCompaction`
 * - `createMockSessions`
 * - `createMockAgents`
 * - `createMockSubagents`
 * - `createMockSandboxPolicy`
 * - `createMockWorkspaceChanges`
 * - `createMockIm`
 * - `createMockAgentTeams`
 * - `createFullMockHarness`
 *
 * @module @dsh-bunny/test-utils/mocks
 */

import { randomUUID } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { createMockContext, MOCK_SERVICE_BIND, type MockContext } from './context.js'
import { createInMemoryDomainFacility, type InMemoryDomainFacility } from './storage-domain.js'
import { deepFreeze, delegationDepthOf } from './helpers.js'
import type {
  Agent,
  AgentHandle,
  AgentInbox,
  AgentModelControl,
  AgentOptions,
  AgentRegistry,
  AgentStatus,
  AssembleContext,
  AssembledContext,
  AssembledSection,
  CancelOptions,
  CompactionResult,
  CompactionService,
  CompactionTrigger,
  ContentBlock,
  CreateAgentOptions,
  CreateTeamTaskRequest,
  ImBeforeSendOutgoing,
  ImPublishContext,
  ImReceiptRecord,
  ImSendMarkdownContext,
  ImSendResult,
  ImService,
  InboxTarget,
  JsonValue,
  LlmResolvedModelInfo,
  LlmService,
  Message,
  ModelSelection,
  PostToolDecision,
  PreToolDecision,
  PromptAssembly,
  PromptContext,
  PromptPresentation,
  PromptSection,
  PruneResult,
  RequestErrorAction,
  RequestErrorPayload,
  RequestFinishAction,
  RequestFinishPayload,
  SandboxExecutionPolicy,
  SandboxMode,
  SandboxPolicyRequest,
  SandboxPolicyService,
  Session,
  SessionEvent,
  SessionHeader,
  SessionId,
  SessionSeq,
  SessionStore,
  SubagentActivation,
  SubagentActivationSpec,
  SubagentDescendantListEntry,
  SubagentResult,
  SubagentRunEndInfo,
  SubagentRunInfo,
  SubagentRuntimeService,
  SystemPromptService,
  TeamService,
  TeamTaskView,
  TokenMeasurement,
  TokenMeterService,
  ToolDefinition,
  ToolDispatchExecution,
  ToolExecution,
  ToolExecutionFailure,
  ToolExecutionInput,
  ToolExecutionResult,
  ToolExecutionSuccess,
  ToolGuard,
  ToolGuardDenial,
  ToolRestriction,
  ToolResultPrunerService,
  ToolRunContext,
  ToolsService,
  UpdateTeamTaskRequest,
  UserMessage,
  WorkspaceChangesService,
  WorkspaceChangesSummary,
  WorkspaceFileDiff,
} from './dsh-types.js'

// ---------------------------------------------------------------------------
// 1. Mock ToolsService
// ---------------------------------------------------------------------------

export interface MockToolsOptions {
  /** If true, `restrict({ allow })` throws on names not currently inherited (strict DSH behavior). */
  readonly strictAllowCheck?: boolean
  /** Optional approval handler for `{ kind: 'ask' }` pre-execute decisions. Defaults to `'rejected'`. */
  readonly onApproval?: (
    exec: Readonly<ToolExecution>,
    decision: Extract<PreToolDecision, { kind: 'ask' }>,
  ) => 'allowed-once' | 'rejected' | Promise<'allowed-once' | 'rejected'>
}

export interface MockToolsService extends ToolsService {
  /** Execute a single tool call through the full DSH policy/guard/execute/post-execute/result pipeline. */
  executeTool(input: ToolExecutionInput): Promise<ToolExecutionResult>
  /** Inspect active restrictions for a given scope. */
  getRestrictions(scope: object): readonly ToolRestriction[]
  /** Inspect active guards globally or for a scope. */
  getGuards(scope?: object): readonly ToolGuard[]
  /** Set or override the approval handler dynamically in tests. */
  setApprovalHandler(handler: MockToolsOptions['onApproval']): void
  /** All recorded tool executions (in invocation order). */
  readonly history: Array<{ exec: Readonly<ToolExecution>; result: Readonly<ToolExecutionResult> }>
  readonly [MOCK_SERVICE_BIND]: (ctx: MockContext) => MockToolsService
}

interface ScopedToolState {
  readonly tools: Map<string, ToolDefinition>
  readonly restrictions: Array<{ allow?: Set<string>; deny?: Set<string>; raw: ToolRestriction }>
  readonly guards: ToolGuard[]
}

function emptyScopedToolState(): ScopedToolState {
  return { tools: new Map(), restrictions: [], guards: [] }
}

function renderDefaultToolContent(value: unknown): ContentBlock[] {
  if (typeof value === 'string') return [{ type: 'text', text: value }]
  return [{ type: 'text', text: JSON.stringify(value ?? null) }]
}

export function createMockToolsService(ctx: MockContext, options: MockToolsOptions = {}): MockToolsService {
  const globalTools = new Map<string, ToolDefinition>()
  const globalGuards: ToolGuard[] = []
  const scopedLayers = new WeakMap<object, ScopedToolState>()
  const history: Array<{ exec: Readonly<ToolExecution>; result: Readonly<ToolExecutionResult> }> = []
  let approvalHandler = options.onApproval

  const getLayer = (scope: object, create = false): ScopedToolState | undefined => {
    let layer = scopedLayers.get(scope)
    if (!layer && create) {
      layer = emptyScopedToolState()
      scopedLayers.set(scope, layer)
    }
    return layer
  }

  const chainFor = (scope: object | undefined): object[] => {
    if (scope === undefined) return []
    const maybeAgent = scope as { ctx?: MockContext }
    if (maybeAgent.ctx && typeof maybeAgent.ctx.scopeChain === 'function') {
      return maybeAgent.ctx.scopeChain()
    }
    return [scope]
  }

  const admits = (layer: ScopedToolState, name: string): boolean => {
    for (const r of layer.restrictions) {
      if (r.allow !== undefined && !r.allow.has(name)) return false
      if (r.deny !== undefined && r.deny.has(name)) return false
    }
    return true
  }

  const resolveVisibleMap = (scope: object | undefined): Map<string, ToolDefinition> => {
    const chain = chainFor(scope)
    // chain is [nearest, ..., root]; apply farthest ancestor first
    const ordered = [...chain].reverse()
    const own = scope !== undefined ? getLayer(scope) : undefined
    const inherited = new Map<string, ToolDefinition>(globalTools)
    for (const target of ordered) {
      const layer = getLayer(target)
      if (!layer || layer === own) continue
      for (const [name, def] of layer.tools) inherited.set(name, def)
    }
    const layersOnChain = ordered.map(t => getLayer(t)).filter((l): l is ScopedToolState => l !== undefined)
    const visible = new Map<string, ToolDefinition>()
    for (const [name, def] of inherited) {
      if (layersOnChain.every(l => admits(l, name))) {
        visible.set(name, def)
      }
    }
    if (own) {
      for (const [name, def] of own.tools) visible.set(name, def)
    }
    return visible
  }

  const inheritedNames = (scope: object): Set<string> => {
    const chain = chainFor(scope)
    const own = getLayer(scope)
    const names = new Set<string>(globalTools.keys())
    for (const target of chain) {
      const layer = getLayer(target)
      if (!layer || layer === own) continue
      for (const name of layer.tools.keys()) names.add(name)
    }
    return names
  }

  const notifyChange = (): void => {
    ctx.emit('tools/change')
  }

  const checkGuardsImpl = (exec: ToolExecution): ToolGuardDenial | undefined => {
    for (const guard of globalGuards) {
      const res = guard(exec)
      if (res !== undefined) return typeof res === 'string' ? { reason: res } : res
    }
    for (const target of chainFor(exec.agent)) {
      const layer = getLayer(target)
      if (!layer) continue
      for (const guard of layer.guards) {
        const res = guard(exec)
        if (res !== undefined) return typeof res === 'string' ? { reason: res } : res
      }
    }
    return undefined
  }

  const makeView = (boundCtx: MockContext): MockToolsService => {
    const view: MockToolsService = {
      history,

      register(tool: ToolDefinition): () => void {
        if (tool.name === 'run_code') {
          throw new Error('tool name "run_code" is reserved')
        }
        const scope = boundCtx.scopeTarget
        if (scope === undefined) {
          if (globalTools.has(tool.name)) {
            throw new Error(`tool "${tool.name}" is already registered`)
          }
          globalTools.set(tool.name, tool)
          notifyChange()
          return boundCtx.effect(() => () => {
            if (globalTools.get(tool.name) === tool) {
              globalTools.delete(tool.name)
              notifyChange()
            }
          }, 'tools.register()')
        }
        const layer = getLayer(scope, true)!
        if (layer.tools.has(tool.name)) {
          throw new Error(`tool "${tool.name}" is already registered in this scope`)
        }
        layer.tools.set(tool.name, tool)
        notifyChange()
        return boundCtx.effect(() => () => {
          if (layer.tools.get(tool.name) === tool) {
            layer.tools.delete(tool.name)
            notifyChange()
          }
        }, 'tools.register()')
      },

      restrict(filter: ToolRestriction): () => void {
        const scope = boundCtx.scopeTarget
        if (scope === undefined) {
          throw new Error('tools.restrict() requires a scoped context (agent.ctx)')
        }
        if (filter.allow === undefined && filter.deny === undefined) {
          throw new Error('tools.restrict({}) is a no-op: pass `allow` and/or `deny`')
        }
        if ([...(filter.allow ?? []), ...(filter.deny ?? [])].includes('run_code')) {
          throw new Error('tools.restrict() cannot name reserved PTC program entry "run_code"')
        }
        if (options.strictAllowCheck && filter.allow !== undefined) {
          const known = inheritedNames(scope)
          const unknown = filter.allow.filter(n => !known.has(n))
          if (unknown.length > 0) {
            throw new Error(`tools.restrict() names unknown inherited tools: ${unknown.join(', ')}`)
          }
        }
        const layer = getLayer(scope, true)!
        const entry = {
          ...(filter.allow !== undefined ? { allow: new Set(filter.allow) } : {}),
          ...(filter.deny !== undefined ? { deny: new Set(filter.deny) } : {}),
          raw: filter,
        }
        layer.restrictions.push(entry)
        notifyChange()
        return boundCtx.effect(() => () => {
          const idx = layer.restrictions.indexOf(entry)
          if (idx >= 0) {
            layer.restrictions.splice(idx, 1)
            notifyChange()
          }
        }, 'tools.restrict()')
      },

      guard(guard: ToolGuard): () => void {
        const scope = boundCtx.scopeTarget
        if (scope === undefined) {
          globalGuards.push(guard)
          return boundCtx.effect(() => () => {
            const idx = globalGuards.indexOf(guard)
            if (idx >= 0) globalGuards.splice(idx, 1)
          }, 'tools.guard()')
        }
        const layer = getLayer(scope, true)!
        layer.guards.push(guard)
        return boundCtx.effect(() => () => {
          const idx = layer.guards.indexOf(guard)
          if (idx >= 0) layer.guards.splice(idx, 1)
        }, 'tools.guard()')
      },

      checkGuards: checkGuardsImpl,

      get(name: string, scope?: object): ToolDefinition | undefined {
        return resolveVisibleMap(scope ?? boundCtx.scopeTarget).get(name)
      },

      getAll(scope?: object): readonly ToolDefinition[] {
        return [...resolveVisibleMap(scope ?? boundCtx.scopeTarget).values()]
      },

      getRegistration(name: string, scope?: object): ToolDefinition | undefined {
        return resolveVisibleMap(scope ?? boundCtx.scopeTarget).get(name)
      },

      getRestrictions(scope: object): readonly ToolRestriction[] {
        return (getLayer(scope)?.restrictions ?? []).map(r => r.raw)
      },

      getGuards(scope?: object): readonly ToolGuard[] {
        if (scope === undefined) return [...globalGuards]
        return [...(getLayer(scope)?.guards ?? [])]
      },

      setApprovalHandler(handler: MockToolsOptions['onApproval']): void {
        approvalHandler = handler
      },

      async executeTool(input: ToolExecutionInput): Promise<ToolExecutionResult> {
        const dispatchCtx = input.agent?.ctx ?? boundCtx
        const definition = resolveVisibleMap(input.agent).get(input.name)
        const frozenArgs = deepFreeze(structuredClone(input.arguments))
        const exec: ToolExecution = {
          callId: input.callId,
          rootCallId: input.rootCallId ?? input.callId,
          name: input.name,
          ...(input.schema === undefined ? {} : { schema: input.schema }),
          arguments: frozenArgs,
          ...(input.agent === undefined ? {} : { agent: input.agent }),
          ...(input.parent === undefined ? {} : { parent: input.parent }),
          signal: input.signal,
          token: Symbol(`tool:${input.name}:${input.callId}`),
          ...(definition === undefined ? {} : { definition }),
        }

        const finish = (result: ToolExecutionResult): ToolExecutionResult => {
          const frozenExec = Object.freeze({ ...exec })
          const frozenResult = deepFreeze(result)
          history.push({ exec: frozenExec, result: frozenResult })
          dispatchCtx.emit('tools/result', frozenExec, frozenResult)
          return frozenResult
        }

        if (definition === undefined) {
          return finish({
            isError: true,
            error: {
              message: `unknown tool "${input.name}"`,
              info: { name: 'ToolNotFoundError', code: 'UNKNOWN_TOOL' },
            },
            content: [{ type: 'text', text: `unknown tool "${input.name}"` }],
          })
        }

        // 1. Pre-execute waterfall
        const preDecision: PreToolDecision = await dispatchCtx.waterfall(
          'tools/pre-execute',
          exec,
          async (): Promise<PreToolDecision> => ({ kind: 'allow' }),
        )

        if (preDecision.kind === 'deny') {
          return finish({
            isError: true,
            error: {
              message: preDecision.reason,
              ...(preDecision.info === undefined ? {} : { info: preDecision.info }),
            },
            content: [{ type: 'text', text: preDecision.reason }],
          })
        }

        if (preDecision.kind === 'cancel') {
          return finish({
            isError: true,
            error: {
              message: 'tool call cancelled',
              info: { name: 'AbortError', code: 'ABORTED_BEFORE_DISPATCH' },
            },
            content: [{ type: 'text', text: 'tool call cancelled' }],
          })
        }

        if (preDecision.kind === 'ask') {
          const outcome = approvalHandler ? await approvalHandler(exec, preDecision) : 'rejected'
          if (outcome !== 'allowed-once') {
            const reason = preDecision.reason ?? 'tool approval rejected'
            return finish({
              isError: true,
              error: {
                message: reason,
                info: { name: 'ApprovalDeniedError', code: 'APPROVAL_DENIED' },
              },
              content: [{ type: 'text', text: reason }],
            })
          }
        }

        // 2. Monotonic guards (evaluated after pre-execute and ask)
        const guardDenial = checkGuardsImpl(exec)
        if (guardDenial !== undefined) {
          return finish({
            isError: true,
            error: {
              message: guardDenial.reason,
              ...(guardDenial.info === undefined ? {} : { info: guardDenial.info }),
            },
            content: [{ type: 'text', text: guardDenial.reason }],
          })
        }

        // 3. Around-dispatch waterfall + tool body
        const deferredContexts: UserMessage[] = []
        let turnConcluded = false
        const dispatchExec: ToolDispatchExecution = { ...exec, signal: exec.signal }

        let result: ToolExecutionResult = await dispatchCtx.waterfall(
          'tools/execute',
          dispatchExec,
          async (): Promise<ToolExecutionResult> => {
            const runCtx: ToolRunContext = {
              ...exec,
              signal: dispatchExec.signal,
              deferContext: (msg: UserMessage) => { deferredContexts.push(msg) },
              concludeTurn: () => { turnConcluded = true },
            }
            try {
              const rawValue = await definition.execute(exec.arguments, runCtx)
              const value = (rawValue === undefined ? null : rawValue) as JsonValue
              const content = definition.output
                ? definition.output.render(exec.arguments, value)
                : renderDefaultToolContent(value)
              const meta = definition.output?.presentationMeta?.(exec.arguments, value)
              const success: ToolExecutionSuccess = {
                isError: false,
                value,
                content,
                ...(meta === undefined ? {} : { meta }),
                ...(deferredContexts.length > 0 ? { additionalContexts: deferredContexts } : {}),
                ...(turnConcluded ? { concludesTurn: true } : {}),
              }
              return success
            } catch (err) {
              const message = err instanceof Error ? err.message : String(err)
              const failure: ToolExecutionFailure = {
                isError: true,
                error: {
                  message,
                  info: {
                    name: err instanceof Error ? err.name : 'Error',
                    code: typeof (err as { code?: unknown })?.code === 'string'
                      ? (err as { code: string }).code
                      : 'TOOL_ERROR',
                  },
                },
                content: [{ type: 'text', text: message }],
                ...(deferredContexts.length > 0 ? { additionalContexts: deferredContexts } : {}),
              }
              return failure
            }
          },
        )

        // 4. Post-execute waterfall
        const postDecision: PostToolDecision = await dispatchCtx.waterfall(
          'tools/post-execute',
          exec,
          result,
          async (): Promise<PostToolDecision> => ({ kind: 'accept' }),
        )

        if (postDecision.kind === 'block') {
          const msg = postDecision.feedback
            .filter(b => b.type === 'text')
            .map(b => (b as { text: string }).text)
            .join('\n') || 'tool result blocked'
          result = {
            isError: true,
            error: {
              message: msg,
              ...(postDecision.info === undefined ? {} : { info: postDecision.info }),
            },
            content: postDecision.feedback,
            ...(postDecision.additionalContexts ? { additionalContexts: postDecision.additionalContexts } : {}),
          }
        } else if (postDecision.kind === 'accept') {
          const mergedContexts = [
            ...(result.additionalContexts ?? []),
            ...(postDecision.additionalContexts ?? []),
          ]
          if (!result.isError) {
            if (postDecision.value !== undefined) {
              const nextContent = definition.output
                ? definition.output.render(exec.arguments, postDecision.value)
                : renderDefaultToolContent(postDecision.value)
              result = {
                ...result,
                value: postDecision.value,
                content: nextContent,
                ...(mergedContexts.length > 0 ? { additionalContexts: mergedContexts } : {}),
              }
            } else if (postDecision.content !== undefined || mergedContexts.length > 0) {
              result = {
                ...result,
                ...(postDecision.content !== undefined ? { content: postDecision.content } : {}),
                ...(mergedContexts.length > 0 ? { additionalContexts: mergedContexts } : {}),
              }
            }
          } else if (mergedContexts.length > 0) {
            result = { ...result, additionalContexts: mergedContexts }
          }
        }

        return finish(result)
      },

      [MOCK_SERVICE_BIND]: (nextCtx: MockContext) => makeView(nextCtx),
    }
    return view
  }

  return makeView(ctx)
}

// ---------------------------------------------------------------------------
// 2. Mock SystemPromptService
// ---------------------------------------------------------------------------

const SECTION_ORDERS: Record<string, number> = {
  HARNESS_IDENTITY: -1000,
  DEPLOYMENT_PERSONA_PREFIX: 0,
  BEHAVIOR_PROGRESS_UPDATES: 100,
  PLAN_POLICY: 500,
  TEAM_POLICY: 600,
  PTC_ONLY: 800,
  FILE_REFERENCE: 900,
  TOOL_BASH: 1000,
  TOOL_PWSH: 1010,
  TOOL_READ: 1100,
  TOOL_WRITE: 1200,
  TOOL_EDIT: 1300,
  TOOL_APPLY_PATCH: 1350,
  TOOL_GLOB: 1400,
  TOOL_GREP: 1500,
  TOOL_JOBS: 1600,
  TOOL_PTY: 1700,
  TOOL_PTY_PANEL: 1710,
  TOOL_WEB_SEARCH: 2000,
  TOOL_WEB_FETCH: 2100,
  TOOL_LSP: 2200,
  TOOL_SESSION_QUERY: 2300,
  TOOL_GOAL: 2400,
  TOOL_SCHEDULE: 2500,
  TOOL_SUBAGENT: 2800,
  TOOL_REPORT: 2900,
  TOOL_COMPUTER_USE: 3000,
  MCP_SERVERS: 3100,
  TOOLS_SDK: 5000,
  DELIVERABLE_FILE_REFERENCES: 9000,
  HARNESS_SOURCE: 10000,
  WEB_SURFACE: 10100,
  DEPLOYMENT_PERSONA_SUFFIX: 10200,
}

const CONTEXT_ORDERS: Record<string, number> = {
  WORKING_DIRECTORY: 100,
  OTHER_DIRECTORIES: 105,
  SANDBOX_POLICY: 110,
  APPROVAL_POLICY: 115,
  SUBAGENT_DELEGATION: 120,
  HARNESS_SOURCE: 200,
  WEB_SURFACE: 210,
  PLUGIN_CLIS: 220,
}

export interface MockSystemPrompt extends SystemPromptService {
  getSections(): readonly PromptSection[]
  getContexts(): readonly PromptContext[]
  renderSections(context?: AssembleContext): string
  renderContexts(context?: AssembleContext): string
}

function compareName(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

export function createMockSystemPrompt(ctx?: MockContext): MockSystemPrompt {
  const sections = new Map<string, PromptSection>()
  const contexts = new Map<string, PromptContext>()

  const evaluateSections = (context: AssembleContext): AssembledSection[] => {
    return [...sections.values()]
      .sort((a, b) => a.order - b.order || compareName(a.name, b.name))
      .map(def => ({
        order: def.order,
        name: def.name,
        text: typeof def.text === 'function' ? def.text(context) : def.text,
        ...(def.interpolate === undefined ? {} : { interpolate: def.interpolate }),
        ...(def.complete === undefined ? {} : { complete: def.complete }),
        ...(def.replacement === undefined ? {} : { replacement: def.replacement }),
      }))
      .filter(s => s.text.trim().length > 0)
  }

  const evaluateContexts = (context: AssembleContext): AssembledContext[] => {
    return [...contexts.values()]
      .sort((a, b) => a.order - b.order || compareName(a.name, b.name))
      .map(def => ({
        name: def.name,
        text: typeof def.text === 'function' ? def.text(context) : def.text,
        ...(def.interpolate === undefined ? {} : { interpolate: def.interpolate }),
      }))
      .filter(c => c.text.trim().length > 0)
  }

  return {
    section(def: PromptSection): () => void {
      sections.set(def.name, def)
      ctx?.emit('system-prompt/change')
      return () => {
        if (sections.get(def.name) === def) {
          sections.delete(def.name)
          ctx?.emit('system-prompt/change')
        }
      }
    },

    context(def: PromptContext): () => void {
      if (contexts.has(def.name)) {
        throw new Error(`prompt context "${def.name}" is already registered`)
      }
      contexts.set(def.name, def)
      ctx?.emit('system-prompt/change')
      return () => {
        if (contexts.get(def.name) === def) {
          contexts.delete(def.name)
          ctx?.emit('system-prompt/change')
        }
      }
    },

    getSectionOrder(name: string): number {
      return SECTION_ORDERS[name] ?? 5000
    },

    getContextOrder(name: string): number {
      return CONTEXT_ORDERS[name] ?? 150
    },

    async assemble(context: AssembleContext = {}): Promise<PromptAssembly> {
      const presentation: PromptPresentation = {
        sections: evaluateSections(context),
        contexts: evaluateContexts(context),
        variables: {},
      }
      const finalPresentation: PromptPresentation = ctx
        ? await ctx.waterfall(
            'system-prompt/assemble',
            presentation,
            context,
            async () => presentation,
          )
        : presentation
      return {
        ...finalPresentation,
        tools: [],
      }
    },

    async refreshContext(assembly: PromptAssembly, context: AssembleContext = {}): Promise<PromptAssembly> {
      assembly.contexts = evaluateContexts(context)
      return assembly
    },

    getSections(): readonly PromptSection[] {
      return [...sections.values()]
    },

    getContexts(): readonly PromptContext[] {
      return [...contexts.values()]
    },

    renderSections(context: AssembleContext = {}): string {
      return evaluateSections(context).map(s => s.text.trim()).join('\n\n')
    },

    renderContexts(context: AssembleContext = {}): string {
      return evaluateContexts(context).map(c => c.text.trim()).join('\n\n')
    },
  }
}

// ---------------------------------------------------------------------------
// 3. Mock TokenMeterService
// ---------------------------------------------------------------------------

export interface MockTokenMeter extends TokenMeterService {
  setTotalTokens(totalTokens: number, sessionId?: SessionId): void
  setMeasurement(measurement: Partial<TokenMeasurement>, sessionId?: SessionId): void
  readonly calls: Array<{ sessionId: SessionId; requestHeader?: unknown }>
}

export function createMockTokenMeter(initial: Partial<TokenMeasurement> = {}): MockTokenMeter {
  let defaultMeasurement: TokenMeasurement = {
    logRevision: 0,
    baseline: { kind: 'estimated', tokens: initial.totalTokens ?? 0 },
    surfaceDeltaTokens: 0,
    totalTokens: 0,
    surfaceTokens: initial.totalTokens ?? 0,
    nodes: [],
    ...initial,
  }
  const bySession = new Map<SessionId, TokenMeasurement>()
  const calls: Array<{ sessionId: SessionId; requestHeader?: unknown }> = []

  return {
    calls,

    setTotalTokens(totalTokens: number, sessionId?: SessionId): void {
      this.setMeasurement({
        totalTokens,
        surfaceTokens: totalTokens,
        baseline: { kind: 'estimated', tokens: totalTokens },
      }, sessionId)
    },

    setMeasurement(partial: Partial<TokenMeasurement>, sessionId?: SessionId): void {
      if (sessionId === undefined) {
        defaultMeasurement = { ...defaultMeasurement, ...partial }
      } else {
        const prev = bySession.get(sessionId) ?? defaultMeasurement
        bySession.set(sessionId, { ...prev, ...partial })
      }
    },

    measure(session: Session, requestHeader?: unknown): TokenMeasurement {
      calls.push({ sessionId: session.id, requestHeader })
      const m = bySession.get(session.id) ?? defaultMeasurement
      return deepFreeze(structuredClone(m))
    },

    contextPressure(session: Session) {
      const m = bySession.get(session.id) ?? defaultMeasurement
      return { pressureTokens: m.totalTokens }
    },

    estimateMessage(message: Message): number {
      let chars = 0
      for (const block of message.content) {
        if (block.type === 'text' && typeof block.text === 'string') {
          chars += block.text.length
        }
      }
      return Math.ceil(chars / 4)
    },
  }
}

// ---------------------------------------------------------------------------
// 4. Mock LlmService
// ---------------------------------------------------------------------------

export interface MockLlmService extends LlmService {
  setModelInfo(provider: string, model: string, info: Partial<LlmResolvedModelInfo>): void
  setDefaultContextWindow(contextWindow: number, defaultMaxTokens?: number): void
  readonly calls: Array<{ provider: string; model: string }>
}

export function createMockLlm(
  defaults: { contextWindow?: number; defaultMaxTokens?: number } = {},
): MockLlmService {
  let defaultContextWindow = defaults.contextWindow ?? 100_000
  let defaultMaxTokens = defaults.defaultMaxTokens ?? 0
  const overrides = new Map<string, LlmResolvedModelInfo>()
  const calls: Array<{ provider: string; model: string }> = []

  return {
    calls,

    setModelInfo(provider: string, model: string, info: Partial<LlmResolvedModelInfo>): void {
      overrides.set(`${provider}:${model}`, {
        id: model,
        provider,
        context: { contextWindow: defaultContextWindow },
        ...(defaultMaxTokens > 0 ? { defaultMaxTokens } : {}),
        ...info,
      })
    },

    setDefaultContextWindow(contextWindow: number, maxTokens?: number): void {
      defaultContextWindow = contextWindow
      if (maxTokens !== undefined) defaultMaxTokens = maxTokens
    },

    async resolveModelInfo(provider: string, model: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
      signal?.throwIfAborted()
      calls.push({ provider, model })
      const hit = overrides.get(`${provider}:${model}`)
      if (hit) return structuredClone(hit)
      return {
        id: model,
        provider,
        context: { contextWindow: defaultContextWindow },
        ...(defaultMaxTokens > 0 ? { defaultMaxTokens } : {}),
      }
    },
  }
}

// ---------------------------------------------------------------------------
// 5. Mock ToolResultPrunerService
// ---------------------------------------------------------------------------

export interface MockToolResultPruner extends ToolResultPrunerService {
  readonly calls: Array<{ sessionId: SessionId; time: number }>
  setPruneHandler(handler: (session: Session) => PruneResult): void
}

export function createMockToolResultPruner(
  initialHandler?: (session: Session) => PruneResult,
): MockToolResultPruner {
  const calls: Array<{ sessionId: SessionId; time: number }> = []
  let handler: (session: Session) => PruneResult = initialHandler ?? (() => ({ pruned: [], charsRemoved: 0 }))

  return {
    calls,

    setPruneHandler(next: (session: Session) => PruneResult): void {
      handler = next
    },

    measureContent(blocks: readonly ContentBlock[]): number {
      let count = 0
      for (const b of blocks) {
        if (b.type === 'text' && typeof b.text === 'string') {
          count += Array.from(b.text).length
        }
      }
      return count
    },

    pruneContent(blocks, limits = { thresholdChars: 4000, headChars: 1000, tailChars: 1000 }) {
      const total = this.measureContent(blocks)
      if (total <= limits.thresholdChars) return null
      const fullText = blocks
        .filter(b => b.type === 'text' && typeof b.text === 'string')
        .map(b => (b as { text: string }).text)
        .join('')
      const points = Array.from(fullText)
      const head = points.slice(0, limits.headChars).join('')
      const tail = points.slice(Math.max(limits.headChars, points.length - limits.tailChars)).join('')
      return [{ type: 'text', text: `${head}\n[...pruned...]\n${tail}` }]
    },

    pruneSession(session: Session): PruneResult {
      calls.push({ sessionId: session.id, time: Date.now() })
      return handler(session)
    },
  }
}

// ---------------------------------------------------------------------------
// 6. Mock CompactionService
// ---------------------------------------------------------------------------

export interface MockCompactionService extends CompactionService {
  readonly calls: Array<
    | { method: 'compactIfNeeded'; sessionId: SessionId; trigger: CompactionTrigger }
    | { method: 'compactNow'; sessionId: SessionId; sourceCommandId?: string }
    | { method: 'compactRegion'; sessionId: SessionId; start: SessionSeq; end: SessionSeq }
  >
  setCompactRegionHandler(
    fn: (start: SessionSeq, end: SessionSeq, agent: { session: Session; options: { provider?: string; model?: string } }) => CompactionResult | Promise<CompactionResult>,
  ): void
}

export function createMockCompaction(): MockCompactionService {
  const calls: MockCompactionService['calls'] = []
  let regionHandler: (
    start: SessionSeq,
    end: SessionSeq,
    agent: { session: Session; options: { provider?: string; model?: string } },
  ) => CompactionResult | Promise<CompactionResult> = (start, end) => ({
    compacted: true,
    startSeq: start,
    endSeq: end,
    summary: 'mock summary',
  })

  return {
    calls,

    setCompactRegionHandler(fn): void {
      regionHandler = fn
    },

    async compactIfNeeded(agent, trigger, signal): Promise<CompactionResult | null> {
      signal.throwIfAborted()
      calls.push({ method: 'compactIfNeeded', sessionId: agent.session.id, trigger })
      return null
    },

    async compactNow(agent, signal, sourceCommandId): Promise<CompactionResult | null> {
      signal.throwIfAborted()
      calls.push({ method: 'compactNow', sessionId: agent.session.id, sourceCommandId })
      return null
    },

    async compactRegion(start, end, agent, signal): Promise<CompactionResult> {
      signal?.throwIfAborted()
      calls.push({ method: 'compactRegion', sessionId: agent.session.id, start, end })
      return await regionHandler(start, end, agent)
    },
  }
}

// ---------------------------------------------------------------------------
// 7. Mock Sessions
// ---------------------------------------------------------------------------

export interface MockSession extends Session {
  readonly events: SessionEvent[]
}

export interface MockSessionsService extends SessionStore {
  create(header?: Partial<SessionHeader>): MockSession
  dispose(sessionOrId: Session | SessionId): void
  readonly flushed: SessionId[]
}

export function createMockSession(header: Partial<SessionHeader> = {}, ctx?: MockContext): MockSession {
  const id = header.id ?? `session-${randomUUID().slice(0, 8)}`
  const fullHeader: SessionHeader = {
    id,
    cwd: header.cwd ?? '/workspace',
    origin: header.origin ?? 'user',
    delegationDepth: header.delegationDepth ?? 0,
    ...header,
  }
  const events: SessionEvent[] = []
  const surfaceNodes: SessionSeq[] = []
  let nextSeq = 1

  const session: MockSession = {
    id,
    header: fullHeader,
    events,
    get seq(): SessionSeq {
      return nextSeq - 1
    },
    surface: {
      get nodes(): readonly SessionSeq[] {
        return [...surfaceNodes]
      },
    },
    ownEvents(): readonly SessionEvent[] {
      return [...events]
    },
    eventAt(seq: SessionSeq): SessionEvent | undefined {
      return events.find(e => e.seq === seq)
    },
    append(type, data, meta): SessionEvent {
      const event: SessionEvent = {
        seq: nextSeq++,
        type,
        data,
        time: Date.now(),
        ...(meta?.surfaceOp === undefined ? {} : { surfaceOp: meta.surfaceOp }),
        ...(meta?.sourceEventSeqs === undefined ? {} : { sourceEventSeqs: meta.sourceEventSeqs }),
      }
      events.push(event)
      if (meta?.surfaceOp === 'append') {
        surfaceNodes.push(event.seq)
      } else if (meta?.surfaceOp && typeof meta.surfaceOp === 'object' && meta.surfaceOp.op === 'replace') {
        const { startSeq, endSeq } = meta.surfaceOp
        const startIdx = surfaceNodes.indexOf(startSeq)
        const endIdx = surfaceNodes.indexOf(endSeq)
        if (startIdx >= 0 && endIdx >= startIdx) {
          surfaceNodes.splice(startIdx, endIdx - startIdx + 1, event.seq)
        } else {
          surfaceNodes.push(event.seq)
        }
      } else if (
        type === 'system/message'
        || type === 'developer/message'
        || type === 'user/message'
        || type === 'assistant/message'
        || type === 'tool/result'
      ) {
        surfaceNodes.push(event.seq)
      }
      ctx?.emit('session/event', session, event)
      return event
    },
    deriveEventMessage(event: SessionEvent): Message {
      if (event.type === 'user/message') {
        return event.data as unknown as Message
      }
      const msg = (event.data as { message?: Message }).message
      if (msg) return msg
      return {
        id: `msg-${event.seq}`,
        role: 'user',
        content: [{ type: 'text', text: JSON.stringify(event.data) }],
        source: { kind: 'user' },
      }
    },
    deriveMessages(): readonly Message[] {
      return surfaceNodes
        .map(seq => events.find(e => e.seq === seq))
        .filter((e): e is SessionEvent => e !== undefined)
        .map(e => session.deriveEventMessage(e))
    },
  }
  return session
}

export function createMockSessions(ctx?: MockContext): MockSessionsService {
  const map = new Map<SessionId, MockSession>()
  const flushed: SessionId[] = []

  return {
    flushed,

    create(header: Partial<SessionHeader> = {}): MockSession {
      const session = createMockSession(header, ctx)
      map.set(session.id, session)
      ctx?.emit('session/created', session)
      return session
    },

    get(id: SessionId): Session | undefined {
      return map.get(id)
    },

    list(): Session[] {
      return [...map.values()]
    },

    async flush(session: Session): Promise<void> {
      flushed.push(session.id)
      await ctx?.parallel('session/flush', session)
    },

    dispose(sessionOrId: Session | SessionId): void {
      const id = typeof sessionOrId === 'string' ? sessionOrId : sessionOrId.id
      const session = map.get(id)
      if (!session) return
      map.delete(id)
      ctx?.emit('session/disposed', session)
    },
  }
}

// ---------------------------------------------------------------------------
// 8. Mock Agents
// ---------------------------------------------------------------------------

export interface MockAgent extends Agent {
  readonly ctx: MockContext
  readonly session: MockSession
  readonly steeredMessages: UserMessage[]
  readonly followupMessages: UserMessage[]
  readonly injectedMessages: UserMessage[]
  readonly cancelledCauses: Array<{ cause: string; options?: CancelOptions }>
  setStatus(status: AgentStatus): void
}

export interface MockAgentsOptions {
  /**
   * Optional auto-responder invoked when a created agent receives a `followup`
   * or `steer` message (useful for simulating ephemeral read-only Verifier agents).
   */
  readonly onMessage?: (agent: MockAgent, message: UserMessage) => string | ContentBlock[] | Promise<string | ContentBlock[] | void> | void
}

export interface MockAgentsService extends AgentRegistry {
  /** Register an existing mock agent into the registry (without re-emitting creation). */
  register(agent: MockAgent): void
  /** Create a standalone mock agent directly (and register it). */
  createMockAgent(options?: {
    id?: SessionId
    header?: Partial<SessionHeader>
    agentOptions?: AgentOptions
    parentAgent?: Agent
  }): MockAgent
  setMessageHandler(handler: MockAgentsOptions['onMessage']): void
  readonly createdHandles: AgentHandle[]
}

export function createMockAgents(
  ctx: MockContext,
  sessions?: MockSessionsService,
  options: MockAgentsOptions = {},
): MockAgentsService {
  const sessionStore = sessions ?? createMockSessions(ctx)
  const agents = new Map<SessionId, MockAgent>()
  const createdHandles: AgentHandle[] = []
  let onMessage = options.onMessage

  const buildAgent = (
    session: MockSession,
    agentOptions: AgentOptions = {},
    parentAgent?: Agent,
  ): MockAgent => {
    const nextTurn: UserMessage[] = []
    const nextStep: UserMessage[] = []
    const steeredMessages: UserMessage[] = []
    const followupMessages: UserMessage[] = []
    const injectedMessages: UserMessage[] = []
    const cancelledCauses: Array<{ cause: string; options?: CancelOptions }> = []
    let status: AgentStatus = 'idle'
    let idlePromise: Promise<void> = Promise.resolve()
    let modelSelection: ModelSelection | undefined =
      agentOptions.provider && agentOptions.model
        ? {
            provider: agentOptions.provider,
            model: agentOptions.model,
            ...(agentOptions.reasoningEffort === undefined ? {} : { reasoningEffort: agentOptions.reasoningEffort }),
          }
        : undefined

    const inbox: AgentInbox = {
      get nextTurn() { return [...nextTurn] },
      get nextStep() { return [...nextStep] },
      clear() {
        nextStep.length = 0
        nextTurn.length = 0
      },
      append(target: InboxTarget, msg: UserMessage) {
        (target === 'next-step' ? nextStep : nextTurn).push(msg)
      },
      prepend(target: InboxTarget, msg: UserMessage) {
        (target === 'next-step' ? nextStep : nextTurn).unshift(msg)
      },
      replace(messageId: string, newMessage: UserMessage): boolean {
        for (const list of [nextStep, nextTurn]) {
          const idx = list.findIndex(m => m.id === messageId)
          if (idx >= 0) {
            list[idx] = newMessage
            return true
          }
        }
        return false
      },
      remove(messageId: string): boolean {
        for (const list of [nextStep, nextTurn]) {
          const idx = list.findIndex(m => m.id === messageId)
          if (idx >= 0) {
            list.splice(idx, 1)
            return true
          }
        }
        return false
      },
      splice(target: InboxTarget, start: number, deleteCount: number, inserted: UserMessage[]): UserMessage[] {
        const list = target === 'next-step' ? nextStep : nextTurn
        return list.splice(start, deleteCount, ...inserted)
      },
    }

    const model: AgentModelControl = {
      current() {
        return modelSelection ? { ...modelSelection } : undefined
      },
      select(selection: Readonly<ModelSelection>) {
        modelSelection = { ...selection }
      },
    }

    const agentObj: Partial<MockAgent> = {
      id: session.id,
      options: { ...agentOptions },
      session,
      model,
      inbox,
      steeredMessages,
      followupMessages,
      injectedMessages,
      cancelledCauses,
      get status(): AgentStatus { return status },
    }

    const agentCtx = ctx.createScope(agentObj as object, parentAgent)
    const agent = agentObj as MockAgent
    Object.defineProperty(agent, 'ctx', { value: agentCtx, enumerable: true })

    const setStatus = (next: AgentStatus): void => {
      if (status === next) return
      status = next
      agentCtx.emit('agent/status', { agent, status })
    }

    const triggerAutoResponse = (msg: UserMessage): void => {
      if (!onMessage) return
      const run = async (): Promise<void> => {
        setStatus('running')
        try {
          const reply = await onMessage?.(agent, msg)
          if (reply !== undefined) {
            const blocks: ContentBlock[] = typeof reply === 'string' ? [{ type: 'text', text: reply }] : reply
            session.append('assistant/message', {
              message: {
                id: randomUUID(),
                role: 'assistant',
                content: blocks,
                source: { kind: 'model', provider: agent.options.provider ?? 'mock', model: agent.options.model ?? 'mock' },
              },
            })
          }
        } finally {
          setStatus('idle')
        }
      }
      idlePromise = idlePromise.then(run, run)
    }

    agent.setStatus = setStatus
    agent.cancel = (cause, opts) => {
      cancelledCauses.push({ cause, options: opts })
      if (!opts?.keepInbox) inbox.clear()
      setStatus('idle')
    }
    agent.whenIdle = () => idlePromise
    agent.runMaintenance = async <T>(task: (signal: AbortSignal) => Promise<T>): Promise<T> => {
      const ac = new AbortController()
      return await task(ac.signal)
    }
    agent.wake = () => {}
    agent.send = (message, target, wakeup) => {
      inbox.append(target, message)
      agentCtx.emit('agent/inbox/inserted', { agent, message })
      if (wakeup) triggerAutoResponse(message)
    }
    agent.followup = (message) => {
      followupMessages.push(message)
      inbox.append('next-turn', message)
      agentCtx.emit('agent/inbox/inserted', { agent, message })
      triggerAutoResponse(message)
    }
    agent.steer = (message) => {
      steeredMessages.push(message)
      inbox.append('next-step', message)
      agentCtx.emit('agent/inbox/inserted', { agent, message })
      triggerAutoResponse(message)
    }
    agent.inject = (message) => {
      injectedMessages.push(message)
      inbox.append('next-step', message)
      agentCtx.emit('agent/inbox/inserted', { agent, message })
    }

    return agent
  }

  return {
    createdHandles,

    register(agent: MockAgent): void {
      agents.set(agent.id, agent)
    },

    createMockAgent(opts = {}): MockAgent {
      const session = sessionStore.create({
        ...(opts.id === undefined ? {} : { id: opts.id }),
        ...opts.header,
      })
      const agent = buildAgent(session, opts.agentOptions, opts.parentAgent)
      agents.set(agent.id, agent)
      return agent
    },

    setMessageHandler(handler: MockAgentsOptions['onMessage']): void {
      onMessage = handler
    },

    async create(createOpts: CreateAgentOptions = {}): Promise<AgentHandle> {
      createOpts.signal?.throwIfAborted()
      const session = sessionStore.create({
        ...(createOpts.sessionId === undefined ? {} : { id: createOpts.sessionId }),
        ...createOpts.meta,
      })
      const parentAgent = createOpts.meta?.parentSession
        ? agents.get(createOpts.meta.parentSession)
        : undefined
      const agent = buildAgent(session, createOpts.agentOptions, parentAgent)
      await createOpts.setup?.(agent.ctx)
      agents.set(agent.id, agent)
      await agent.ctx.serial('agent/created', {
        agent,
        source: 'startup',
        ...(createOpts.signal === undefined ? {} : { signal: createOpts.signal }),
      })

      let disposed = false
      const handle: AgentHandle = {
        agent,
        async dispose(): Promise<void> {
          if (disposed) return
          disposed = true
          agents.delete(agent.id)
          agent.ctx.emit('agent/disposed', { agent })
          sessionStore.dispose(session)
          await agent.ctx.dispose()
        },
      }
      createdHandles.push(handle)
      return handle
    },

    get(id: SessionId): Agent | undefined {
      return agents.get(id)
    },

    list(): Agent[] {
      return [...agents.values()]
    },
  }
}

// ---------------------------------------------------------------------------
// 9. Mock SubagentRuntimeService
// ---------------------------------------------------------------------------

export interface MockSubagentActivationRecord {
  readonly spec: SubagentActivationSpec
  readonly childId: SessionId
  readonly name: string
  readonly runId: string
  readonly childAgent: MockAgent
  status: 'running' | 'settled'
  result?: SubagentResult
}

export interface MockSubagentsOptions {
  readonly maxDepth?: number
  readonly maxActiveSubagents?: number
  readonly runner?: (spec: SubagentActivationSpec, childAgent: MockAgent) => SubagentResult | Promise<SubagentResult>
}

export interface MockSubagentsService extends SubagentRuntimeService {
  readonly activations: MockSubagentActivationRecord[]
  readonly sentMessages: Array<{ senderId: SessionId; targetId: SessionId; content: ContentBlock[] }>
  setRunner(runner: NonNullable<MockSubagentsOptions['runner']>): void
}

export function createMockSubagents(
  ctx: MockContext,
  agents?: MockAgentsService,
  options: MockSubagentsOptions = {},
): MockSubagentsService {
  const agentRegistry = agents ?? createMockAgents(ctx)
  const maxDepthDefault = options.maxDepth ?? 1
  const maxActiveSubagents = options.maxActiveSubagents ?? 8
  const activations: MockSubagentActivationRecord[] = []
  const sentMessages: Array<{ senderId: SessionId; targetId: SessionId; content: ContentBlock[] }> = []
  const activePromises = new Map<SessionId, Set<Promise<unknown>>>()
  let childCounter = 1
  let runner: NonNullable<MockSubagentsOptions['runner']> = options.runner ?? (async (spec) => ({
    output: [{ type: 'text', text: `mock subagent completed: ${spec.label}` }],
    stopReason: 'completed',
  }))

  const rootOfImpl = (caller: Agent): Agent => {
    let cursor: Agent = caller
    const seen = new Set<SessionId>()
    while (cursor.session.header.parentSession && !seen.has(cursor.id)) {
      seen.add(cursor.id)
      const parent = agentRegistry.get(cursor.session.header.parentSession)
      if (!parent) break
      cursor = parent
    }
    return cursor
  }

  return {
    maxActiveSubagents,
    activations,
    sentMessages,

    setRunner(next): void {
      runner = next
    },

    resolveMaxDepth(configured?: number | 'provider-managed'): number | undefined {
      if (configured === 'provider-managed') return undefined
      return configured ?? maxDepthDefault
    },

    rootOf: rootOfImpl,

    async startActivation(spec: SubagentActivationSpec): Promise<SubagentActivation> {
      spec.signal.throwIfAborted()
      const parentDepth = delegationDepthOf(spec.parent)
      const childDepth = parentDepth + 1
      const effectiveMaxDepth = spec.maxDepth ?? maxDepthDefault
      if (childDepth > effectiveMaxDepth) {
        throw new Error(`subagent delegation depth ${childDepth} exceeds maxDepth ${effectiveMaxDepth}`)
      }

      const childId = spec.childId ?? `subagent-${childCounter++}`
      const name = spec.name ?? `agent-${childCounter - 1}`
      const runId = `run-${randomUUID().slice(0, 8)}`
      const handle = await agentRegistry.create({
        sessionId: childId,
        agentOptions: { ...spec.agentOptions, subagentDepth: childDepth },
        meta: {
          cwd: spec.cwd ?? spec.parent.session.header.cwd,
          origin: 'subagent',
          parentSession: spec.parent.session.id,
          delegationDepth: childDepth,
          ...(spec.agentPreset === undefined ? {} : { agentPreset: spec.agentPreset }),
        },
        signal: spec.signal,
      })
      const childAgent = handle.agent as MockAgent

      const runInfo: SubagentRunInfo = {
        runId,
        provider: spec.provider,
        parentSessionId: spec.parent.session.id,
        id: childId,
        local: true,
      }
      const record: MockSubagentActivationRecord = {
        spec,
        childId,
        name,
        runId,
        childAgent,
        status: 'running',
      }
      activations.push(record)
      ctx.emit('subagent/start', runInfo)

      const root = rootOfImpl(spec.parent)
      let treeSet = activePromises.get(root.id)
      if (!treeSet) {
        treeSet = new Set()
        activePromises.set(root.id, treeSet)
      }

      const run = async (): Promise<SubagentResult> => {
        try {
          const outcome = await runner(spec, childAgent)
          record.status = 'settled'
          record.result = outcome
          const endInfo: SubagentRunEndInfo = {
            ...runInfo,
            stopReason: outcome.stopReason,
            lastAssistantMessage: outcome.output,
          }
          ctx.emit('subagent/end', endInfo)
          return outcome
        } catch (err) {
          record.status = 'settled'
          const outcome: SubagentResult = {
            output: [],
            stopReason: 'error',
            diagnostic: err instanceof Error ? err.message : String(err),
          }
          record.result = outcome
          ctx.emit('subagent/end', { ...runInfo, stopReason: 'error' })
          return outcome
        }
      }

      const resultPromise: Promise<SubagentResult> = run()
      treeSet.add(resultPromise)
      void resultPromise.finally(() => {
        treeSet?.delete(resultPromise)
      })

      return {
        childId,
        name,
        messageId: `msg-${runId}`,
        result: resultPromise,
        dispose: async () => {
          await handle.dispose()
        },
      }
    },

    async waitForTreeWork(root: Agent): Promise<boolean> {
      const set = activePromises.get(root.id)
      if (!set || set.size === 0) return false
      await Promise.all([...set])
      return true
    },

    async sendMessage(sender, targetId, content, opts): Promise<void> {
      opts?.signal.throwIfAborted()
      sentMessages.push({ senderId: sender.id, targetId, content })
      const target = agentRegistry.get(targetId)
      if (target) {
        target.steer({
          id: randomUUID(),
          role: 'user',
          content,
          source: { kind: 'agent-message', from: sender.id },
        })
      }
    },

    async listDescendants(rootSessionId: SessionId, signal?: AbortSignal): Promise<SubagentDescendantListEntry[]> {
      signal?.throwIfAborted()
      return activations
        .filter(a => rootOfImpl(a.spec.parent).id === rootSessionId || a.spec.parent.session.id === rootSessionId)
        .map(a => ({
          id: a.childId,
          name: a.name,
          parentSessionId: a.spec.parent.session.id,
          status: a.status === 'running' ? 'running' : 'settled',
          depth: delegationDepthOf(a.childAgent),
        }))
    },
  }
}

// ---------------------------------------------------------------------------
// 10. Mock SandboxPolicyService
// ---------------------------------------------------------------------------

export interface MockSandboxPolicyOptions {
  readonly defaultMode?: SandboxMode
  readonly workspaceRoot?: string
  readonly additionalWritableRoots?: readonly string[]
}

export interface MockSandboxPolicyService extends SandboxPolicyService {
  setSessionMode(session: Session, mode: SandboxMode | undefined): void
  getWritableRoots(session: Session): readonly string[]
  readonly [MOCK_SERVICE_BIND]: (ctx: MockContext) => MockSandboxPolicyService
}

export function createMockSandboxPolicy(
  options: MockSandboxPolicyOptions = {},
): MockSandboxPolicyService {
  const defaultMode: SandboxMode = options.defaultMode ?? 'read-only'
  const workspaceRoot = options.workspaceRoot ?? '/workspace'
  const baseRoots = options.additionalWritableRoots ? Object.freeze([...new Set(options.additionalWritableRoots)]) : undefined
  const writableBySession = new WeakMap<Session, Map<symbol, string>>()
  const executionModes = new Map<symbol, SandboxMode>()
  const sessionOverrides = new WeakMap<Session, SandboxMode>()

  const validateRoot = (dir: string): void => {
    if (!isAbsolute(dir) || dir.includes('\0')) {
      throw new Error('sandbox-policy: writable directories must be absolute paths without NUL bytes')
    }
  }

  const makeView = (boundCtx?: MockContext): MockSandboxPolicyService => ({
    defaultMode,
    workspaceRoot,
    additionalWritableRoots: baseRoots,

    registerExecutionMode(token: symbol, mode: SandboxMode): () => void {
      executionModes.set(token, mode)
      return () => { executionModes.delete(token) }
    },

    registerWritableRoot(session: Session, directory: string): () => void {
      validateRoot(directory)
      let map = writableBySession.get(session)
      if (!map) {
        map = new Map()
        writableBySession.set(session, map)
      }
      const key = Symbol()
      map.set(key, directory)
      const cleanup = (): void => {
        map.delete(key)
        if (map.size === 0) writableBySession.delete(session)
      }
      if (boundCtx) {
        return boundCtx.effect(() => cleanup, 'sandboxPolicy.registerWritableRoot()')
      }
      return cleanup
    },

    resolve(request: SandboxPolicyRequest = {}): SandboxExecutionPolicy {
      const { session } = request
      const extra = session ? writableBySession.get(session) : undefined
      const combined = extra
        ? Object.freeze([...new Set([...(baseRoots ?? []), ...extra.values()])])
        : baseRoots
      const parentMode = request.parent ? executionModes.get(request.parent) : undefined
      const mode = request.mode ?? parentMode ?? (session ? sessionOverrides.get(session) : undefined) ?? defaultMode
      return {
        mode,
        workspaceRoot: session?.header.cwd ?? workspaceRoot,
        ...(combined === undefined || combined.length === 0 ? {} : { additionalWritableRoots: combined }),
        ...(session === undefined ? {} : { sessionId: session.id }),
      }
    },

    overrideOf(session: Session): SandboxMode | undefined {
      return sessionOverrides.get(session)
    },

    setSessionMode(session: Session, mode: SandboxMode | undefined): void {
      if (mode === undefined) sessionOverrides.delete(session)
      else sessionOverrides.set(session, mode)
    },

    getWritableRoots(session: Session): readonly string[] {
      const extra = writableBySession.get(session)
      return extra ? [...extra.values()] : []
    },

    [MOCK_SERVICE_BIND]: (nextCtx: MockContext) => makeView(nextCtx),
  })

  return makeView()
}

// ---------------------------------------------------------------------------
// 11. Mock WorkspaceChangesService
// ---------------------------------------------------------------------------

export interface MockWorkspaceChangesService extends WorkspaceChangesService {
  setSummary(sessionId: SessionId, seq: number, summary: WorkspaceChangesSummary): void
  setDiff(sessionId: SessionId, seq: number, index: number, diff: WorkspaceFileDiff): void
  clear(sessionId?: SessionId): void
}

export function createMockWorkspaceChanges(): MockWorkspaceChangesService {
  const summaries = new Map<string, WorkspaceChangesSummary>()
  const diffs = new Map<string, WorkspaceFileDiff>()

  return {
    setSummary(sessionId: SessionId, seq: number, summary: WorkspaceChangesSummary): void {
      summaries.set(`${sessionId}:${seq}`, summary)
    },

    setDiff(sessionId: SessionId, seq: number, index: number, diff: WorkspaceFileDiff): void {
      diffs.set(`${sessionId}:${seq}:${index}`, diff)
    },

    clear(sessionId?: SessionId): void {
      if (sessionId === undefined) {
        summaries.clear()
        diffs.clear()
        return
      }
      const prefix = `${sessionId}:`
      for (const k of summaries.keys()) if (k.startsWith(prefix)) summaries.delete(k)
      for (const k of diffs.keys()) if (k.startsWith(prefix)) diffs.delete(k)
    },

    summary(sessionId: SessionId, seq: number): WorkspaceChangesSummary | undefined {
      return summaries.get(`${sessionId}:${seq}`)
    },

    async diff(sessionId: SessionId, seq: number, index: number, signal: AbortSignal): Promise<WorkspaceFileDiff | undefined> {
      signal.throwIfAborted()
      return diffs.get(`${sessionId}:${seq}:${index}`)
    },
  }
}

// ---------------------------------------------------------------------------
// 12. Mock ImService
// ---------------------------------------------------------------------------

export interface MockImService extends ImService {
  readonly sentMessages: Array<{ chatKey: string; content: unknown; session?: SessionId; operationId?: string }>
  setReceipt(operationId: string, receipt: ImReceiptRecord): void
  getReceipt(operationId: string): ImReceiptRecord | undefined
  readonly receipts: Map<string, ImReceiptRecord>
}

export function createMockIm(ctx?: MockContext): MockImService {
  const sentMessages: MockImService['sentMessages'] = []
  const receipts = new Map<string, ImReceiptRecord>()

  const publish = async (
    chatKey: string,
    content: unknown,
    options?: { session?: SessionId; operationId?: string },
  ): Promise<ImSendResult> => {
    const pubCtx: ImPublishContext = {
      chatKey,
      content,
      ...(options?.session === undefined ? {} : { session: options.session }),
      ...(options?.operationId === undefined ? {} : { operationId: options.operationId }),
    }
    const doSend = async (): Promise<ImSendResult> => {
      const msgId = `im-msg-${randomUUID().slice(0, 8)}`
      sentMessages.push({
        chatKey,
        content: pubCtx.content,
        session: options?.session,
        operationId: options?.operationId,
      })
      if (options?.operationId) {
        receipts.set(options.operationId, {
          operationId: options.operationId,
          status: 'confirmed',
          chatKey,
          messageIds: [msgId],
          updatedAt: Date.now(),
        })
      }
      return { status: 'sent', messageIds: [msgId] }
    }
    if (ctx) {
      return await ctx.waterfall('im/publish', pubCtx, doSend)
    }
    return await doSend()
  }

  return {
    sentMessages,
    receipts,

    setReceipt(operationId: string, receipt: ImReceiptRecord): void {
      receipts.set(operationId, receipt)
    },

    getReceipt(operationId: string): ImReceiptRecord | undefined {
      return receipts.get(operationId)
    },

    async send(chatKey, content, options): Promise<ImSendResult> {
      return await publish(chatKey, content, options)
    },

    async sendMarkdown(chatKey, text, options): Promise<ImSendResult> {
      const mdCtx: ImSendMarkdownContext = {
        chatKey,
        text,
        ...(options?.session === undefined ? {} : { session: options.session }),
        ...(options?.operationId === undefined ? {} : { operationId: options.operationId }),
      }
      const next = async (): Promise<ImSendResult> => publish(chatKey, mdCtx.text, options)
      if (ctx) {
        return await ctx.waterfall('im/send-markdown', mdCtx, next)
      }
      return await next()
    },
  }
}

// ---------------------------------------------------------------------------
// 13. Mock AgentTeams (TeamService)
// ---------------------------------------------------------------------------

export interface MockAgentTeamsService extends TeamService {
  readonly tasks: Map<string, TeamTaskView>
}

export function createMockAgentTeams(): MockAgentTeamsService {
  const enabledByRoot = new Map<SessionId, boolean>()
  const tasks = new Map<string, TeamTaskView>()
  let nextTaskId = 1

  const rootKey = (caller: Agent): SessionId => caller.session.header.parentSession ?? caller.id

  return {
    tasks,

    isEnabled(caller: Agent): boolean {
      return enabledByRoot.get(rootKey(caller)) === true
    },

    async setEnabled(agent: Agent, enabled: boolean, signal?: AbortSignal): Promise<void> {
      signal?.throwIfAborted()
      enabledByRoot.set(agent.id, enabled)
    },

    async createTask(_caller: Agent, request: CreateTeamTaskRequest, signal?: AbortSignal): Promise<TeamTaskView> {
      signal?.throwIfAborted()
      const now = Date.now()
      const task: TeamTaskView = {
        id: String(nextTaskId++),
        revision: 1,
        subject: request.subject,
        description: request.description ?? '',
        status: 'pending',
        ...(request.owner === undefined ? {} : { owner: request.owner }),
        blockedBy: [...(request.blockedBy ?? [])],
        writeScopes: [...(request.writeScopes ?? [])],
        createdAt: now,
        updatedAt: now,
      }
      tasks.set(task.id, task)
      return structuredClone(task)
    },

    getTask(_caller: Agent, id: string): TeamTaskView {
      const task = tasks.get(id)
      if (!task) throw new Error(`team task "${id}" not found`)
      return structuredClone(task)
    },

    listTasks(_caller: Agent): TeamTaskView[] {
      return [...tasks.values()]
        .filter(t => t.status !== 'deleted')
        .map(t => structuredClone(t))
    },

    async updateTask(_caller: Agent, request: UpdateTeamTaskRequest, signal?: AbortSignal): Promise<TeamTaskView> {
      signal?.throwIfAborted()
      const existing = tasks.get(request.id)
      if (!existing) throw new Error(`team task "${request.id}" not found`)
      if (request.expectedRevision !== undefined && existing.revision !== request.expectedRevision) {
        throw new Error(`team task "${request.id}" revision mismatch: expected ${request.expectedRevision}, got ${existing.revision}`)
      }
      const next: TeamTaskView = {
        ...existing,
        revision: existing.revision + 1,
        ...(request.status === undefined ? {} : { status: request.status }),
        ...(request.owner === undefined ? {} : { owner: request.owner }),
        ...(request.subject === undefined ? {} : { subject: request.subject }),
        ...(request.description === undefined ? {} : { description: request.description }),
        ...(request.writeScopes === undefined ? {} : { writeScopes: [...request.writeScopes] }),
        updatedAt: Date.now(),
      }
      tasks.set(next.id, next)
      return structuredClone(next)
    },
  }
}

// ---------------------------------------------------------------------------
// Convenience Full Harness
// ---------------------------------------------------------------------------

export interface FullMockHarness {
  readonly ctx: MockContext
  readonly storageDomain: InMemoryDomainFacility
  readonly tools: MockToolsService
  readonly systemPrompt: MockSystemPrompt
  readonly tokenMeter: MockTokenMeter
  readonly llm: MockLlmService
  readonly toolResultPruner: MockToolResultPruner
  readonly compaction: MockCompactionService
  readonly sessions: MockSessionsService
  readonly agents: MockAgentsService
  readonly subagents: MockSubagentsService
  readonly sandboxPolicy: MockSandboxPolicyService
  readonly workspaceChanges: MockWorkspaceChangesService
  readonly im: MockImService
  readonly agentTeams: MockAgentTeamsService
}

export interface FullMockHarnessOptions {
  /** Simulated DeepSeek Harness major/minor API profile (default `'0.4'`). */
  readonly dshVersion?: '0.3' | '0.4'
}

/**
 * Create a DSH 0.3 (`>=0.3.0-rc.3`) mock IM service:
 * - Exposes `send(chatKey, content, options)` (NO `sendMarkdown` method)
 * - Dispatches the `im/before-send` waterfall with a mutable `ImBeforeSendOutgoing` draft
 * - Returns `{ status: 'failed', dropped: true, error }` if a listener sets `draft.drop`
 * - Returns `{ status: 'confirmed', messageIds }` otherwise
 */
export function createMockImDsh03(ctx?: MockContext): MockImService {
  const sentMessages: MockImService['sentMessages'] = []
  const receipts = new Map<string, ImReceiptRecord>()

  return {
    sentMessages,
    receipts,

    setReceipt(operationId: string, receipt: ImReceiptRecord): void {
      receipts.set(operationId, receipt)
    },

    getReceipt(operationId: string): ImReceiptRecord | undefined {
      return receipts.get(operationId)
    },

    async send(chatKey, content, options): Promise<ImSendResult> {
      const draft: ImBeforeSendOutgoing = {
        chat: chatKey,
        options: {
          ...(options?.session === undefined ? {} : { session: options.session }),
          ...(options?.operationId === undefined ? {} : { operationId: options.operationId }),
        },
        original: content,
        content,
      }
      if (ctx) {
        await ctx.waterfall('im/before-send', draft, async () => {})
      }
      if (draft.drop) {
        return {
          status: 'failed',
          dropped: true,
          error: `The publication was dropped before dispatch; no message was sent: ${draft.drop}`,
        }
      }
      const msgId = `im-msg-${randomUUID().slice(0, 8)}`
      sentMessages.push({
        chatKey,
        content: draft.content,
        session: options?.session,
        operationId: options?.operationId,
      })
      if (options?.operationId) {
        receipts.set(options.operationId, {
          operationId: options.operationId,
          status: 'confirmed',
          chatKey,
          messageIds: [msgId],
          updatedAt: Date.now(),
        })
      }
      return { status: 'confirmed', messageIds: [msgId] }
    },
  }
}

/**
 * Dispatch a DSH 0.4 `agent/request-finish` waterfall on `ctx`.
 */
export async function emitRequestFinish(
  ctx: MockContext,
  payload: RequestFinishPayload | (Partial<RequestFinishPayload> & {
    readonly agent: Agent
    readonly turn: number
    readonly reason: RequestFinishPayload['reason']
  }),
  finalHandler: () => Promise<RequestFinishAction> = async () => undefined,
): Promise<RequestFinishAction> {
  const normalized: RequestFinishPayload = {
    agent: payload.agent,
    turn: payload.turn,
    step: payload.step ?? 1,
    attemptId: payload.attemptId ?? `att-${randomUUID().slice(0, 8)}`,
    config: payload.config ?? { provider: 'mock', model: 'mock' },
    reason: payload.reason,
    ...(payload.usage === undefined ? {} : { usage: payload.usage }),
    startTime: payload.startTime ?? Date.now(),
    endTime: payload.endTime ?? Date.now(),
    retryPolicy: payload.retryPolicy,
    signal: payload.signal ?? new AbortController().signal,
  }
  return await ctx.waterfall('agent/request-finish', normalized, finalHandler)
}

/**
 * Dispatch a DSH 0.3 (`>=0.3.0-rc.3`) `agent/request-error` waterfall on `ctx`.
 */
export async function emitRequestError(
  ctx: MockContext,
  payload: RequestErrorPayload,
  finalHandler: () => Promise<RequestErrorAction> = async () => undefined,
): Promise<RequestErrorAction> {
  const normalized: RequestErrorPayload = {
    agent: payload.agent,
    turn: payload.turn,
    step: payload.step,
    ...(payload.provider === undefined ? {} : { provider: payload.provider }),
    ...(payload.failure === undefined ? {} : { failure: payload.failure }),
    ...(payload.error === undefined ? {} : { error: payload.error }),
    ...(payload.retryPolicy === undefined ? {} : { retryPolicy: payload.retryPolicy }),
    signal: payload.signal ?? new AbortController().signal,
  }
  return await ctx.waterfall('agent/request-error', normalized, finalHandler)
}

/**
 * Create a pre-wired MockContext with all standard DSH 0.3 / 0.4 mock services
 * mounted (`storageDomain`, `tools`, `systemPrompt`, `tokenMeter`, `llm`,
 * `toolResultPruner`, `compaction`, `sessions`, `agents`, `subagents`,
 * `sandboxPolicy`, `workspaceChanges`, `im`, `agentTeams`).
 */
export function createFullMockHarness(options: FullMockHarnessOptions = {}): FullMockHarness {
  const ctx = createMockContext()
  const storageDomain = createInMemoryDomainFacility(ctx)
  const tools = createMockToolsService(ctx)
  const systemPrompt = createMockSystemPrompt(ctx)
  const tokenMeter = createMockTokenMeter()
  const llm = createMockLlm()
  const toolResultPruner = createMockToolResultPruner()
  const compaction = createMockCompaction()
  const sessions = createMockSessions(ctx)
  const agents = createMockAgents(ctx, sessions)
  const subagents = createMockSubagents(ctx, agents)
  const sandboxPolicy = createMockSandboxPolicy()
  const workspaceChanges = createMockWorkspaceChanges()
  const im = options.dshVersion === '0.3' ? createMockImDsh03(ctx) : createMockIm(ctx)
  const agentTeams = createMockAgentTeams()

  ctx.provide('storageDomain', storageDomain)
  ctx.provide('tools', tools)
  ctx.provide('systemPrompt', systemPrompt)
  ctx.provide('tokenMeter', tokenMeter)
  ctx.provide('llm', llm)
  ctx.provide('toolResultPruner', toolResultPruner)
  ctx.provide('compaction', compaction)
  ctx.provide('sessions', sessions)
  ctx.provide('agents', agents)
  ctx.provide('subagents', subagents)
  ctx.provide('sandboxPolicy', sandboxPolicy)
  ctx.provide('workspaceChanges', workspaceChanges)
  ctx.provide('im', im)
  ctx.provide('agentTeams', agentTeams)

  return {
    ctx,
    storageDomain,
    tools,
    systemPrompt,
    tokenMeter,
    llm,
    toolResultPruner,
    compaction,
    sessions,
    agents,
    subagents,
    sandboxPolicy,
    workspaceChanges,
    im,
    agentTeams,
  }
}
