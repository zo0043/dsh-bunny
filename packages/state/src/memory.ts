/**
 * Three-Tier Personal Memory domain (`bunny_personal_memory`) with:
 * - Repository-scoped isolation (`deriveRepoScope`)
 * - Anti-poisoning quarantine gate (`arXiv:2606.04329`) + anti-self-promotion approval guards
 * - Two-phase MemRL relevance × recency × utility retrieval & bounded EMA outcome feedback
 * - Byte-stable scoped prompt context rendering (`bunny:personal-memory`)
 *
 * @module @dsh-bunny/state/memory
 */

import { createHash, randomBytes } from 'node:crypto'
import { resolve as resolvePath } from 'node:path'
import { z as zod } from 'zod'
import { dedupeStrings, truncateSafely } from './schema.js'
import type {
  ApproveQuarantinedResult,
  DshAgent,
  DshBunnyGuardServiceLike,
  DshDomainSpec,
  DshDomainTableSpec,
  DshKvTable,
  DshPreToolDecision,
  DshRuntimeContext,
  DshToolExecution,
  DshToolGuardDenial,
  DshToolsService,
  EpisodeOutcome,
  ForgetMemoryOptions,
  ForgetMemoryResult,
  FormatPersonalMemoryOptions,
  ListQuarantinedFilter,
  MemoryEpisode,
  MemoryKind,
  MemoryOutcomeUpdate,
  MemoryProvenance,
  MemoryReward,
  ProceduralRule,
  ProfileFact,
  ProfileFactCategory,
  QuarantinedMemoryDecision,
  RecalledMemoryItem,
  RecallMemoryQuery,
  RecordEpisodeInput,
  RememberFactInput,
  ResolvedConfig,
  UpsertProcedureInput,
  WorkLedger,
} from './types.js'

/** Name of the persisted `storageDomain` owned by `@dsh-bunny/state` for Personal Memory. */
export const PERSONAL_MEMORY_DOMAIN_NAME = 'bunny_personal_memory'

/** Prompt context name registered with `ctx.systemPrompt.context()`. */
export const PERSONAL_MEMORY_CONTEXT_NAME = 'bunny:personal-memory'

/** Tool name protected by anti-self-promotion human approval & subagent hard-deny gates. */
export const MEMORY_APPROVE_TOOL_NAME = 'bunny_memory_approve_quarantined'

/** Error code returned when a delegated subagent attempts privileged memory approval. */
export const MEMORY_PRIVILEGED_DENIED_CODE = 'BUNNY_MEMORY_PRIVILEGED_DENIED'

/** Minimum clamped MemRL utility Q-score. */
export const MIN_UTILITY_SCORE = 0.1

/** Maximum clamped MemRL utility Q-score. */
export const MAX_UTILITY_SCORE = 5.0

/** Default initial MemRL utility Q-score for newly written memories. */
export const DEFAULT_UTILITY_SCORE = 1.0

/** Learning rate (alpha) for bounded EMA utility Q-score updates. */
export const MEMORY_UTILITY_EMA_ALPHA = 0.3

/** Default Top-K limit for `recallMemory`. */
export const DEFAULT_RECALL_LIMIT = 10

const RECENCY_DECAY_DAYS = 30
const MS_PER_DAY = 86_400_000

// ---------------------------------------------------------------------------
// Zod v4 Schemas & StorageDomain Spec (UNIT_NAME_RE lowercase snake_case)
// ---------------------------------------------------------------------------

/** Zod schema for `profile_facts.category`. */
export const ProfileFactCategorySchema = zod.enum([
  'preference',
  'stack',
  'constraint',
  'contact',
  'fact',
])

/** Zod schema for `profile_facts.provenance`. */
export const MemoryProvenanceSchema = zod.enum(['user_explicit', 'inferred'])

/** Zod schema for `episodes.outcome`. */
export const EpisodeOutcomeSchema = zod.enum(['passed', 'failed', 'aborted'])

/** Zod schema validating each record in `bunny_personal_memory.tables.profile_facts`. */
export const ProfileFactSchema = zod.object({
  id: zod.string().min(1),
  scope: zod.string().min(1),
  category: ProfileFactCategorySchema,
  key: zod.string().min(1),
  value: zod.string().min(1),
  confidence: zod.number().min(0).max(1).default(1),
  provenance: MemoryProvenanceSchema.default('user_explicit'),
  quarantined: zod.boolean().default(false),
  taintSources: zod.array(zod.string()).optional(),
  utilityScore: zod.number().min(0).default(DEFAULT_UTILITY_SCORE),
  recallCount: zod.number().int().nonnegative().default(0),
  createdAt: zod.number(),
  updatedAt: zod.number(),
})

/** Zod schema validating each record in `bunny_personal_memory.tables.episodes`. */
export const MemoryEpisodeSchema = zod.object({
  id: zod.string().min(1),
  sessionId: zod.string().min(1),
  scope: zod.string().min(1),
  summary: zod.string().min(1),
  outcome: EpisodeOutcomeSchema,
  reworkCount: zod.number().int().nonnegative().default(0),
  lessons: zod.array(zod.string()).default([]),
  quarantined: zod.boolean().default(false),
  taintSources: zod.array(zod.string()).optional(),
  utilityScore: zod.number().min(0).default(DEFAULT_UTILITY_SCORE),
  recallCount: zod.number().int().nonnegative().default(0),
  timestamp: zod.number(),
})

/** Zod schema validating each record in `bunny_personal_memory.tables.procedures`. */
export const ProceduralRuleSchema = zod.object({
  id: zod.string().min(1),
  scope: zod.string().min(1),
  triggerPattern: zod.string().min(1),
  ruleText: zod.string().min(1),
  successCount: zod.number().int().nonnegative().default(0),
  failureCount: zod.number().int().nonnegative().default(0),
  verified: zod.boolean().default(false),
  quarantined: zod.boolean().default(false),
  taintSources: zod.array(zod.string()).optional(),
  utilityScore: zod.number().min(0).default(DEFAULT_UTILITY_SCORE),
  createdAt: zod.number(),
  updatedAt: zod.number(),
})

/** Table spec typing for `bunny_personal_memory`. */
export interface PersonalMemoryDomainSpec extends DshDomainSpec {
  readonly name: typeof PERSONAL_MEMORY_DOMAIN_NAME
  readonly version: 1
  readonly layout: 'per-record'
  readonly invalidRecords: 'backup-and-skip'
  readonly tables: {
    readonly profile_facts: DshDomainTableSpec<string, ProfileFact>
    readonly episodes: DshDomainTableSpec<string, MemoryEpisode>
    readonly procedures: DshDomainTableSpec<string, ProceduralRule>
  }
}

/**
 * Backward-compatible StorageDomain specification for Three-Tier Personal Memory.
 * Uses `layout: 'per-record'` and `invalidRecords: 'backup-and-skip'` with
 * lowercase snake_case table names complying with DSH `UNIT_NAME_RE`.
 */
export const BUNNY_PERSONAL_MEMORY_DOMAIN_SPEC: PersonalMemoryDomainSpec = {
  name: PERSONAL_MEMORY_DOMAIN_NAME,
  version: 1,
  layout: 'per-record',
  invalidRecords: 'backup-and-skip',
  tables: {
    profile_facts: {
      valueSchema: ProfileFactSchema,
    },
    episodes: {
      valueSchema: MemoryEpisodeSchema,
    },
    procedures: {
      valueSchema: ProceduralRuleSchema,
    },
  },
}

// ---------------------------------------------------------------------------
// Pure Scope, Ranking, EMA & Formatting Helpers
// ---------------------------------------------------------------------------

/**
 * Derive a deterministic repository memory scope from `cwd`.
 * Returns `'repo:' + sha256(path.resolve(cwd)).slice(0, 12)` when `cwd` is a
 * non-empty string, or `'global'` when `cwd` is absent.
 */
export function deriveRepoScope(cwd?: string): string {
  if (typeof cwd !== 'string') return 'global'
  const trimmed = cwd.trim()
  if (trimmed.length === 0) return 'global'
  const normalized = resolvePath(trimmed)
  const digest = createHash('sha256').update(normalized).digest('hex').slice(0, 12)
  return `repo:${digest}`
}

/**
 * Resolve a caller-provided scope shorthand (`'global'`, `'repo'`, `'repo:<sha12>'`,
 * `'project:<id>'`, or `undefined`) into a concrete persisted memory scope.
 */
export function resolveMemoryScope(scope?: string, cwd?: string): string {
  if (typeof scope !== 'string' || scope.trim().length === 0) {
    return deriveRepoScope(cwd)
  }
  const trimmed = scope.trim()
  if (trimmed === 'global') return 'global'
  if (trimmed === 'repo') return deriveRepoScope(cwd)
  if (trimmed.startsWith('repo:') && trimmed.length > 'repo:'.length) return trimmed
  if (trimmed.startsWith('project:') && trimmed.length > 'project:'.length) return trimmed
  throw new Error(
    `Invalid memory scope "${scope}". Expected "global", "repo", "repo:<sha12>", or "project:<id>".`,
  )
}

/**
 * Compute the set of allowed scopes for memory recall / prompt injection:
 * always includes `'global'`, the active repository scope (from `cwd` or explicit
 * `repo:` scope), and any explicit `project:<id>` scopes.
 */
export function resolveAllowedScopes(options: {
  readonly cwd?: string
  readonly scope?: string
  readonly projectScopes?: readonly string[]
}): Set<string> {
  const allowed = new Set<string>(['global'])
  const activeRepo = deriveRepoScope(options.cwd)
  allowed.add(activeRepo)

  if (typeof options.scope === 'string' && options.scope.trim().length > 0) {
    const resolved = resolveMemoryScope(options.scope, options.cwd)
    if (resolved === 'global') {
      // Explicit `scope: 'global'` restricts away from activeRepo unless projectScopes were added.
      allowed.clear()
      allowed.add('global')
    } else {
      allowed.add(resolved)
    }
  }

  if (Array.isArray(options.projectScopes)) {
    for (const ps of options.projectScopes) {
      if (typeof ps !== 'string') continue
      const trimmed = ps.trim()
      if (trimmed.startsWith('project:') && trimmed.length > 'project:'.length) {
        allowed.add(trimmed)
      }
    }
  }

  return allowed
}

function clamp(min: number, max: number, value: number): number {
  if (!Number.isFinite(value)) return min
  if (value < min) return min
  if (value > max) return max
  return value
}

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000
}

/**
 * Compute smooth exponential recency decay in `(0.2, 1.0]` for an item of age
 * `ageDays >= 0`. Ensures recent items rank higher while proven high-utility
 * older items remain retrievable.
 */
export function computeRecencyDecay(ageDays: number): number {
  const safeDays = Number.isFinite(ageDays) && ageDays > 0 ? ageDays : 0
  return round4(0.2 + 0.8 * Math.exp(-safeDays / RECENCY_DECAY_DAYS))
}

/**
 * Update a MemRL utility Q-score via bounded exponential moving average:
 * `clamp(0.1, 5.0, prev + alpha * (target - prev))`.
 */
export function updateUtilityScoreEma(
  prevScore: number,
  reward: MemoryReward,
  alpha = MEMORY_UTILITY_EMA_ALPHA,
): number {
  const prev = clamp(MIN_UTILITY_SCORE, MAX_UTILITY_SCORE, prevScore)
  const target = reward === 'positive' ? MAX_UTILITY_SCORE : MIN_UTILITY_SCORE
  return round4(clamp(MIN_UTILITY_SCORE, MAX_UTILITY_SCORE, prev + alpha * (target - prev)))
}

const TOKEN_SPLIT_RE = /[\s,.;:!?()[\]{}<>"'`/\\|+=~-]+/

function tokenizeQuery(raw: string): string[] {
  const parts = raw
    .toLowerCase()
    .split(TOKEN_SPLIT_RE)
    .map(token => token.trim())
    .filter(token => token.length > 0)
  return dedupeStrings(parts)
}

/**
 * Phase-1 token/substring relevance scorer.
 * Returns `1.0` when `query` is omitted/empty, `0` when no query token matches,
 * and a positive weight when substring/token matches occur.
 */
export function computeMemoryRelevance(
  query: string | undefined,
  searchableText: string,
  primaryKeyText = '',
): number {
  if (typeof query !== 'string' || query.trim().length === 0) {
    return 1.0
  }
  const normalizedQuery = query.trim().toLowerCase()
  const haystack = searchableText.toLowerCase()
  const primary = primaryKeyText.toLowerCase()

  const tokens = tokenizeQuery(normalizedQuery)
  if (tokens.length === 0) return 1.0

  let matchedTokens = 0
  for (const token of tokens) {
    if (haystack.includes(token)) {
      matchedTokens += 1
    }
  }

  const exactSubstring = haystack.includes(normalizedQuery)
  if (matchedTokens === 0 && !exactSubstring) {
    return 0
  }

  const tokenRatio = matchedTokens / tokens.length
  const keyBonus = primary.length > 0 && (primary.includes(normalizedQuery) || tokens.some(t => primary.includes(t)))
    ? 0.25
    : 0
  const exactBonus = exactSubstring ? 0.5 : 0
  return round4(0.25 + 0.75 * tokenRatio + exactBonus + keyBonus)
}

function summarizeFact(fact: ProfileFact): string {
  return `[${fact.category}] ${fact.key}: ${fact.value}`
}

function summarizeProcedure(proc: ProceduralRule): string {
  const verifiedTag = proc.verified ? ' [verified]' : ''
  return `When ${proc.triggerPattern}: ${proc.ruleText}${verifiedTag}`
}

function summarizeEpisode(ep: MemoryEpisode): string {
  const reworkTag = ep.reworkCount > 0 ? `, rework=${ep.reworkCount}` : ''
  const lessonsPart = ep.lessons.length > 0 ? ` | Lessons: ${ep.lessons.join('; ')}` : ''
  return `[${ep.outcome}${reworkTag}] ${ep.summary}${lessonsPart}`
}

function cloneFact(fact: ProfileFact): ProfileFact {
  return {
    id: fact.id,
    scope: fact.scope,
    category: fact.category,
    key: fact.key,
    value: fact.value,
    confidence: fact.confidence,
    provenance: fact.provenance,
    quarantined: fact.quarantined,
    ...(fact.taintSources === undefined ? {} : { taintSources: [...fact.taintSources] }),
    utilityScore: fact.utilityScore,
    recallCount: fact.recallCount,
    createdAt: fact.createdAt,
    updatedAt: fact.updatedAt,
  }
}

function cloneEpisode(ep: MemoryEpisode): MemoryEpisode {
  return {
    id: ep.id,
    scope: ep.scope,
    sessionId: ep.sessionId,
    summary: ep.summary,
    outcome: ep.outcome,
    reworkCount: ep.reworkCount,
    lessons: [...ep.lessons],
    quarantined: ep.quarantined,
    ...(ep.taintSources === undefined ? {} : { taintSources: [...ep.taintSources] }),
    utilityScore: ep.utilityScore,
    recallCount: ep.recallCount,
    timestamp: ep.timestamp,
  }
}

function cloneProcedure(proc: ProceduralRule): ProceduralRule {
  return {
    id: proc.id,
    scope: proc.scope,
    triggerPattern: proc.triggerPattern,
    ruleText: proc.ruleText,
    successCount: proc.successCount,
    failureCount: proc.failureCount,
    verified: proc.verified,
    quarantined: proc.quarantined,
    ...(proc.taintSources === undefined ? {} : { taintSources: [...proc.taintSources] }),
    utilityScore: proc.utilityScore,
    createdAt: proc.createdAt,
    updatedAt: proc.updatedAt,
  }
}

function compareRankedItems(a: RecalledMemoryItem, b: RecalledMemoryItem): number {
  if (b.score !== a.score) return b.score - a.score
  if (b.utilityScore !== a.utilityScore) return b.utilityScore - a.utilityScore
  if (b.timestamp !== a.timestamp) return b.timestamp - a.timestamp
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}

/**
 * Pure, byte-stable formatter for `bunny:personal-memory` prompt context.
 *
 * Uses the maximum candidate timestamp as the recency reference clock so that
 * when no memory records have changed, repeated calls across steps or hours
 * produce byte-identical output (protecting provider KV prefix caches).
 * Quarantined records are unconditionally excluded.
 */
export function formatPersonalMemoryContextFromRecords(
  records: {
    readonly facts: readonly ProfileFact[]
    readonly procedures: readonly ProceduralRule[]
    readonly episodes: readonly MemoryEpisode[]
  },
  options: {
    readonly allowedScopes: ReadonlySet<string>
    readonly maxChars: number
    readonly maxFacts?: number
    readonly maxProcedures?: number
    readonly maxEpisodes?: number
  },
): string {
  const scopedFacts = records.facts.filter(f => !f.quarantined && options.allowedScopes.has(f.scope))
  const scopedProcedures = records.procedures.filter(p => !p.quarantined && options.allowedScopes.has(p.scope))
  const scopedEpisodes = records.episodes.filter(e => !e.quarantined && options.allowedScopes.has(e.scope))

  if (scopedFacts.length === 0 && scopedProcedures.length === 0 && scopedEpisodes.length === 0) {
    return ''
  }

  let refNow = 0
  for (const f of scopedFacts) if (f.updatedAt > refNow) refNow = f.updatedAt
  for (const p of scopedProcedures) if (p.updatedAt > refNow) refNow = p.updatedAt
  for (const e of scopedEpisodes) if (e.timestamp > refNow) refNow = e.timestamp

  const rankValue = (timestamp: number, utilityScore: number): number => {
    const ageDays = Math.max(0, refNow - timestamp) / MS_PER_DAY
    return round4(computeRecencyDecay(ageDays) * clamp(MIN_UTILITY_SCORE, MAX_UTILITY_SCORE, utilityScore))
  }

  const maxFacts = options.maxFacts !== undefined && options.maxFacts > 0 ? Math.floor(options.maxFacts) : 8
  const maxProcedures = options.maxProcedures !== undefined && options.maxProcedures > 0 ? Math.floor(options.maxProcedures) : 6
  const maxEpisodes = options.maxEpisodes !== undefined && options.maxEpisodes > 0 ? Math.floor(options.maxEpisodes) : 4

  const rankedFacts = [...scopedFacts]
    .sort((a, b) => {
      const diff = rankValue(b.updatedAt, b.utilityScore) - rankValue(a.updatedAt, a.utilityScore)
      if (diff !== 0) return diff
      if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
    })
    .slice(0, maxFacts)

  const rankedProcedures = [...scopedProcedures]
    .sort((a, b) => {
      const diff = rankValue(b.updatedAt, b.utilityScore) - rankValue(a.updatedAt, a.utilityScore)
      if (diff !== 0) return diff
      if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
    })
    .slice(0, maxProcedures)

  const rankedEpisodes = [...scopedEpisodes]
    .sort((a, b) => {
      const diff = rankValue(b.timestamp, b.utilityScore) - rankValue(a.timestamp, a.utilityScore)
      if (diff !== 0) return diff
      if (b.timestamp !== a.timestamp) return b.timestamp - a.timestamp
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
    })
    .slice(0, maxEpisodes)

  const lines: string[] = ['## Personal Memory (Bunny State)']

  if (rankedFacts.length > 0) {
    lines.push('### Profile Facts')
    for (const fact of rankedFacts) {
      const scopeTag = fact.scope === 'global' ? 'global' : fact.scope
      lines.push(`- [${fact.category}] ${fact.key}: ${fact.value} (${scopeTag})`)
    }
  }

  if (rankedProcedures.length > 0) {
    lines.push('### Procedural Rules')
    for (const proc of rankedProcedures) {
      const verifiedTag = proc.verified ? ' [verified]' : ''
      lines.push(`- When ${proc.triggerPattern}: ${proc.ruleText}${verifiedTag}`)
    }
  }

  if (rankedEpisodes.length > 0) {
    lines.push('### Recent Episodes')
    for (const ep of rankedEpisodes) {
      lines.push(`- ${summarizeEpisode(ep)}`)
    }
  }

  return truncateSafely(lines.join('\n'), options.maxChars)
}

// ---------------------------------------------------------------------------
// Anti-Self-Promotion Guards for `bunny_memory_approve_quarantined`
// ---------------------------------------------------------------------------

/** Compute an agent's monotone delegation depth (matching DSH `delegationDepthOf`). */
export function delegationDepthOf(agent: Pick<DshAgent, 'options' | 'session'>): number {
  const runtime = agent.options?.subagentDepth
  const safeRuntime = typeof runtime === 'number' && Number.isSafeInteger(runtime) && runtime >= 0
    ? runtime
    : 0
  const persisted = typeof agent.session?.header?.delegationDepth === 'number'
    && Number.isSafeInteger(agent.session.header.delegationDepth)
    && agent.session.header.delegationDepth >= 0
    ? agent.session.header.delegationDepth
    : 0
  return Math.max(persisted, safeRuntime)
}

/** Return `true` when `agent` is a delegated subagent (`origin === 'subagent'` or `delegationDepth >= 1`). */
export function isDelegatedSubagent(agent: Pick<DshAgent, 'options' | 'session'> | undefined): boolean {
  if (agent === undefined) return false
  if (agent.session?.header?.origin === 'subagent') return true
  return delegationDepthOf(agent) >= 1
}

function buildSubagentMemoryApprovalDenial(): DshToolGuardDenial {
  return {
    reason: `Delegated subagents are forbidden from invoking privileged memory tool "${MEMORY_APPROVE_TOOL_NAME}". Escalate to the top-level session so a human operator can review and approve quarantined memories.`,
    info: {
      name: 'BunnyMemoryPrivilegedError',
      code: MEMORY_PRIVILEGED_DENIED_CODE,
    },
  }
}

function buildHumanMemoryApprovalAsk(exec: Readonly<DshToolExecution>): Extract<DshPreToolDecision, { readonly kind: 'ask' }> {
  const obj = exec.arguments !== null && typeof exec.arguments === 'object' && !Array.isArray(exec.arguments)
    ? (exec.arguments as Record<string, unknown>)
    : {}
  const targetId = typeof obj.id === 'string' && obj.id.trim().length > 0 ? obj.id.trim() : 'unknown'
  const decision = obj.decision === 'reject' ? 'reject' : 'approve'

  if (decision === 'reject') {
    return {
      kind: 'ask',
      reason: `Human operator confirmation is required before rejecting and deleting quarantined memory "${targetId}" via ${MEMORY_APPROVE_TOOL_NAME}.`,
      displayReason: {
        en: `Reject and delete quarantined memory "${targetId}"? Confirm to permanently remove this tainted memory record.`,
        zh: `确认拒绝并删除隔离记忆 "${targetId}"？确认后将永久移除该受污染记忆条目。`,
      },
    }
  }

  return {
    kind: 'ask',
    reason: `Human operator confirmation is required before promoting quarantined memory "${targetId}" into active long-term memory via ${MEMORY_APPROVE_TOOL_NAME}.`,
    displayReason: {
      en: `Promote quarantined memory "${targetId}" into active personal memory? Review its contents and taint sources first to prevent memory poisoning.`,
      zh: `确认将隔离记忆 "${targetId}" 转正为活跃个人记忆？请先核查内容与污点来源，防止记忆投毒。`,
    },
  }
}

/**
 * Register both the `{ prepend: true }` `tools/pre-execute` human confirmation
 * gate AND the monotonic `tools.guard` subagent hard-deny backstop for
 * `bunny_memory_approve_quarantined`.
 */
export function registerMemoryApprovalGuards(
  ctx: DshRuntimeContext,
  tools: DshToolsService,
  getConfig: () => ResolvedConfig,
): () => void {
  const offGuard = typeof tools.guard === 'function'
    ? tools.guard((exec: Readonly<DshToolExecution>): DshToolGuardDenial | undefined => {
      if (exec.name !== MEMORY_APPROVE_TOOL_NAME) return undefined
      if (isDelegatedSubagent(exec.agent)) {
        return buildSubagentMemoryApprovalDenial()
      }
      return undefined
    })
    : undefined

  const offPreExecute = ctx.on(
    'tools/pre-execute',
    async (
      exec: DshToolExecution,
      next: () => Promise<DshPreToolDecision>,
    ): Promise<DshPreToolDecision> => {
      if (exec.name !== MEMORY_APPROVE_TOOL_NAME) {
        return next()
      }

      if (isDelegatedSubagent(exec.agent)) {
        const denial = buildSubagentMemoryApprovalDenial()
        return {
          kind: 'deny',
          reason: denial.reason,
          ...(denial.info === undefined ? {} : { info: denial.info }),
        }
      }

      const downstream = await next()
      // Always honor stricter downstream deny/cancel decisions first.
      if (downstream.kind === 'deny' || downstream.kind === 'cancel') {
        return downstream
      }

      if (getConfig().requireHumanApprovalForMemoryUnquarantine) {
        return buildHumanMemoryApprovalAsk(exec)
      }

      return downstream
    },
    { prepend: true },
  )

  return () => {
    offPreExecute()
    offGuard?.()
  }
}

// ---------------------------------------------------------------------------
// Personal Memory Store Controller
// ---------------------------------------------------------------------------

export interface PersonalMemoryStore {
  deriveRepoScope(cwd?: string): string
  rememberFact(input: RememberFactInput): Promise<ProfileFact>
  upsertProcedure(input: UpsertProcedureInput): Promise<ProceduralRule>
  recordEpisode(input: RecordEpisodeInput): Promise<MemoryEpisode>
  recallMemory(query?: RecallMemoryQuery): readonly RecalledMemoryItem[]
  forgetMemory(input: string | ForgetMemoryOptions): Promise<ForgetMemoryResult>
  listQuarantinedMemories(filter?: ListQuarantinedFilter): readonly RecalledMemoryItem[]
  approveQuarantinedMemory(id: string, decision: QuarantinedMemoryDecision): Promise<ApproveQuarantinedResult>
  recordMemoryOutcome(ids: readonly string[], reward: MemoryReward): Promise<readonly MemoryOutcomeUpdate[]>
  formatPersonalMemoryContext(options?: FormatPersonalMemoryOptions): string
  consolidateLedgerEpisode(sessionId: string, ledger: WorkLedger, cwd?: string): Promise<MemoryEpisode | undefined>
  markClosed(): void
}

const VALID_FACT_CATEGORIES = new Set<ProfileFactCategory>([
  'preference',
  'stack',
  'constraint',
  'contact',
  'fact',
])

const VALID_PROVENANCES = new Set<MemoryProvenance>(['user_explicit', 'inferred'])
const VALID_EPISODE_OUTCOMES = new Set<EpisodeOutcome>(['passed', 'failed', 'aborted'])

/**
 * Create the durable Three-Tier Personal Memory store backed by the three
 * `bunny_personal_memory` tables (`profile_facts`, `episodes`, `procedures`).
 */
export function createPersonalMemoryStore(options: {
  readonly profileFactsTable: DshKvTable<string, ProfileFact>
  readonly episodesTable: DshKvTable<string, MemoryEpisode>
  readonly proceduresTable: DshKvTable<string, ProceduralRule>
  readonly getConfig: () => ResolvedConfig
  readonly getBunnyGuard?: () => DshBunnyGuardServiceLike | undefined
}): PersonalMemoryStore {
  const {
    profileFactsTable,
    episodesTable,
    proceduresTable,
    getConfig,
    getBunnyGuard,
  } = options

  let writeQueue: Promise<unknown> = Promise.resolve()
  let closed = false

  const enqueueWrite = <T>(task: () => Promise<T>): Promise<T> => {
    const next = writeQueue.then(task, task)
    writeQueue = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  const ensureOpen = (): void => {
    if (closed) {
      throw new Error('bunnyState personal memory store is closed')
    }
  }

  const inspectQuarantine = (
    sessionId?: string,
    forceQuarantine?: boolean,
    explicitSources?: readonly string[],
  ): { readonly quarantined: boolean; readonly taintSources?: readonly string[] } => {
    let taintedFromGuard = false
    let guardSources: readonly string[] = []

    if (typeof sessionId === 'string' && sessionId.trim().length > 0) {
      try {
        const taint = getBunnyGuard?.()?.getTaintState?.(sessionId.trim())
        if (taint?.hasUntrustedInput === true) {
          taintedFromGuard = true
          guardSources = Array.isArray(taint.untrustedSources) ? [...taint.untrustedSources] : []
        }
      } catch {
        // Guard service inspection errors fail-safe without blocking writes.
      }
    }

    const quarantined = forceQuarantine === true || taintedFromGuard
    if (!quarantined) {
      return { quarantined: false }
    }

    const combined = dedupeStrings([
      ...guardSources,
      ...(Array.isArray(explicitSources) ? explicitSources : []),
    ])
    return {
      quarantined: true,
      taintSources: combined,
    }
  }

  const generateId = (prefix: string, table: DshKvTable<string, unknown>): string => {
    let id = `${prefix}_${randomBytes(6).toString('hex')}`
    while (table.get(id) !== undefined) {
      id = `${prefix}_${randomBytes(6).toString('hex')}`
    }
    return id
  }

  const rememberFact = (input: RememberFactInput): Promise<ProfileFact> => {
    if (!VALID_FACT_CATEGORIES.has(input.category)) {
      return Promise.reject(new Error(`Invalid profile fact category "${String(input.category)}"`))
    }
    const key = typeof input.key === 'string' ? input.key.trim() : ''
    const value = typeof input.value === 'string' ? input.value.trim() : ''
    if (key.length === 0) {
      return Promise.reject(new Error('bunnyState.rememberFact requires a non-empty key'))
    }
    if (value.length === 0) {
      return Promise.reject(new Error('bunnyState.rememberFact requires a non-empty value'))
    }
    const provenance: MemoryProvenance = input.provenance ?? 'user_explicit'
    if (!VALID_PROVENANCES.has(provenance)) {
      return Promise.reject(new Error(`Invalid memory provenance "${String(provenance)}"`))
    }
    const confidence = input.confidence === undefined
      ? 1.0
      : clamp(0, 1, input.confidence)
    let scope: string
    try {
      scope = resolveMemoryScope(input.scope, input.cwd)
    } catch (error) {
      return Promise.reject(error)
    }

    return enqueueWrite(async () => {
      ensureOpen()
      const now = Date.now()
      const q = inspectQuarantine(input.sessionId, input.forceQuarantine, input.taintSources)
      const normalizedKey = key.toLowerCase()

      const explicitId = typeof input.id === 'string' && input.id.trim().length > 0
        ? input.id.trim()
        : undefined

      let existing: ProfileFact | undefined
      if (explicitId !== undefined) {
        const byId = profileFactsTable.get(explicitId)
        // Anti-poisoning: a quarantined write must NEVER overwrite an existing clean record in-place.
        if (byId !== undefined && (!q.quarantined || byId.quarantined)) {
          existing = byId
        }
      } else {
        for (const [, candidate] of profileFactsTable.entries()) {
          if (
            candidate.scope === scope
            && candidate.category === input.category
            && candidate.key.toLowerCase() === normalizedKey
            && candidate.quarantined === q.quarantined
          ) {
            existing = candidate
            break
          }
        }
      }

      const id = existing?.id
        ?? (explicitId !== undefined && profileFactsTable.get(explicitId) === undefined
          ? explicitId
          : generateId('fact', profileFactsTable))

      const record: ProfileFact = {
        id,
        scope,
        category: input.category,
        key,
        value,
        confidence,
        provenance,
        quarantined: q.quarantined,
        ...(q.quarantined ? { taintSources: [...(q.taintSources ?? [])] } : {}),
        utilityScore: existing?.utilityScore ?? DEFAULT_UTILITY_SCORE,
        recallCount: existing?.recallCount ?? 0,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      }

      await profileFactsTable.put(id, record)
      return cloneFact(record)
    })
  }

  const upsertProcedure = (input: UpsertProcedureInput): Promise<ProceduralRule> => {
    const triggerPattern = typeof input.triggerPattern === 'string' ? input.triggerPattern.trim() : ''
    const ruleText = typeof input.ruleText === 'string' ? input.ruleText.trim() : ''
    if (triggerPattern.length === 0) {
      return Promise.reject(new Error('bunnyState.upsertProcedure requires a non-empty triggerPattern'))
    }
    if (ruleText.length === 0) {
      return Promise.reject(new Error('bunnyState.upsertProcedure requires a non-empty ruleText'))
    }
    let scope: string
    try {
      scope = resolveMemoryScope(input.scope, input.cwd)
    } catch (error) {
      return Promise.reject(error)
    }

    return enqueueWrite(async () => {
      ensureOpen()
      const now = Date.now()
      const q = inspectQuarantine(input.sessionId, input.forceQuarantine, input.taintSources)
      const normalizedTrigger = triggerPattern.toLowerCase()
      const explicitId = typeof input.id === 'string' && input.id.trim().length > 0
        ? input.id.trim()
        : undefined

      let existing: ProceduralRule | undefined
      if (explicitId !== undefined) {
        const byId = proceduresTable.get(explicitId)
        if (byId !== undefined && (!q.quarantined || byId.quarantined)) {
          existing = byId
        }
      } else {
        for (const [, candidate] of proceduresTable.entries()) {
          if (
            candidate.scope === scope
            && candidate.triggerPattern.toLowerCase() === normalizedTrigger
            && candidate.quarantined === q.quarantined
          ) {
            existing = candidate
            break
          }
        }
      }

      const id = existing?.id
        ?? (explicitId !== undefined && proceduresTable.get(explicitId) === undefined
          ? explicitId
          : generateId('proc', proceduresTable))

      const record: ProceduralRule = {
        id,
        scope,
        triggerPattern,
        ruleText,
        successCount: existing?.successCount ?? 0,
        failureCount: existing?.failureCount ?? 0,
        verified: q.quarantined ? false : (input.verified ?? existing?.verified ?? false),
        quarantined: q.quarantined,
        ...(q.quarantined ? { taintSources: [...(q.taintSources ?? [])] } : {}),
        utilityScore: existing?.utilityScore ?? DEFAULT_UTILITY_SCORE,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      }

      await proceduresTable.put(id, record)
      return cloneProcedure(record)
    })
  }

  const recordEpisode = (input: RecordEpisodeInput): Promise<MemoryEpisode> => {
    const sessionId = typeof input.sessionId === 'string' ? input.sessionId.trim() : ''
    const summary = typeof input.summary === 'string' ? input.summary.trim() : ''
    if (sessionId.length === 0) {
      return Promise.reject(new Error('bunnyState.recordEpisode requires a non-empty sessionId'))
    }
    if (summary.length === 0) {
      return Promise.reject(new Error('bunnyState.recordEpisode requires a non-empty summary'))
    }
    if (!VALID_EPISODE_OUTCOMES.has(input.outcome)) {
      return Promise.reject(new Error(`Invalid episode outcome "${String(input.outcome)}"`))
    }
    let scope: string
    try {
      scope = resolveMemoryScope(input.scope, input.cwd)
    } catch (error) {
      return Promise.reject(error)
    }

    return enqueueWrite(async () => {
      ensureOpen()
      const now = input.timestamp !== undefined && Number.isFinite(input.timestamp)
        ? input.timestamp
        : Date.now()
      const q = inspectQuarantine(sessionId, input.forceQuarantine, input.taintSources)
      const lessons = input.lessons !== undefined ? dedupeStrings(input.lessons) : []

      let existing: MemoryEpisode | undefined
      if (typeof input.id === 'string' && input.id.trim().length > 0) {
        existing = episodesTable.get(input.id.trim())
      }

      const id = existing?.id
        ?? (typeof input.id === 'string' && input.id.trim().length > 0
          ? input.id.trim()
          : generateId('ep', episodesTable))

      // Once quarantined, an episode remains quarantined until explicitly promoted via approveQuarantinedMemory.
      const quarantined = q.quarantined || existing?.quarantined === true
      const taintSources = quarantined
        ? dedupeStrings([...(existing?.taintSources ?? []), ...(q.taintSources ?? [])])
        : undefined

      const reworkCount = input.reworkCount !== undefined && Number.isInteger(input.reworkCount) && input.reworkCount >= 0
        ? input.reworkCount
        : (existing?.reworkCount ?? 0)

      const record: MemoryEpisode = {
        id,
        sessionId,
        scope,
        summary,
        outcome: input.outcome,
        reworkCount,
        lessons: existing !== undefined && lessons.length === 0 ? [...existing.lessons] : lessons,
        quarantined,
        ...(quarantined ? { taintSources: [...(taintSources ?? [])] } : {}),
        utilityScore: existing?.utilityScore ?? DEFAULT_UTILITY_SCORE,
        recallCount: existing?.recallCount ?? 0,
        timestamp: now,
      }

      await episodesTable.put(id, record)
      return cloneEpisode(record)
    })
  }

  const consolidateLedgerEpisode = (
    sessionId: string,
    ledger: WorkLedger,
    cwd?: string,
  ): Promise<MemoryEpisode | undefined> => {
    if (closed) return Promise.resolve(undefined)
    const cfg = getConfig()
    if (!cfg.personalMemoryEnabled || !cfg.autoConsolidateEpisodes) {
      return Promise.resolve(undefined)
    }
    if (ledger.verificationStatus !== 'passed' && ledger.verificationStatus !== 'failed') {
      return Promise.resolve(undefined)
    }
    const goal = ledger.goal.trim()
    if (goal.length === 0) {
      return Promise.resolve(undefined)
    }

    const scope = deriveRepoScope(cwd)
    const episodeId = `ep_sess_${createHash('sha256').update(`${sessionId}:${scope}`).digest('hex').slice(0, 12)}`
    const existing = episodesTable.get(episodeId)
    const outcome: EpisodeOutcome = ledger.verificationStatus
    const prevRework = existing?.reworkCount ?? 0
    const reworkCount = outcome === 'failed' ? prevRework + 1 : prevRework

    const detailSuffix = ledger.verificationDetails && ledger.verificationDetails.trim().length > 0
      ? ` — ${ledger.verificationDetails.trim()}`
      : ''
    const summary = `${goal}${detailSuffix}`

    const candidateLessons: string[] = [
      ...(existing?.lessons ?? []),
      ...ledger.blockers,
      ...(outcome === 'failed' && ledger.verificationDetails ? [ledger.verificationDetails] : []),
      ...(ledger.notes.trim().length > 0 ? [ledger.notes.trim()] : []),
    ]
    const lessons = dedupeStrings(candidateLessons).slice(0, 8)

    return recordEpisode({
      id: episodeId,
      sessionId,
      scope,
      summary,
      outcome,
      reworkCount,
      lessons,
    })
  }

  const recallMemory = (query: RecallMemoryQuery = {}): readonly RecalledMemoryItem[] => {
    if (closed) return []
    const allowedScopes = resolveAllowedScopes({
      cwd: query.cwd,
      scope: query.scope,
      projectScopes: query.projectScopes,
    })
    const includeQuarantined = query.includeQuarantined === true
    const allowedKinds: ReadonlySet<MemoryKind> =
      query.kinds !== undefined && query.kinds.length > 0
        ? new Set(query.kinds)
        : new Set<MemoryKind>(['profile', 'episode', 'procedure'])
    const sinceTimestamp = typeof query.sinceTimestamp === 'number' && Number.isFinite(query.sinceTimestamp)
      ? query.sinceTimestamp
      : undefined
    const now = typeof query.now === 'number' && Number.isFinite(query.now)
      ? query.now
      : Date.now()
    const limit = typeof query.limit === 'number' && Number.isInteger(query.limit) && query.limit > 0
      ? query.limit
      : DEFAULT_RECALL_LIMIT

    const candidates: RecalledMemoryItem[] = []

    if (allowedKinds.has('profile')) {
      for (const [, fact] of profileFactsTable.entries()) {
        if (!allowedScopes.has(fact.scope)) continue
        if (fact.quarantined && !includeQuarantined) continue
        if (sinceTimestamp !== undefined && fact.updatedAt < sinceTimestamp) continue
        const relevance = computeMemoryRelevance(
          query.query,
          `${fact.category} ${fact.key} ${fact.value}`,
          `${fact.category} ${fact.key}`,
        )
        if (relevance <= 0) continue
        const recency = computeRecencyDecay(Math.max(0, now - fact.updatedAt) / MS_PER_DAY)
        const utility = clamp(MIN_UTILITY_SCORE, MAX_UTILITY_SCORE, fact.utilityScore)
        const score = round4(relevance * recency * utility)
        const cloned = cloneFact(fact)
        candidates.push({
          kind: 'profile',
          id: cloned.id,
          scope: cloned.scope,
          score,
          relevance,
          recency,
          utilityScore: cloned.utilityScore,
          quarantined: cloned.quarantined,
          ...(cloned.taintSources === undefined ? {} : { taintSources: [...cloned.taintSources] }),
          timestamp: cloned.updatedAt,
          summaryText: summarizeFact(cloned),
          fact: cloned,
        })
      }
    }

    if (allowedKinds.has('procedure')) {
      for (const [, proc] of proceduresTable.entries()) {
        if (!allowedScopes.has(proc.scope)) continue
        if (proc.quarantined && !includeQuarantined) continue
        if (sinceTimestamp !== undefined && proc.updatedAt < sinceTimestamp) continue
        const relevance = computeMemoryRelevance(
          query.query,
          `${proc.triggerPattern} ${proc.ruleText}`,
          proc.triggerPattern,
        )
        if (relevance <= 0) continue
        const recency = computeRecencyDecay(Math.max(0, now - proc.updatedAt) / MS_PER_DAY)
        const utility = clamp(MIN_UTILITY_SCORE, MAX_UTILITY_SCORE, proc.utilityScore)
        const score = round4(relevance * recency * utility)
        const cloned = cloneProcedure(proc)
        candidates.push({
          kind: 'procedure',
          id: cloned.id,
          scope: cloned.scope,
          score,
          relevance,
          recency,
          utilityScore: cloned.utilityScore,
          quarantined: cloned.quarantined,
          ...(cloned.taintSources === undefined ? {} : { taintSources: [...cloned.taintSources] }),
          timestamp: cloned.updatedAt,
          summaryText: summarizeProcedure(cloned),
          procedure: cloned,
        })
      }
    }

    if (allowedKinds.has('episode')) {
      for (const [, ep] of episodesTable.entries()) {
        if (!allowedScopes.has(ep.scope)) continue
        if (ep.quarantined && !includeQuarantined) continue
        if (sinceTimestamp !== undefined && ep.timestamp < sinceTimestamp) continue
        const relevance = computeMemoryRelevance(
          query.query,
          `${ep.summary} ${ep.outcome} ${ep.lessons.join(' ')}`,
          ep.summary,
        )
        if (relevance <= 0) continue
        const recency = computeRecencyDecay(Math.max(0, now - ep.timestamp) / MS_PER_DAY)
        const utility = clamp(MIN_UTILITY_SCORE, MAX_UTILITY_SCORE, ep.utilityScore)
        const score = round4(relevance * recency * utility)
        const cloned = cloneEpisode(ep)
        candidates.push({
          kind: 'episode',
          id: cloned.id,
          scope: cloned.scope,
          score,
          relevance,
          recency,
          utilityScore: cloned.utilityScore,
          quarantined: cloned.quarantined,
          ...(cloned.taintSources === undefined ? {} : { taintSources: [...cloned.taintSources] }),
          timestamp: cloned.timestamp,
          summaryText: summarizeEpisode(cloned),
          episode: cloned,
        })
      }
    }

    candidates.sort(compareRankedItems)
    return candidates.slice(0, limit)
  }

  const listQuarantinedMemories = (filter: ListQuarantinedFilter = {}): readonly RecalledMemoryItem[] => {
    if (closed) return []
    const hasScopeFilter = filter.scope !== undefined
      || filter.cwd !== undefined
      || (filter.projectScopes !== undefined && filter.projectScopes.length > 0)
    const allowedScopes = hasScopeFilter
      ? resolveAllowedScopes({
        cwd: filter.cwd,
        scope: filter.scope,
        projectScopes: filter.projectScopes,
      })
      : undefined
    const allowedKinds: ReadonlySet<MemoryKind> =
      filter.kinds !== undefined && filter.kinds.length > 0
        ? new Set(filter.kinds)
        : new Set<MemoryKind>(['profile', 'episode', 'procedure'])
    const limit = typeof filter.limit === 'number' && Number.isInteger(filter.limit) && filter.limit > 0
      ? filter.limit
      : 50

    const items: RecalledMemoryItem[] = []

    if (allowedKinds.has('profile')) {
      for (const [, fact] of profileFactsTable.entries()) {
        if (!fact.quarantined) continue
        if (allowedScopes !== undefined && !allowedScopes.has(fact.scope)) continue
        const cloned = cloneFact(fact)
        items.push({
          kind: 'profile',
          id: cloned.id,
          scope: cloned.scope,
          score: cloned.utilityScore,
          relevance: 1,
          recency: 1,
          utilityScore: cloned.utilityScore,
          quarantined: true,
          ...(cloned.taintSources === undefined ? {} : { taintSources: [...cloned.taintSources] }),
          timestamp: cloned.updatedAt,
          summaryText: summarizeFact(cloned),
          fact: cloned,
        })
      }
    }

    if (allowedKinds.has('procedure')) {
      for (const [, proc] of proceduresTable.entries()) {
        if (!proc.quarantined) continue
        if (allowedScopes !== undefined && !allowedScopes.has(proc.scope)) continue
        const cloned = cloneProcedure(proc)
        items.push({
          kind: 'procedure',
          id: cloned.id,
          scope: cloned.scope,
          score: cloned.utilityScore,
          relevance: 1,
          recency: 1,
          utilityScore: cloned.utilityScore,
          quarantined: true,
          ...(cloned.taintSources === undefined ? {} : { taintSources: [...cloned.taintSources] }),
          timestamp: cloned.updatedAt,
          summaryText: summarizeProcedure(cloned),
          procedure: cloned,
        })
      }
    }

    if (allowedKinds.has('episode')) {
      for (const [, ep] of episodesTable.entries()) {
        if (!ep.quarantined) continue
        if (allowedScopes !== undefined && !allowedScopes.has(ep.scope)) continue
        const cloned = cloneEpisode(ep)
        items.push({
          kind: 'episode',
          id: cloned.id,
          scope: cloned.scope,
          score: cloned.utilityScore,
          relevance: 1,
          recency: 1,
          utilityScore: cloned.utilityScore,
          quarantined: true,
          ...(cloned.taintSources === undefined ? {} : { taintSources: [...cloned.taintSources] }),
          timestamp: cloned.timestamp,
          summaryText: summarizeEpisode(cloned),
          episode: cloned,
        })
      }
    }

    items.sort((a, b) => {
      if (b.timestamp !== a.timestamp) return b.timestamp - a.timestamp
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
    })
    return items.slice(0, limit)
  }

  const forgetMemory = (input: string | ForgetMemoryOptions): Promise<ForgetMemoryResult> => {
    const opts: ForgetMemoryOptions = typeof input === 'string' ? { id: input } : input
    return enqueueWrite(async () => {
      ensureOpen()

      if (typeof opts.id === 'string' && opts.id.trim().length > 0) {
        const targetId = opts.id.trim()
        if (profileFactsTable.get(targetId) !== undefined) {
          await profileFactsTable.delete(targetId)
          return { deleted: true, deletedCount: 1, deletedIds: [targetId] }
        }
        if (proceduresTable.get(targetId) !== undefined) {
          await proceduresTable.delete(targetId)
          return { deleted: true, deletedCount: 1, deletedIds: [targetId] }
        }
        if (episodesTable.get(targetId) !== undefined) {
          await episodesTable.delete(targetId)
          return { deleted: true, deletedCount: 1, deletedIds: [targetId] }
        }
        return { deleted: false, deletedCount: 0, deletedIds: [] }
      }

      if (opts.clearScoped !== true) {
        return { deleted: false, deletedCount: 0, deletedIds: [] }
      }

      const targetScope = resolveMemoryScope(opts.scope, opts.cwd)
      const allowedKinds: ReadonlySet<MemoryKind> =
        opts.kinds !== undefined && opts.kinds.length > 0
          ? new Set(opts.kinds)
          : new Set<MemoryKind>(['profile', 'episode', 'procedure'])

      const deletedIds: string[] = []

      if (allowedKinds.has('profile')) {
        const ids: string[] = []
        for (const [id, fact] of profileFactsTable.entries()) {
          if (fact.scope === targetScope) ids.push(id)
        }
        if (ids.length > 0) {
          await profileFactsTable.deleteMany(ids)
          deletedIds.push(...ids)
        }
      }

      if (allowedKinds.has('procedure')) {
        const ids: string[] = []
        for (const [id, proc] of proceduresTable.entries()) {
          if (proc.scope === targetScope) ids.push(id)
        }
        if (ids.length > 0) {
          await proceduresTable.deleteMany(ids)
          deletedIds.push(...ids)
        }
      }

      if (allowedKinds.has('episode')) {
        const ids: string[] = []
        for (const [id, ep] of episodesTable.entries()) {
          if (ep.scope === targetScope) ids.push(id)
        }
        if (ids.length > 0) {
          await episodesTable.deleteMany(ids)
          deletedIds.push(...ids)
        }
      }

      return {
        deleted: deletedIds.length > 0,
        deletedCount: deletedIds.length,
        deletedIds,
      }
    })
  }

  const approveQuarantinedMemory = (
    id: string,
    decision: QuarantinedMemoryDecision,
  ): Promise<ApproveQuarantinedResult> => {
    const targetId = typeof id === 'string' ? id.trim() : ''
    if (targetId.length === 0) {
      return Promise.reject(new Error('bunnyState.approveQuarantinedMemory requires a non-empty id'))
    }
    if (decision !== 'approve' && decision !== 'reject') {
      return Promise.reject(new Error(`Invalid quarantine decision "${String(decision)}"`))
    }

    return enqueueWrite(async () => {
      ensureOpen()
      const now = Date.now()

      const fact = profileFactsTable.get(targetId)
      if (fact !== undefined) {
        if (!fact.quarantined) {
          return {
            found: true,
            id: targetId,
            decision,
            status: decision === 'approve' ? 'already_active' : 'not_quarantined',
            kind: 'profile',
            scope: fact.scope,
            quarantined: false,
            fact: cloneFact(fact),
          }
        }
        if (decision === 'reject') {
          await profileFactsTable.delete(targetId)
          return {
            found: true,
            id: targetId,
            decision,
            status: 'rejected',
            kind: 'profile',
            scope: fact.scope,
            quarantined: true,
            fact: cloneFact(fact),
          }
        }
        // Supersede any existing clean fact with the exact same (scope, category, key).
        const normalizedKey = fact.key.toLowerCase()
        const supersededIds: string[] = []
        for (const [otherId, other] of profileFactsTable.entries()) {
          if (
            otherId !== targetId
            && !other.quarantined
            && other.scope === fact.scope
            && other.category === fact.category
            && other.key.toLowerCase() === normalizedKey
          ) {
            supersededIds.push(otherId)
          }
        }
        if (supersededIds.length > 0) {
          await profileFactsTable.deleteMany(supersededIds)
        }
        const promoted: ProfileFact = {
          id: fact.id,
          scope: fact.scope,
          category: fact.category,
          key: fact.key,
          value: fact.value,
          confidence: fact.confidence,
          provenance: fact.provenance,
          quarantined: false,
          utilityScore: fact.utilityScore,
          recallCount: fact.recallCount,
          createdAt: fact.createdAt,
          updatedAt: now,
        }
        await profileFactsTable.put(targetId, promoted)
        return {
          found: true,
          id: targetId,
          decision,
          status: 'approved',
          kind: 'profile',
          scope: promoted.scope,
          quarantined: false,
          fact: cloneFact(promoted),
        }
      }

      const proc = proceduresTable.get(targetId)
      if (proc !== undefined) {
        if (!proc.quarantined) {
          return {
            found: true,
            id: targetId,
            decision,
            status: decision === 'approve' ? 'already_active' : 'not_quarantined',
            kind: 'procedure',
            scope: proc.scope,
            quarantined: false,
            procedure: cloneProcedure(proc),
          }
        }
        if (decision === 'reject') {
          await proceduresTable.delete(targetId)
          return {
            found: true,
            id: targetId,
            decision,
            status: 'rejected',
            kind: 'procedure',
            scope: proc.scope,
            quarantined: true,
            procedure: cloneProcedure(proc),
          }
        }
        const normalizedTrigger = proc.triggerPattern.toLowerCase()
        const supersededIds: string[] = []
        for (const [otherId, other] of proceduresTable.entries()) {
          if (
            otherId !== targetId
            && !other.quarantined
            && other.scope === proc.scope
            && other.triggerPattern.toLowerCase() === normalizedTrigger
          ) {
            supersededIds.push(otherId)
          }
        }
        if (supersededIds.length > 0) {
          await proceduresTable.deleteMany(supersededIds)
        }
        const promoted: ProceduralRule = {
          id: proc.id,
          scope: proc.scope,
          triggerPattern: proc.triggerPattern,
          ruleText: proc.ruleText,
          successCount: proc.successCount,
          failureCount: proc.failureCount,
          verified: true,
          quarantined: false,
          utilityScore: proc.utilityScore,
          createdAt: proc.createdAt,
          updatedAt: now,
        }
        await proceduresTable.put(targetId, promoted)
        return {
          found: true,
          id: targetId,
          decision,
          status: 'approved',
          kind: 'procedure',
          scope: promoted.scope,
          quarantined: false,
          procedure: cloneProcedure(promoted),
        }
      }

      const ep = episodesTable.get(targetId)
      if (ep !== undefined) {
        if (!ep.quarantined) {
          return {
            found: true,
            id: targetId,
            decision,
            status: decision === 'approve' ? 'already_active' : 'not_quarantined',
            kind: 'episode',
            scope: ep.scope,
            quarantined: false,
            episode: cloneEpisode(ep),
          }
        }
        if (decision === 'reject') {
          await episodesTable.delete(targetId)
          return {
            found: true,
            id: targetId,
            decision,
            status: 'rejected',
            kind: 'episode',
            scope: ep.scope,
            quarantined: true,
            episode: cloneEpisode(ep),
          }
        }
        const promoted: MemoryEpisode = {
          id: ep.id,
          sessionId: ep.sessionId,
          scope: ep.scope,
          summary: ep.summary,
          outcome: ep.outcome,
          reworkCount: ep.reworkCount,
          lessons: [...ep.lessons],
          quarantined: false,
          utilityScore: ep.utilityScore,
          recallCount: ep.recallCount,
          timestamp: ep.timestamp,
        }
        await episodesTable.put(targetId, promoted)
        return {
          found: true,
          id: targetId,
          decision,
          status: 'approved',
          kind: 'episode',
          scope: promoted.scope,
          quarantined: false,
          episode: cloneEpisode(promoted),
        }
      }

      return {
        found: false,
        id: targetId,
        decision,
        status: 'not_found',
      }
    })
  }

  const recordMemoryOutcome = (
    ids: readonly string[],
    reward: MemoryReward,
  ): Promise<readonly MemoryOutcomeUpdate[]> => {
    if (reward !== 'positive' && reward !== 'negative') {
      return Promise.reject(new Error(`Invalid memory reward "${String(reward)}"`))
    }
    const cleanedIds = dedupeStrings(ids)
    if (cleanedIds.length === 0) return Promise.resolve([])

    return enqueueWrite(async () => {
      ensureOpen()
      const now = Date.now()
      const updates: MemoryOutcomeUpdate[] = []

      for (const id of cleanedIds) {
        const fact = profileFactsTable.get(id)
        if (fact !== undefined) {
          const nextUtility = updateUtilityScoreEma(fact.utilityScore, reward)
          const updated: ProfileFact = {
            ...cloneFact(fact),
            utilityScore: nextUtility,
            recallCount: fact.recallCount + 1,
            updatedAt: now,
          }
          await profileFactsTable.put(id, updated)
          updates.push({
            id,
            kind: 'profile',
            previousUtilityScore: fact.utilityScore,
            utilityScore: nextUtility,
          })
          continue
        }

        const proc = proceduresTable.get(id)
        if (proc !== undefined) {
          const nextUtility = updateUtilityScoreEma(proc.utilityScore, reward)
          const updated: ProceduralRule = {
            ...cloneProcedure(proc),
            utilityScore: nextUtility,
            successCount: reward === 'positive' ? proc.successCount + 1 : proc.successCount,
            failureCount: reward === 'negative' ? proc.failureCount + 1 : proc.failureCount,
            updatedAt: now,
          }
          await proceduresTable.put(id, updated)
          updates.push({
            id,
            kind: 'procedure',
            previousUtilityScore: proc.utilityScore,
            utilityScore: nextUtility,
          })
          continue
        }

        const ep = episodesTable.get(id)
        if (ep !== undefined) {
          const nextUtility = updateUtilityScoreEma(ep.utilityScore, reward)
          const updated: MemoryEpisode = {
            ...cloneEpisode(ep),
            utilityScore: nextUtility,
            recallCount: ep.recallCount + 1,
          }
          await episodesTable.put(id, updated)
          updates.push({
            id,
            kind: 'episode',
            previousUtilityScore: ep.utilityScore,
            utilityScore: nextUtility,
          })
        }
      }

      return updates
    })
  }

  const formatPersonalMemoryContext = (opts: FormatPersonalMemoryOptions = {}): string => {
    if (closed) return ''
    const cfg = getConfig()
    const maxChars = opts.maxChars !== undefined && Number.isFinite(opts.maxChars) && opts.maxChars > 0
      ? Math.floor(opts.maxChars)
      : cfg.maxMemoryContextChars

    const allowedScopes = resolveAllowedScopes({
      cwd: opts.cwd,
      scope: opts.scope,
      projectScopes: opts.projectScopes,
    })

    const facts: ProfileFact[] = []
    for (const [, f] of profileFactsTable.entries()) facts.push(f)
    const procedures: ProceduralRule[] = []
    for (const [, p] of proceduresTable.entries()) procedures.push(p)
    const episodes: MemoryEpisode[] = []
    for (const [, e] of episodesTable.entries()) episodes.push(e)

    return formatPersonalMemoryContextFromRecords(
      { facts, procedures, episodes },
      {
        allowedScopes,
        maxChars,
        ...(opts.maxFacts === undefined ? {} : { maxFacts: opts.maxFacts }),
        ...(opts.maxProcedures === undefined ? {} : { maxProcedures: opts.maxProcedures }),
        ...(opts.maxEpisodes === undefined ? {} : { maxEpisodes: opts.maxEpisodes }),
      },
    )
  }

  return {
    deriveRepoScope,
    rememberFact,
    upsertProcedure,
    recordEpisode,
    recallMemory,
    forgetMemory,
    listQuarantinedMemories,
    approveQuarantinedMemory,
    recordMemoryOutcome,
    formatPersonalMemoryContext,
    consolidateLedgerEpisode,
    markClosed(): void {
      closed = true
    },
  }
}
