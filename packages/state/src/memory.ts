/**
 * Three-Tier Personal Memory domain (`bunny_personal_memory`) with:
 * - Repository-scoped isolation (`deriveRepoScope`)
 * - Anti-poisoning quarantine gate (`arXiv:2606.04329`) + anti-self-promotion/deletion approval guards
 * - Hybrid BM25 (English/code + CJK unigrams/bigrams) + pluggable dense embedding retrieval
 * - Automatic normalized-key conflict deduplication, supersession & clause merging
 * - TTL decay (`expiresAt` / `memoryTtlDays`), pinning immunity, and per-scope capacity-capped pruning
 * - Two-phase MemRL relevance × recency × utility retrieval & bounded EMA outcome feedback
 * - Byte-stable scoped prompt context rendering (`bunny:personal-memory`)
 *
 * @module @dsh-bunny/state/memory
 */

import { createHash, randomBytes } from 'node:crypto'
import { resolve as resolvePath } from 'node:path'
import { z as zod } from 'zod'
import { dedupeStrings, toSafeStorageKey, truncateSafely } from './schema.js'
import type {
  ApproveQuarantinedResult,
  Bm25Document,
  Bm25Options,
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
  MemoryConflictHistoryEntry,
  MemoryConflictReason,
  MemoryConflictResolution,
  MemoryEmbedder,
  MemoryEpisode,
  MemoryKind,
  MemoryOutcomeUpdate,
  MemoryProvenance,
  MemoryPruneOptions,
  MemoryPruneResult,
  MemoryReward,
  MemoryStats,
  MemoryStatsQuery,
  ProceduralRule,
  ProfileFact,
  ProfileFactCategory,
  QuarantinedMemoryDecision,
  RecalledMemoryItem,
  RecallMemoryQuery,
  RecordEpisodeInput,
  RememberFactInput,
  RememberFactResult,
  ResolvedConfig,
  UpsertProcedureInput,
  UpsertProcedureResult,
  WorkLedger,
} from './types.js'

/** Name of the persisted `storageDomain` owned by `@dsh-bunny/state` for Personal Memory. */
export const PERSONAL_MEMORY_DOMAIN_NAME = 'bunny_personal_memory'

/** Prompt context name registered with `ctx.systemPrompt.context()`. */
export const PERSONAL_MEMORY_CONTEXT_NAME = 'bunny:personal-memory'

/** Tool name protected by anti-self-promotion human approval & subagent hard-deny gates. */
export const MEMORY_APPROVE_TOOL_NAME = 'bunny_memory_approve_quarantined'

/** Tool name for TTL / capacity-capped memory pruning (mutating calls are human-gated & subagent-denied). */
export const MEMORY_PRUNE_TOOL_NAME = 'bunny_memory_prune'

/** Error code returned when a delegated subagent attempts privileged memory approval or mutating pruning. */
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

/** Maximum number of conflict history entries retained on a single memory record. */
export const MAX_CONFLICT_HISTORY_ENTRIES = 5

/** Standard BM25 term-frequency saturation parameter `k1`. */
export const BM25_K1 = 1.2

/** Standard BM25 document-length normalization parameter `b`. */
export const BM25_B = 0.75

/** Maximum number of tokenized document/query entries cached for BM25 scoring. */
export const BM25_TOKEN_CACHE_MAX_ENTRIES = 2048

const BM25_TOKEN_CACHE_MAX_TEXT_CHARS = 16_384
const REPO_SCOPE_CACHE_MAX_ENTRIES = 256
const PROMPT_CONTEXT_CACHE_MAX_ENTRIES = 32
const PRUNE_CHECK_THROTTLE_MS = 60_000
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

/** Zod schema for conflict replacement reason entries. */
export const MemoryConflictReasonSchema = zod.enum(['superseded', 'merged', 'unquarantined'])

/** Zod schema for a single bounded conflict history entry. */
export const MemoryConflictHistoryEntrySchema = zod.object({
  previousValue: zod.string(),
  replacedAt: zod.number(),
  reason: MemoryConflictReasonSchema,
})

/** Zod schema validating each record in `bunny_personal_memory.tables.profile_facts`. */
export const ProfileFactSchema = zod.object({
  id: zod.string().min(1),
  scope: zod.string().min(1),
  category: ProfileFactCategorySchema,
  key: zod.string().min(1),
  normalizedKey: zod.string().min(1).optional(),
  value: zod.string().min(1),
  confidence: zod.number().min(0).max(1).default(1),
  provenance: MemoryProvenanceSchema.default('user_explicit'),
  quarantined: zod.boolean().default(false),
  taintSources: zod.array(zod.string()).optional(),
  utilityScore: zod.number().min(0).default(DEFAULT_UTILITY_SCORE),
  recallCount: zod.number().int().nonnegative().default(0),
  revision: zod.number().int().min(1).default(1),
  conflictHistory: zod.array(MemoryConflictHistoryEntrySchema).optional(),
  pinned: zod.boolean().default(false),
  expiresAt: zod.number().optional(),
  embedding: zod.array(zod.number()).optional(),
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
  pinned: zod.boolean().default(false),
  expiresAt: zod.number().optional(),
  embedding: zod.array(zod.number()).optional(),
  timestamp: zod.number(),
})

/** Zod schema validating each record in `bunny_personal_memory.tables.procedures`. */
export const ProceduralRuleSchema = zod.object({
  id: zod.string().min(1),
  scope: zod.string().min(1),
  triggerPattern: zod.string().min(1),
  normalizedKey: zod.string().min(1).optional(),
  ruleText: zod.string().min(1),
  successCount: zod.number().int().nonnegative().default(0),
  failureCount: zod.number().int().nonnegative().default(0),
  verified: zod.boolean().default(false),
  quarantined: zod.boolean().default(false),
  taintSources: zod.array(zod.string()).optional(),
  utilityScore: zod.number().min(0).default(DEFAULT_UTILITY_SCORE),
  revision: zod.number().int().min(1).default(1),
  conflictHistory: zod.array(MemoryConflictHistoryEntrySchema).optional(),
  pinned: zod.boolean().default(false),
  expiresAt: zod.number().optional(),
  embedding: zod.array(zod.number()).optional(),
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
// Pure Scope, Key Normalization, BM25, Cosine, EMA & Formatting Helpers
// ---------------------------------------------------------------------------

const repoScopeCache = new Map<string, string>()

/**
 * Derive a deterministic repository memory scope from `cwd`.
 * Returns `'repo:' + sha256(path.resolve(cwd)).slice(0, 12)` when `cwd` is a
 * non-empty string, or `'global'` when `cwd` is absent.
 */
export function deriveRepoScope(cwd?: string): string {
  if (typeof cwd !== 'string') return 'global'
  const trimmed = cwd.trim()
  if (trimmed.length === 0) return 'global'
  const isCleanAbsolute =
    trimmed.startsWith('/')
    && trimmed.length > 1
    && !trimmed.endsWith('/')
    && !trimmed.includes('/.')
    && !trimmed.includes('//')
  const normalized = isCleanAbsolute ? trimmed : resolvePath(trimmed)
  const hit = repoScopeCache.get(normalized)
  if (hit !== undefined) {
    repoScopeCache.delete(normalized)
    repoScopeCache.set(normalized, hit)
    return hit
  }
  const digest = createHash('sha256').update(normalized).digest('hex').slice(0, 12)
  const scope = `repo:${digest}`
  if (repoScopeCache.size >= REPO_SCOPE_CACHE_MAX_ENTRIES) {
    const oldest = repoScopeCache.keys().next().value
    if (oldest !== undefined) repoScopeCache.delete(oldest)
  }
  repoScopeCache.set(normalized, scope)
  return scope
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

/**
 * Normalize a memory key or procedural trigger pattern so separator variants
 * (`'package-manager'`, `'package_manager'`, `'Package Manager'`) resolve to
 * the identical canonical key `'package_manager'`.
 */
export function normalizeMemoryKey(raw: string): string {
  if (typeof raw !== 'string') return ''
  const trimmed = raw.trim()
  if (trimmed.length === 0) return ''
  const normalized = trimmed
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '_')
    .replace(/^_+|_+$/g, '')
  return normalized.length > 0 ? normalized : trimmed.toLowerCase()
}

function normalizeComparableValue(raw: string): string {
  return raw.trim().replace(/\s+/g, ' ').toLowerCase()
}

/**
 * Merge two memory values by deduplicating semicolon-delimited clauses
 * case-insensitively while preserving existing clause order and casing.
 */
export function mergeMemoryClauses(existingValue: string, incomingValue: string): string {
  const seen = new Set<string>()
  const clauses: string[] = []
  for (const source of [existingValue, incomingValue]) {
    for (const part of source.split(/\s*;\s*/)) {
      const cleaned = part.trim()
      if (cleaned.length === 0) continue
      const key = normalizeComparableValue(cleaned)
      if (seen.has(key)) continue
      seen.add(key)
      clauses.push(cleaned)
    }
  }
  return clauses.join('; ')
}

function appendConflictHistory(
  existing: readonly MemoryConflictHistoryEntry[] | undefined,
  previousValue: string,
  replacedAt: number,
  reason: MemoryConflictReason,
): MemoryConflictHistoryEntry[] {
  const base = Array.isArray(existing)
    ? existing.map(entry => ({
      previousValue: entry.previousValue,
      replacedAt: entry.replacedAt,
      reason: entry.reason,
    }))
    : []
  base.push({ previousValue, replacedAt, reason })
  return base.length > MAX_CONFLICT_HISTORY_ENTRIES
    ? base.slice(-MAX_CONFLICT_HISTORY_ENTRIES)
    : base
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

const BM25_SEGMENT_RE = /([\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]+)|([\p{L}\p{N}]+)/gu

interface CachedBm25DocTokens {
  readonly tokens: readonly string[]
  readonly tf: ReadonlyMap<string, number>
  readonly dl: number
  readonly lowerText: string
}

const EMPTY_BM25_DOC_TOKENS: CachedBm25DocTokens = {
  tokens: [],
  tf: new Map<string, number>(),
  dl: 0,
  lowerText: '',
}

const bm25TokenCache = new Map<string, CachedBm25DocTokens>()

function tokenizeUncachedForBm25(text: string): string[] {
  const splitCamel = text
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()

  const tokens: string[] = []
  BM25_SEGMENT_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = BM25_SEGMENT_RE.exec(splitCamel)) !== null) {
    const cjkRun = match[1]
    if (cjkRun !== undefined) {
      const chars = Array.from(cjkRun)
      for (let i = 0; i < chars.length; i += 1) {
        tokens.push(chars[i]!)
        if (i + 1 < chars.length) {
          tokens.push(`${chars[i]!}${chars[i + 1]!}`)
        }
      }
      continue
    }
    const word = match[2]
    if (word !== undefined && word.length > 0) {
      tokens.push(word)
    }
  }
  return tokens
}

function getCachedBm25DocTokens(text: string): CachedBm25DocTokens {
  if (typeof text !== 'string' || text.length === 0) return EMPTY_BM25_DOC_TOKENS

  const canCache = text.length <= BM25_TOKEN_CACHE_MAX_TEXT_CHARS
  if (canCache) {
    const hit = bm25TokenCache.get(text)
    if (hit !== undefined) {
      bm25TokenCache.delete(text)
      bm25TokenCache.set(text, hit)
      return hit
    }
  }

  const tokens = tokenizeUncachedForBm25(text)
  const tf = new Map<string, number>()
  for (const token of tokens) {
    tf.set(token, (tf.get(token) ?? 0) + 1)
  }
  const entry: CachedBm25DocTokens = {
    tokens,
    tf,
    dl: tokens.length,
    lowerText: text.toLowerCase(),
  }

  if (canCache) {
    if (bm25TokenCache.size >= BM25_TOKEN_CACHE_MAX_ENTRIES) {
      const oldestKey = bm25TokenCache.keys().next().value
      if (oldestKey !== undefined) {
        bm25TokenCache.delete(oldestKey)
      }
    }
    bm25TokenCache.set(text, entry)
  }

  return entry
}

/**
 * Zero-dependency BM25 tokenizer handling English/code identifiers (including
 * camelCase and snake_case/kebab-case splitting) as well as CJK unigrams and
 * bigrams so both English and Chinese queries rank accurately.
 * Preserves term frequency (does not deduplicate).
 */
export function tokenizeForBm25(text: string): string[] {
  if (typeof text !== 'string' || text.length === 0) return []
  return [...getCachedBm25DocTokens(text).tokens]
}

/**
 * Compute normalized Okapi BM25 scores in `[0, 1]` with Lucene non-negative IDF
 * (`ln(1 + (N - df + 0.5) / (df + 0.5))`), standard `k1 = 1.2`, `b = 0.75`,
 * plus exact-substring and primary-key boosts.
 *
 * Documents with zero token overlap and no substring match score `0`.
 */
export function computeBm25Scores(
  query: string,
  documents: readonly Bm25Document[],
  options: Bm25Options = {},
): Map<string, number> {
  const scores = new Map<string, number>()
  if (documents.length === 0) return scores

  const trimmedQuery = typeof query === 'string' ? query.trim() : ''
  if (trimmedQuery.length === 0) {
    for (const doc of documents) scores.set(doc.id, 0)
    return scores
  }
  const queryTokens = getCachedBm25DocTokens(trimmedQuery)
  const normalizedQuery = queryTokens.lowerText

  const k1 = options.k1 !== undefined && Number.isFinite(options.k1) && options.k1 >= 0
    ? options.k1
    : BM25_K1
  const b = options.b !== undefined && Number.isFinite(options.b)
    ? clamp(0, 1, options.b)
    : BM25_B

  const queryTerms = Array.from(queryTokens.tf.keys())
  const n = documents.length

  interface IndexedDoc {
    readonly id: string
    readonly tf: ReadonlyMap<string, number>
    readonly dl: number
    readonly exactSubstring: boolean
    readonly primaryMatch: boolean
  }

  const indexed: IndexedDoc[] = []
  const df = new Map<string, number>()
  let totalDl = 0

  for (const doc of documents) {
    const cached = getCachedBm25DocTokens(doc.text)
    for (const term of cached.tf.keys()) {
      df.set(term, (df.get(term) ?? 0) + 1)
    }
    totalDl += cached.dl
    const lowerPrimary = typeof doc.primaryText === 'string' ? doc.primaryText.toLowerCase() : ''
    indexed.push({
      id: doc.id,
      tf: cached.tf,
      dl: cached.dl,
      exactSubstring: cached.lowerText.includes(normalizedQuery),
      primaryMatch: lowerPrimary.length > 0 && lowerPrimary.includes(normalizedQuery),
    })
  }

  const avgdl = totalDl > 0 ? totalDl / n : 1
  const idfByTerm = new Map<string, number>()
  for (const term of queryTerms) {
    const docFreq = df.get(term) ?? 0
    if (docFreq > 0) {
      idfByTerm.set(term, Math.log(1 + (n - docFreq + 0.5) / (docFreq + 0.5)))
    }
  }

  const rawScores: number[] = new Array(indexed.length).fill(0)
  let maxRaw = 0

  for (let i = 0; i < indexed.length; i += 1) {
    const doc = indexed[i]!
    let raw = 0
    const lenNorm = 1 - b + b * (doc.dl / avgdl)
    for (const term of queryTerms) {
      const idf = idfByTerm.get(term)
      if (idf === undefined) continue
      const freq = doc.tf.get(term) ?? 0
      if (freq <= 0) continue
      raw += idf * ((freq * (k1 + 1)) / (freq + k1 * lenNorm))
    }
    rawScores[i] = raw
    if (raw > maxRaw) maxRaw = raw
  }

  for (let i = 0; i < indexed.length; i += 1) {
    const doc = indexed[i]!
    const raw = rawScores[i]!
    if (raw <= 0 && !doc.exactSubstring) {
      scores.set(doc.id, 0)
      continue
    }
    const normalizedBm25 = maxRaw > 0 ? (raw / maxRaw) * 0.85 : 0
    const substringBoost = doc.exactSubstring ? 0.1 : 0
    const primaryBoost = doc.primaryMatch ? 0.05 : 0
    scores.set(doc.id, round4(clamp(0, 1, normalizedBm25 + substringBoost + primaryBoost)))
  }

  return scores
}

/**
 * Pure cosine similarity in `[-1, 1]` between two dense vectors.
 * Returns `0` for empty, mismatched-length, non-finite, or zero-norm vectors.
 */
export function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  if (!Array.isArray(a) || !Array.isArray(b)) return 0
  if (a.length === 0 || a.length !== b.length) return 0

  let dot = 0
  let normA = 0
  let normB = 0
  for (let i = 0; i < a.length; i += 1) {
    const av = a[i]!
    const bv = b[i]!
    if (!Number.isFinite(av) || !Number.isFinite(bv)) return 0
    dot += av * bv
    normA += av * av
    normB += bv * bv
  }
  if (normA <= 0 || normB <= 0) return 0
  const denom = Math.sqrt(normA) * Math.sqrt(normB)
  if (!Number.isFinite(denom) || denom <= 0) return 0
  return clamp(-1, 1, dot / denom)
}

function isValidEmbedding(vec: unknown): vec is readonly number[] {
  if (!Array.isArray(vec) || vec.length === 0) return false
  for (let i = 0; i < vec.length; i += 1) {
    if (typeof vec[i] !== 'number' || !Number.isFinite(vec[i])) return false
  }
  return true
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
 * Legacy Phase-1 token/substring relevance scorer (preserved for backward compatibility).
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

function factSearchText(fact: ProfileFact): string {
  return `${fact.category} ${fact.key} ${fact.value}`
}

function procedureSearchText(proc: ProceduralRule): string {
  return `${proc.triggerPattern} ${proc.ruleText}`
}

function episodeSearchText(ep: MemoryEpisode): string {
  return `${ep.summary} ${ep.outcome} ${ep.lessons.join(' ')}`
}

function cloneConflictHistory(
  history: readonly MemoryConflictHistoryEntry[] | undefined,
): MemoryConflictHistoryEntry[] | undefined {
  if (!Array.isArray(history)) return undefined
  return history.map(entry => ({
    previousValue: entry.previousValue,
    replacedAt: entry.replacedAt,
    reason: entry.reason,
  }))
}

function cloneFact(fact: ProfileFact): ProfileFact {
  const history = cloneConflictHistory(fact.conflictHistory)
  return {
    id: fact.id,
    scope: fact.scope,
    category: fact.category,
    key: fact.key,
    ...(fact.normalizedKey === undefined ? {} : { normalizedKey: fact.normalizedKey }),
    value: fact.value,
    confidence: fact.confidence,
    provenance: fact.provenance,
    quarantined: fact.quarantined,
    ...(fact.taintSources === undefined ? {} : { taintSources: [...fact.taintSources] }),
    utilityScore: fact.utilityScore,
    recallCount: fact.recallCount,
    ...(fact.revision === undefined ? {} : { revision: fact.revision }),
    ...(history === undefined ? {} : { conflictHistory: history }),
    ...(fact.pinned === undefined ? {} : { pinned: fact.pinned }),
    ...(fact.expiresAt === undefined ? {} : { expiresAt: fact.expiresAt }),
    ...(fact.embedding === undefined ? {} : { embedding: [...fact.embedding] }),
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
    ...(ep.pinned === undefined ? {} : { pinned: ep.pinned }),
    ...(ep.expiresAt === undefined ? {} : { expiresAt: ep.expiresAt }),
    ...(ep.embedding === undefined ? {} : { embedding: [...ep.embedding] }),
    timestamp: ep.timestamp,
  }
}

function cloneProcedure(proc: ProceduralRule): ProceduralRule {
  const history = cloneConflictHistory(proc.conflictHistory)
  return {
    id: proc.id,
    scope: proc.scope,
    triggerPattern: proc.triggerPattern,
    ...(proc.normalizedKey === undefined ? {} : { normalizedKey: proc.normalizedKey }),
    ruleText: proc.ruleText,
    successCount: proc.successCount,
    failureCount: proc.failureCount,
    verified: proc.verified,
    quarantined: proc.quarantined,
    ...(proc.taintSources === undefined ? {} : { taintSources: [...proc.taintSources] }),
    utilityScore: proc.utilityScore,
    ...(proc.revision === undefined ? {} : { revision: proc.revision }),
    ...(history === undefined ? {} : { conflictHistory: history }),
    ...(proc.pinned === undefined ? {} : { pinned: proc.pinned }),
    ...(proc.expiresAt === undefined ? {} : { expiresAt: proc.expiresAt }),
    ...(proc.embedding === undefined ? {} : { embedding: [...proc.embedding] }),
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
 *
 * When `options.goalQuery` is non-empty and candidate memories exceed the
 * configured `maxFacts` / `maxProcedures` / `maxEpisodes` or `maxChars` budget,
 * candidate utility is boosted by `record.utilityScore * (1 + bm25GoalScore)` so
 * task-relevant facts, rules, and episodes surface ahead of unrelated memories
 * of equal utility while preserving base utility when `bm25GoalScore === 0`.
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
    readonly goalQuery?: string
  },
): string {
  const maxCharsLimit = Math.max(0, Math.floor(options.maxChars))
  if (maxCharsLimit === 0) return ''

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

  const maxFacts = options.maxFacts !== undefined && options.maxFacts > 0 ? Math.floor(options.maxFacts) : 8
  const maxProcedures = options.maxProcedures !== undefined && options.maxProcedures > 0 ? Math.floor(options.maxProcedures) : 6
  const maxEpisodes = options.maxEpisodes !== undefined && options.maxEpisodes > 0 ? Math.floor(options.maxEpisodes) : 4

  const renderWithGoalScores = (
    factGoalScores?: ReadonlyMap<string, number>,
    procGoalScores?: ReadonlyMap<string, number>,
    epGoalScores?: ReadonlyMap<string, number>,
  ): string => {
    const rankValue = (timestamp: number, utilityScore: number, bm25GoalScore = 0): number => {
      const ageDays = Math.max(0, refNow - timestamp) / MS_PER_DAY
      const baseUtility = clamp(MIN_UTILITY_SCORE, MAX_UTILITY_SCORE, utilityScore)
      const effectiveUtility = baseUtility * (1 + bm25GoalScore)
      return round4(computeRecencyDecay(ageDays) * effectiveUtility)
    }

    const rankedFacts = [...scopedFacts]
      .sort((a, b) => {
        const goalA = factGoalScores?.get(a.id) ?? 0
        const goalB = factGoalScores?.get(b.id) ?? 0
        const diff = rankValue(b.updatedAt, b.utilityScore, goalB) - rankValue(a.updatedAt, a.utilityScore, goalA)
        if (diff !== 0) return diff
        if (goalB !== goalA) return goalB - goalA
        if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt
        return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
      })
      .slice(0, maxFacts)

    const rankedProcedures = [...scopedProcedures]
      .sort((a, b) => {
        const goalA = procGoalScores?.get(a.id) ?? 0
        const goalB = procGoalScores?.get(b.id) ?? 0
        const diff = rankValue(b.updatedAt, b.utilityScore, goalB) - rankValue(a.updatedAt, a.utilityScore, goalA)
        if (diff !== 0) return diff
        if (goalB !== goalA) return goalB - goalA
        if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt
        return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
      })
      .slice(0, maxProcedures)

    const rankedEpisodes = [...scopedEpisodes]
      .sort((a, b) => {
        const goalA = epGoalScores?.get(a.id) ?? 0
        const goalB = epGoalScores?.get(b.id) ?? 0
        const diff = rankValue(b.timestamp, b.utilityScore, goalB) - rankValue(a.timestamp, a.utilityScore, goalA)
        if (diff !== 0) return diff
        if (goalB !== goalA) return goalB - goalA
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

    return lines.join('\n')
  }

  const trimmedGoal = typeof options.goalQuery === 'string' ? options.goalQuery.trim() : ''
  if (trimmedGoal.length === 0) {
    return truncateSafely(renderWithGoalScores(), options.maxChars)
  }

  const exceedsCountCap =
    scopedFacts.length > maxFacts
    || scopedProcedures.length > maxProcedures
    || scopedEpisodes.length > maxEpisodes

  if (!exceedsCountCap) {
    const unboosted = renderWithGoalScores()
    if (unboosted.length <= maxCharsLimit) {
      return unboosted
    }
  }

  const factGoalScores = scopedFacts.length > 1
    ? computeBm25Scores(
      trimmedGoal,
      scopedFacts.map(f => ({
        id: f.id,
        text: factSearchText(f),
        primaryText: `${f.category} ${f.key}`,
      })),
    )
    : undefined
  const procGoalScores = scopedProcedures.length > 1
    ? computeBm25Scores(
      trimmedGoal,
      scopedProcedures.map(p => ({
        id: p.id,
        text: procedureSearchText(p),
        primaryText: p.triggerPattern,
      })),
    )
    : undefined
  const epGoalScores = scopedEpisodes.length > 1
    ? computeBm25Scores(
      trimmedGoal,
      scopedEpisodes.map(e => ({
        id: e.id,
        text: episodeSearchText(e),
        primaryText: e.summary,
      })),
    )
    : undefined

  return truncateSafely(
    renderWithGoalScores(factGoalScores, procGoalScores, epGoalScores),
    options.maxChars,
  )
}

// ---------------------------------------------------------------------------
// Anti-Self-Promotion & Anti-Self-Deletion Guards
// (`bunny_memory_approve_quarantined` & mutating `bunny_memory_prune`)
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

function isMutatingMemoryPrune(exec: Readonly<DshToolExecution>): boolean {
  if (exec.name !== MEMORY_PRUNE_TOOL_NAME) return false
  if (exec.arguments !== null && typeof exec.arguments === 'object' && !Array.isArray(exec.arguments)) {
    const obj = exec.arguments as Record<string, unknown>
    if (obj.dry_run === true) return false
  }
  return true
}

function buildSubagentMemoryApprovalDenial(toolName: string = MEMORY_APPROVE_TOOL_NAME): DshToolGuardDenial {
  const actionDesc = toolName === MEMORY_PRUNE_TOOL_NAME
    ? 'prune and delete personal memories'
    : 'review and approve quarantined memories'
  return {
    reason: `Delegated subagents are forbidden from invoking privileged memory tool "${toolName}". Escalate to the top-level session so a human operator can ${actionDesc}.`,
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

function buildHumanMemoryPruneAsk(exec: Readonly<DshToolExecution>): Extract<DshPreToolDecision, { readonly kind: 'ask' }> {
  const obj = exec.arguments !== null && typeof exec.arguments === 'object' && !Array.isArray(exec.arguments)
    ? (exec.arguments as Record<string, unknown>)
    : {}
  const scopeLabel = typeof obj.scope === 'string' && obj.scope.trim().length > 0
    ? obj.scope.trim()
    : 'all scopes'

  return {
    kind: 'ask',
    reason: `Human operator confirmation is required before pruning expired/over-capacity personal memories (${scopeLabel}) via ${MEMORY_PRUNE_TOOL_NAME}.`,
    displayReason: {
      en: `Prune expired and over-capacity personal memories (${scopeLabel})? Run with dry_run: true first to inspect candidates safely.`,
      zh: `确认清理过期及超出容量限制的个人记忆（${scopeLabel}）？可先使用 dry_run: true 预览待清理条目。`,
    },
  }
}

/**
 * Register both the `{ prepend: true }` `tools/pre-execute` human confirmation
 * gate AND the monotonic `tools.guard` subagent hard-deny backstop for
 * `bunny_memory_approve_quarantined` and mutating `bunny_memory_prune` calls
 * (`dry_run: true` is allowed freely).
 */
export function registerMemoryApprovalGuards(
  ctx: DshRuntimeContext,
  tools: DshToolsService,
  getConfig: () => ResolvedConfig,
): () => void {
  const offGuard = typeof tools.guard === 'function'
    ? tools.guard((exec: Readonly<DshToolExecution>): DshToolGuardDenial | undefined => {
      if (exec.name === MEMORY_APPROVE_TOOL_NAME) {
        if (isDelegatedSubagent(exec.agent)) {
          return buildSubagentMemoryApprovalDenial(MEMORY_APPROVE_TOOL_NAME)
        }
        return undefined
      }
      if (isMutatingMemoryPrune(exec)) {
        if (isDelegatedSubagent(exec.agent)) {
          return buildSubagentMemoryApprovalDenial(MEMORY_PRUNE_TOOL_NAME)
        }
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
      const isApprove = exec.name === MEMORY_APPROVE_TOOL_NAME
      const isMutatingPrune = isMutatingMemoryPrune(exec)
      if (!isApprove && !isMutatingPrune) {
        return next()
      }

      if (isDelegatedSubagent(exec.agent)) {
        const denial = buildSubagentMemoryApprovalDenial(exec.name)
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
        return isApprove
          ? buildHumanMemoryApprovalAsk(exec)
          : buildHumanMemoryPruneAsk(exec)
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
  setMemoryEmbedder(embedder: MemoryEmbedder | undefined): void
  rememberFact(input: RememberFactInput): Promise<RememberFactResult>
  upsertProcedure(input: UpsertProcedureInput): Promise<UpsertProcedureResult>
  recordEpisode(input: RecordEpisodeInput): Promise<MemoryEpisode>
  recallMemory(query?: RecallMemoryQuery): readonly RecalledMemoryItem[]
  recallMemoryAsync(query?: RecallMemoryQuery): Promise<readonly RecalledMemoryItem[]>
  forgetMemory(input: string | ForgetMemoryOptions): Promise<ForgetMemoryResult>
  pruneExpiredMemories(options?: MemoryPruneOptions): Promise<MemoryPruneResult>
  listQuarantinedMemories(filter?: ListQuarantinedFilter): readonly RecalledMemoryItem[]
  approveQuarantinedMemory(id: string, decision: QuarantinedMemoryDecision): Promise<ApproveQuarantinedResult>
  recordMemoryOutcome(ids: readonly string[], reward: MemoryReward): Promise<readonly MemoryOutcomeUpdate[]>
  formatPersonalMemoryContext(options?: FormatPersonalMemoryOptions): string
  getMemoryStats(query?: MemoryStatsQuery): MemoryStats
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

function resolveExpiresAt(
  now: number,
  input: { readonly expiresAt?: number; readonly ttlDays?: number; readonly ttl_days?: number },
): { readonly hasExplicit: boolean; readonly value: number | undefined } {
  if (input.expiresAt !== undefined) {
    if (typeof input.expiresAt === 'number' && Number.isFinite(input.expiresAt) && input.expiresAt > 0) {
      return { hasExplicit: true, value: Math.trunc(input.expiresAt) }
    }
    return { hasExplicit: true, value: undefined }
  }
  const ttl = input.ttlDays ?? input.ttl_days
  if (ttl !== undefined) {
    if (typeof ttl === 'number' && Number.isFinite(ttl) && ttl > 0) {
      return { hasExplicit: true, value: Math.trunc(now + ttl * MS_PER_DAY) }
    }
    return { hasExplicit: true, value: undefined }
  }
  return { hasExplicit: false, value: undefined }
}

function isRecordExpired(
  record: {
    readonly updatedAt?: number
    readonly timestamp?: number
    readonly expiresAt?: number
    readonly pinned?: boolean
    readonly provenance?: MemoryProvenance
    readonly utilityScore: number
  },
  now: number,
  memoryTtlDays: number,
): boolean {
  if (record.pinned === true) {
    return false
  }
  if (record.expiresAt !== undefined && Number.isFinite(record.expiresAt) && record.expiresAt <= now) {
    return true
  }
  if (memoryTtlDays > 0) {
    const refTs = record.updatedAt ?? record.timestamp ?? now
    const ageDays = Math.max(0, now - refTs) / MS_PER_DAY
    if (ageDays > memoryTtlDays) {
      if (record.provenance === 'user_explicit' && record.utilityScore >= 2.0) return false
      return true
    }
  }
  return false
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return value !== null && (typeof value === 'object' || typeof value === 'function')
    && typeof (value as { then?: unknown }).then === 'function'
}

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
    profileFactsTable: rawProfileFactsTable,
    episodesTable: rawEpisodesTable,
    proceduresTable: rawProceduresTable,
    getConfig,
    getBunnyGuard,
  } = options

  let writeQueue: Promise<unknown> = Promise.resolve()
  let closed = false
  let embedder: MemoryEmbedder | undefined
  let lazyPruneInFlight = false
  let memoryRevision = 0
  let lastPruneCheckRevision = -1
  let lastPruneCheckAt = -Infinity
  let lastPruneCheckTtlDays = -1
  let lastPruneCheckMaxPerScope = -1
  let nextEarliestExpiresAt = Infinity
  const promptContextCache = new Map<string, string>()

  const bumpMemoryRevision = (): void => {
    memoryRevision += 1
    promptContextCache.clear()
  }

  const wrapPathSafeTable = <T extends { readonly id: string }>(
    rawTable: DshKvTable<string, T>,
    prefix: string,
  ): DshKvTable<string, T> => ({
    get(logicalId: string): T | undefined {
      const sk = toSafeStorageKey(prefix, logicalId)
      const record = rawTable.get(sk)
      if (record === undefined) return undefined
      return sk === logicalId || record.id === logicalId ? record : undefined
    },
    *entries(): IterableIterator<[string, T]> {
      for (const [, record] of rawTable.entries()) {
        yield [record.id, record]
      }
    },
    *keys(): IterableIterator<string> {
      for (const [, record] of rawTable.entries()) {
        yield record.id
      }
    },
    get size(): number {
      return rawTable.size
    },
    async put(logicalId: string, value: T): Promise<void> {
      await rawTable.put(toSafeStorageKey(prefix, logicalId), value)
      bumpMemoryRevision()
    },
    async delete(logicalId: string): Promise<boolean> {
      const sk = toSafeStorageKey(prefix, logicalId)
      const existing = rawTable.get(sk)
      if (existing !== undefined && sk !== logicalId && existing.id !== logicalId) {
        return false
      }
      const deleted = await rawTable.delete(sk)
      if (deleted) bumpMemoryRevision()
      return deleted
    },
    async deleteMany(logicalIds: readonly string[]): Promise<number> {
      if (logicalIds.length === 0) return 0
      const safeKeys: string[] = []
      for (const id of logicalIds) {
        const sk = toSafeStorageKey(prefix, id)
        const existing = rawTable.get(sk)
        if (existing !== undefined && sk !== id && existing.id !== id) continue
        safeKeys.push(sk)
      }
      if (safeKeys.length === 0) return 0
      const deletedCount = await rawTable.deleteMany(safeKeys)
      if (deletedCount > 0) bumpMemoryRevision()
      return deletedCount
    },
    async update(logicalId: string, fn: (current: T) => T): Promise<T> {
      const updated = await rawTable.update(toSafeStorageKey(prefix, logicalId), fn)
      bumpMemoryRevision()
      return updated
    },
  })

  const profileFactsTable = wrapPathSafeTable(rawProfileFactsTable, 'fact')
  const episodesTable = wrapPathSafeTable(rawEpisodesTable, 'ep')
  const proceduresTable = wrapPathSafeTable(rawProceduresTable, 'proc')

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

  const setMemoryEmbedder = (nextEmbedder: MemoryEmbedder | undefined): void => {
    embedder = nextEmbedder
    bumpMemoryRevision()
  }

  const computeEmbeddingAsync = async (
    text: string,
    explicit?: readonly number[],
  ): Promise<readonly number[] | undefined> => {
    if (isValidEmbedding(explicit)) return [...explicit]
    const activeEmbedder = embedder
    if (!activeEmbedder || typeof activeEmbedder.embed !== 'function') return undefined
    try {
      const vec = await activeEmbedder.embed(text)
      return isValidEmbedding(vec) ? [...vec] : undefined
    } catch {
      return undefined
    }
  }

  const computeEmbeddingSync = (
    text: string,
    explicit?: readonly number[],
  ): readonly number[] | undefined => {
    if (isValidEmbedding(explicit)) return [...explicit]
    const activeEmbedder = embedder
    if (!activeEmbedder || typeof activeEmbedder.embed !== 'function') return undefined
    try {
      const result = activeEmbedder.embed(text)
      if (isThenable(result)) {
        // Prevent unhandled rejection if caller used sync recallMemory with an async embedder.
        void Promise.resolve(result).catch(() => {})
        return undefined
      }
      return isValidEmbedding(result) ? [...result] : undefined
    } catch {
      return undefined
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

  // -------------------------------------------------------------------------
  // Prune Plan Computation & Execution (TTL + Per-Scope Capacity Cap)
  // -------------------------------------------------------------------------

  interface PrunePlan {
    readonly resolvedScope?: string
    readonly profileIds: string[]
    readonly procedureIds: string[]
    readonly episodeIds: string[]
    readonly expiredIds: string[]
    readonly evictedIds: string[]
    readonly allIds: string[]
    readonly allIdSet: ReadonlySet<string>
    readonly earliestExpiresAt: number
  }

  const EMPTY_PRUNE_PLAN: PrunePlan = {
    profileIds: [],
    procedureIds: [],
    episodeIds: [],
    expiredIds: [],
    evictedIds: [],
    allIds: [],
    allIdSet: new Set<string>(),
    earliestExpiresAt: Infinity,
  }

  const computePrunePlan = (
    now: number,
    scopeFilter?: string,
    cwd?: string,
  ): PrunePlan => {
    const cfg = getConfig()
    const resolvedScope = typeof scopeFilter === 'string' && scopeFilter.trim().length > 0
      ? resolveMemoryScope(scopeFilter, cwd)
      : undefined
    const ttlDays = cfg.memoryTtlDays
    const maxPerScope = cfg.memoryMaxEntriesPerScope

    const expiredIds: string[] = []
    const evictedIds: string[] = []
    const profileIds: string[] = []
    const procedureIds: string[] = []
    const episodeIds: string[] = []
    let earliestExpiresAt = Infinity

    const planTable = <T extends {
      readonly id: string
      readonly scope: string
      readonly updatedAt?: number
      readonly timestamp?: number
      readonly expiresAt?: number
      readonly pinned?: boolean
      readonly provenance?: MemoryProvenance
      readonly utilityScore: number
    }>(
      table: DshKvTable<string, T>,
      targetBucket: string[],
    ): void => {
      const survivingByScope = new Map<string, T[]>()

      for (const [, record] of table.entries()) {
        if (resolvedScope !== undefined && record.scope !== resolvedScope) continue
        if (isRecordExpired(record, now, ttlDays)) {
          expiredIds.push(record.id)
          targetBucket.push(record.id)
          continue
        }
        if (
          record.expiresAt !== undefined
          && Number.isFinite(record.expiresAt)
          && record.expiresAt < earliestExpiresAt
        ) {
          earliestExpiresAt = record.expiresAt
        }
        if (
          ttlDays > 0
          && record.pinned !== true
          && !(record.provenance === 'user_explicit' && record.utilityScore >= 2.0)
        ) {
          const refTs = record.updatedAt ?? record.timestamp ?? now
          const ttlDeadline = refTs + ttlDays * MS_PER_DAY
          if (ttlDeadline < earliestExpiresAt) {
            earliestExpiresAt = ttlDeadline
          }
        }
        if (maxPerScope > 0) {
          let group = survivingByScope.get(record.scope)
          if (group === undefined) {
            group = []
            survivingByScope.set(record.scope, group)
          }
          group.push(record)
        }
      }

      if (maxPerScope > 0) {
        for (const group of survivingByScope.values()) {
          if (group.length <= maxPerScope) continue
          const excess = group.length - maxPerScope
          const evictable = group.filter(record => record.pinned !== true)
          if (evictable.length === 0) continue

          evictable.sort((a, b) => {
            const tsA = a.updatedAt ?? a.timestamp ?? 0
            const tsB = b.updatedAt ?? b.timestamp ?? 0
            const scoreA = round4(
              clamp(MIN_UTILITY_SCORE, MAX_UTILITY_SCORE, a.utilityScore)
              * computeRecencyDecay(Math.max(0, now - tsA) / MS_PER_DAY),
            )
            const scoreB = round4(
              clamp(MIN_UTILITY_SCORE, MAX_UTILITY_SCORE, b.utilityScore)
              * computeRecencyDecay(Math.max(0, now - tsB) / MS_PER_DAY),
            )
            if (scoreA !== scoreB) return scoreA - scoreB
            if (tsA !== tsB) return tsA - tsB
            return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
          })

          const count = Math.min(excess, evictable.length)
          for (let i = 0; i < count; i += 1) {
            const victim = evictable[i]!
            evictedIds.push(victim.id)
            targetBucket.push(victim.id)
          }
        }
      }
    }

    planTable(profileFactsTable, profileIds)
    planTable(proceduresTable, procedureIds)
    planTable(episodesTable, episodeIds)

    const allIds = [...profileIds, ...procedureIds, ...episodeIds]
    return {
      ...(resolvedScope === undefined ? {} : { resolvedScope }),
      profileIds,
      procedureIds,
      episodeIds,
      expiredIds,
      evictedIds,
      allIds,
      allIdSet: new Set(allIds),
      earliestExpiresAt,
    }
  }

  const getOrComputePrunePlan = (now: number, hasExplicitNow: boolean): PrunePlan => {
    if (hasExplicitNow) {
      return computePrunePlan(now)
    }
    const cfg = getConfig()
    if (
      lastPruneCheckRevision === memoryRevision
      && lastPruneCheckTtlDays === cfg.memoryTtlDays
      && lastPruneCheckMaxPerScope === cfg.memoryMaxEntriesPerScope
      && now < nextEarliestExpiresAt
      && now >= lastPruneCheckAt
      && now - lastPruneCheckAt < PRUNE_CHECK_THROTTLE_MS
    ) {
      return EMPTY_PRUNE_PLAN
    }
    const plan = computePrunePlan(now)
    if (plan.allIds.length === 0) {
      lastPruneCheckRevision = memoryRevision
      lastPruneCheckAt = now
      lastPruneCheckTtlDays = cfg.memoryTtlDays
      lastPruneCheckMaxPerScope = cfg.memoryMaxEntriesPerScope
      nextEarliestExpiresAt = plan.earliestExpiresAt
    }
    return plan
  }

  const pruneExpiredMemories = (opts: MemoryPruneOptions = {}): Promise<MemoryPruneResult> => {
    const now = typeof opts.now === 'number' && Number.isFinite(opts.now) ? opts.now : Date.now()
    const dryRun = opts.dryRun === true

    // Validate scope synchronously before enqueueing.
    if (typeof opts.scope === 'string' && opts.scope.trim().length > 0) {
      try {
        resolveMemoryScope(opts.scope, opts.cwd)
      } catch (error) {
        return Promise.reject(error)
      }
    }

    if (dryRun) {
      try {
        ensureOpen()
        const plan = computePrunePlan(now, opts.scope, opts.cwd)
        return Promise.resolve({
          dryRun: true,
          ...(plan.resolvedScope === undefined ? {} : { scope: plan.resolvedScope }),
          prunedTotal: plan.allIds.length,
          expiredCount: plan.expiredIds.length,
          evictedCount: plan.evictedIds.length,
          byKind: {
            profile: plan.profileIds.length,
            episode: plan.episodeIds.length,
            procedure: plan.procedureIds.length,
          },
          prunedIds: plan.allIds,
          expiredIds: plan.expiredIds,
          evictedIds: plan.evictedIds,
        })
      } catch (error) {
        return Promise.reject(error)
      }
    }

    return enqueueWrite(async () => {
      ensureOpen()
      const plan = computePrunePlan(now, opts.scope, opts.cwd)
      if (plan.profileIds.length > 0) {
        await profileFactsTable.deleteMany(plan.profileIds)
      }
      if (plan.procedureIds.length > 0) {
        await proceduresTable.deleteMany(plan.procedureIds)
      }
      if (plan.episodeIds.length > 0) {
        await episodesTable.deleteMany(plan.episodeIds)
      }
      return {
        dryRun: false,
        ...(plan.resolvedScope === undefined ? {} : { scope: plan.resolvedScope }),
        prunedTotal: plan.allIds.length,
        expiredCount: plan.expiredIds.length,
        evictedCount: plan.evictedIds.length,
        byKind: {
          profile: plan.profileIds.length,
          episode: plan.episodeIds.length,
          procedure: plan.procedureIds.length,
        },
        prunedIds: plan.allIds,
        expiredIds: plan.expiredIds,
        evictedIds: plan.evictedIds,
      }
    })
  }

  const scheduleLazyPrune = (now: number): void => {
    if (closed || lazyPruneInFlight) return
    lazyPruneInFlight = true
    void pruneExpiredMemories({ now })
      .catch(() => {})
      .finally(() => {
        lazyPruneInFlight = false
      })
  }

  // -------------------------------------------------------------------------
  // Write Paths with Normalized-Key Conflict Resolution & Anti-Poisoning
  // -------------------------------------------------------------------------

  const rememberFact = (input: RememberFactInput): Promise<RememberFactResult> => {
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
      const normalizedKey = normalizeMemoryKey(key)
      const expiry = resolveExpiresAt(now, input)

      const explicitId = typeof input.id === 'string' && input.id.trim().length > 0
        ? input.id.trim()
        : undefined

      const findCleanMatch = (): ProfileFact | undefined => {
        for (const [, candidate] of profileFactsTable.entries()) {
          if (
            !candidate.quarantined
            && candidate.scope === scope
            && candidate.category === input.category
            && (candidate.normalizedKey ?? normalizeMemoryKey(candidate.key)) === normalizedKey
          ) {
            return candidate
          }
        }
        return undefined
      }

      // CRITICAL ANTI-POISONING INVARIANT:
      // Tainted writes MUST NEVER overwrite, merge, or supersede any existing clean record.
      if (q.quarantined) {
        const byExplicitId = explicitId !== undefined ? profileFactsTable.get(explicitId) : undefined
        const cleanConflict = (byExplicitId !== undefined && !byExplicitId.quarantined)
          ? byExplicitId
          : findCleanMatch()

        const existingQuarantined = byExplicitId !== undefined && byExplicitId.quarantined
          ? byExplicitId
          : undefined

        const id = existingQuarantined?.id
          ?? (explicitId !== undefined && profileFactsTable.get(explicitId) === undefined
            ? explicitId
            : generateId('fact', profileFactsTable))

        const embedding = await computeEmbeddingAsync(`${input.category} ${key} ${value}`, input.embedding)
        const record: ProfileFact = {
          id,
          scope,
          category: input.category,
          key,
          normalizedKey,
          value,
          confidence,
          provenance,
          quarantined: true,
          taintSources: [...(q.taintSources ?? [])],
          utilityScore: existingQuarantined?.utilityScore ?? DEFAULT_UTILITY_SCORE,
          recallCount: existingQuarantined?.recallCount ?? 0,
          revision: existingQuarantined?.revision ?? 1,
          pinned: input.pinned ?? existingQuarantined?.pinned ?? false,
          ...(expiry.hasExplicit
            ? (expiry.value === undefined ? {} : { expiresAt: expiry.value })
            : (existingQuarantined?.expiresAt === undefined ? {} : { expiresAt: existingQuarantined.expiresAt })),
          ...(embedding === undefined ? {} : { embedding: [...embedding] }),
          createdAt: existingQuarantined?.createdAt ?? now,
          updatedAt: now,
        }

        await profileFactsTable.put(id, record)
        return {
          ...cloneFact(record),
          conflictResolution: 'quarantined_conflict',
          ...(cleanConflict === undefined ? {} : { conflictingRecordId: cleanConflict.id }),
        }
      }

      // Clean write path
      let existing: ProfileFact | undefined
      if (explicitId !== undefined) {
        const byId = profileFactsTable.get(explicitId)
        if (byId !== undefined && !byId.quarantined) {
          existing = byId
        }
      }
      if (existing === undefined) {
        existing = findCleanMatch()
      }

      const id = existing?.id
        ?? (explicitId !== undefined && profileFactsTable.get(explicitId) === undefined
          ? explicitId
          : generateId('fact', profileFactsTable))

      if (existing === undefined) {
        const embedding = await computeEmbeddingAsync(`${input.category} ${key} ${value}`, input.embedding)
        const record: ProfileFact = {
          id,
          scope,
          category: input.category,
          key,
          normalizedKey,
          value,
          confidence,
          provenance,
          quarantined: false,
          utilityScore: DEFAULT_UTILITY_SCORE,
          recallCount: 0,
          revision: 1,
          pinned: input.pinned === true,
          ...(expiry.hasExplicit && expiry.value !== undefined ? { expiresAt: expiry.value } : {}),
          ...(embedding === undefined ? {} : { embedding: [...embedding] }),
          createdAt: now,
          updatedAt: now,
        }
        await profileFactsTable.put(id, record)
        return {
          ...cloneFact(record),
          conflictResolution: 'created',
        }
      }

      // Clean write matching an existing clean record
      const strategy = getConfig().memoryConflictStrategy
      const existingHistory = cloneConflictHistory(existing.conflictHistory)

      if (normalizeComparableValue(existing.value) === normalizeComparableValue(value)) {
        const embedding = input.embedding !== undefined
          ? await computeEmbeddingAsync(`${existing.category} ${existing.key} ${existing.value}`, input.embedding)
          : (existing.embedding ?? await computeEmbeddingAsync(`${existing.category} ${existing.key} ${existing.value}`))
        const record: ProfileFact = {
          id: existing.id,
          scope: existing.scope,
          category: existing.category,
          key: existing.key,
          normalizedKey,
          value: existing.value,
          confidence: Math.max(existing.confidence, confidence),
          provenance: existing.provenance === 'user_explicit' ? 'user_explicit' : provenance,
          quarantined: false,
          utilityScore: existing.utilityScore,
          recallCount: existing.recallCount,
          revision: existing.revision ?? 1,
          ...(existingHistory === undefined ? {} : { conflictHistory: existingHistory }),
          pinned: Boolean(existing.pinned || input.pinned),
          ...(expiry.hasExplicit
            ? (expiry.value === undefined ? {} : { expiresAt: expiry.value })
            : (existing.expiresAt === undefined ? {} : { expiresAt: existing.expiresAt })),
          ...(embedding === undefined ? {} : { embedding: [...embedding] }),
          createdAt: existing.createdAt,
          updatedAt: now,
        }
        await profileFactsTable.put(record.id, record)
        return {
          ...cloneFact(record),
          conflictResolution: 'deduplicated',
        }
      }

      if (strategy === 'merge') {
        const mergedValue = mergeMemoryClauses(existing.value, value)
        if (normalizeComparableValue(mergedValue) === normalizeComparableValue(existing.value)) {
          const embedding = input.embedding !== undefined
            ? await computeEmbeddingAsync(`${existing.category} ${existing.key} ${existing.value}`, input.embedding)
            : (existing.embedding ?? await computeEmbeddingAsync(`${existing.category} ${existing.key} ${existing.value}`))
          const record: ProfileFact = {
            id: existing.id,
            scope: existing.scope,
            category: existing.category,
            key: existing.key,
            normalizedKey,
            value: existing.value,
            confidence: Math.max(existing.confidence, confidence),
            provenance: existing.provenance === 'user_explicit' ? 'user_explicit' : provenance,
            quarantined: false,
            utilityScore: existing.utilityScore,
            recallCount: existing.recallCount,
            revision: existing.revision ?? 1,
            ...(existingHistory === undefined ? {} : { conflictHistory: existingHistory }),
            pinned: Boolean(existing.pinned || input.pinned),
            ...(expiry.hasExplicit
              ? (expiry.value === undefined ? {} : { expiresAt: expiry.value })
              : (existing.expiresAt === undefined ? {} : { expiresAt: existing.expiresAt })),
            ...(embedding === undefined ? {} : { embedding: [...embedding] }),
            createdAt: existing.createdAt,
            updatedAt: now,
          }
          await profileFactsTable.put(record.id, record)
          return {
            ...cloneFact(record),
            conflictResolution: 'deduplicated',
          }
        }

        const nextHistory = appendConflictHistory(existing.conflictHistory, existing.value, now, 'merged')
        const embedding = await computeEmbeddingAsync(`${input.category} ${key} ${mergedValue}`, input.embedding)
        const record: ProfileFact = {
          id: existing.id,
          scope,
          category: input.category,
          key,
          normalizedKey,
          value: mergedValue,
          confidence: Math.max(existing.confidence, confidence),
          provenance: existing.provenance === 'user_explicit' ? 'user_explicit' : provenance,
          quarantined: false,
          utilityScore: existing.utilityScore,
          recallCount: existing.recallCount,
          revision: (existing.revision ?? 1) + 1,
          conflictHistory: nextHistory,
          pinned: input.pinned ?? existing.pinned ?? false,
          ...(expiry.hasExplicit
            ? (expiry.value === undefined ? {} : { expiresAt: expiry.value })
            : (existing.expiresAt === undefined ? {} : { expiresAt: existing.expiresAt })),
          ...(embedding === undefined ? {} : { embedding: [...embedding] }),
          createdAt: existing.createdAt,
          updatedAt: now,
        }
        await profileFactsTable.put(record.id, record)
        return {
          ...cloneFact(record),
          conflictResolution: 'merged',
          previousValue: existing.value,
        }
      }

      // Default strategy: 'supersede'
      const nextHistory = appendConflictHistory(existing.conflictHistory, existing.value, now, 'superseded')
      const embedding = await computeEmbeddingAsync(`${input.category} ${key} ${value}`, input.embedding)
      const record: ProfileFact = {
        id: existing.id,
        scope,
        category: input.category,
        key,
        normalizedKey,
        value,
        confidence,
        provenance: existing.provenance === 'user_explicit' ? 'user_explicit' : provenance,
        quarantined: false,
        utilityScore: existing.utilityScore,
        recallCount: existing.recallCount,
        revision: (existing.revision ?? 1) + 1,
        conflictHistory: nextHistory,
        pinned: input.pinned ?? existing.pinned ?? false,
        ...(expiry.hasExplicit
          ? (expiry.value === undefined ? {} : { expiresAt: expiry.value })
          : (existing.expiresAt === undefined ? {} : { expiresAt: existing.expiresAt })),
        ...(embedding === undefined ? {} : { embedding: [...embedding] }),
        createdAt: existing.createdAt,
        updatedAt: now,
      }
      await profileFactsTable.put(record.id, record)
      return {
        ...cloneFact(record),
        conflictResolution: 'superseded',
        previousValue: existing.value,
      }
    })
  }

  const upsertProcedure = (input: UpsertProcedureInput): Promise<UpsertProcedureResult> => {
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
      const normalizedKey = normalizeMemoryKey(triggerPattern)
      const expiry = resolveExpiresAt(now, input)
      const explicitId = typeof input.id === 'string' && input.id.trim().length > 0
        ? input.id.trim()
        : undefined

      const findCleanMatch = (): ProceduralRule | undefined => {
        for (const [, candidate] of proceduresTable.entries()) {
          if (
            !candidate.quarantined
            && candidate.scope === scope
            && (candidate.normalizedKey ?? normalizeMemoryKey(candidate.triggerPattern)) === normalizedKey
          ) {
            return candidate
          }
        }
        return undefined
      }

      // CRITICAL ANTI-POISONING INVARIANT:
      // Tainted procedure writes MUST NEVER overwrite, merge, or supersede any existing clean record.
      if (q.quarantined) {
        const byExplicitId = explicitId !== undefined ? proceduresTable.get(explicitId) : undefined
        const cleanConflict = (byExplicitId !== undefined && !byExplicitId.quarantined)
          ? byExplicitId
          : findCleanMatch()
        const existingQuarantined = byExplicitId !== undefined && byExplicitId.quarantined
          ? byExplicitId
          : undefined

        const id = existingQuarantined?.id
          ?? (explicitId !== undefined && proceduresTable.get(explicitId) === undefined
            ? explicitId
            : generateId('proc', proceduresTable))

        const embedding = await computeEmbeddingAsync(`${triggerPattern} ${ruleText}`, input.embedding)
        const record: ProceduralRule = {
          id,
          scope,
          triggerPattern,
          normalizedKey,
          ruleText,
          successCount: existingQuarantined?.successCount ?? 0,
          failureCount: existingQuarantined?.failureCount ?? 0,
          verified: false,
          quarantined: true,
          taintSources: [...(q.taintSources ?? [])],
          utilityScore: existingQuarantined?.utilityScore ?? DEFAULT_UTILITY_SCORE,
          revision: existingQuarantined?.revision ?? 1,
          pinned: input.pinned ?? existingQuarantined?.pinned ?? false,
          ...(expiry.hasExplicit
            ? (expiry.value === undefined ? {} : { expiresAt: expiry.value })
            : (existingQuarantined?.expiresAt === undefined ? {} : { expiresAt: existingQuarantined.expiresAt })),
          ...(embedding === undefined ? {} : { embedding: [...embedding] }),
          createdAt: existingQuarantined?.createdAt ?? now,
          updatedAt: now,
        }

        await proceduresTable.put(id, record)
        return {
          ...cloneProcedure(record),
          conflictResolution: 'quarantined_conflict',
          ...(cleanConflict === undefined ? {} : { conflictingRecordId: cleanConflict.id }),
        }
      }

      let existing: ProceduralRule | undefined
      if (explicitId !== undefined) {
        const byId = proceduresTable.get(explicitId)
        if (byId !== undefined && !byId.quarantined) {
          existing = byId
        }
      } else {
        existing = findCleanMatch()
      }

      const id = existing?.id
        ?? (explicitId !== undefined && proceduresTable.get(explicitId) === undefined
          ? explicitId
          : generateId('proc', proceduresTable))

      if (existing === undefined) {
        const embedding = await computeEmbeddingAsync(`${triggerPattern} ${ruleText}`, input.embedding)
        const record: ProceduralRule = {
          id,
          scope,
          triggerPattern,
          normalizedKey,
          ruleText,
          successCount: 0,
          failureCount: 0,
          verified: input.verified ?? false,
          quarantined: false,
          utilityScore: DEFAULT_UTILITY_SCORE,
          revision: 1,
          pinned: input.pinned === true,
          ...(expiry.hasExplicit && expiry.value !== undefined ? { expiresAt: expiry.value } : {}),
          ...(embedding === undefined ? {} : { embedding: [...embedding] }),
          createdAt: now,
          updatedAt: now,
        }
        await proceduresTable.put(id, record)
        return {
          ...cloneProcedure(record),
          conflictResolution: 'created',
        }
      }

      const strategy = getConfig().memoryConflictStrategy
      const existingHistory = cloneConflictHistory(existing.conflictHistory)

      if (normalizeComparableValue(existing.ruleText) === normalizeComparableValue(ruleText)) {
        const embedding = input.embedding !== undefined
          ? await computeEmbeddingAsync(`${existing.triggerPattern} ${existing.ruleText}`, input.embedding)
          : (existing.embedding ?? await computeEmbeddingAsync(`${existing.triggerPattern} ${existing.ruleText}`))
        const record: ProceduralRule = {
          id: existing.id,
          scope: existing.scope,
          triggerPattern: existing.triggerPattern,
          normalizedKey,
          ruleText: existing.ruleText,
          successCount: existing.successCount,
          failureCount: existing.failureCount,
          verified: input.verified ?? existing.verified,
          quarantined: false,
          utilityScore: existing.utilityScore,
          revision: existing.revision ?? 1,
          ...(existingHistory === undefined ? {} : { conflictHistory: existingHistory }),
          pinned: Boolean(existing.pinned || input.pinned),
          ...(expiry.hasExplicit
            ? (expiry.value === undefined ? {} : { expiresAt: expiry.value })
            : (existing.expiresAt === undefined ? {} : { expiresAt: existing.expiresAt })),
          ...(embedding === undefined ? {} : { embedding: [...embedding] }),
          createdAt: existing.createdAt,
          updatedAt: now,
        }
        await proceduresTable.put(record.id, record)
        return {
          ...cloneProcedure(record),
          conflictResolution: 'deduplicated',
        }
      }

      if (strategy === 'merge') {
        const mergedRule = mergeMemoryClauses(existing.ruleText, ruleText)
        if (normalizeComparableValue(mergedRule) === normalizeComparableValue(existing.ruleText)) {
          const embedding = input.embedding !== undefined
            ? await computeEmbeddingAsync(`${existing.triggerPattern} ${existing.ruleText}`, input.embedding)
            : (existing.embedding ?? await computeEmbeddingAsync(`${existing.triggerPattern} ${existing.ruleText}`))
          const record: ProceduralRule = {
            id: existing.id,
            scope: existing.scope,
            triggerPattern: existing.triggerPattern,
            normalizedKey,
            ruleText: existing.ruleText,
            successCount: existing.successCount,
            failureCount: existing.failureCount,
            verified: input.verified ?? existing.verified,
            quarantined: false,
            utilityScore: existing.utilityScore,
            revision: existing.revision ?? 1,
            ...(existingHistory === undefined ? {} : { conflictHistory: existingHistory }),
            pinned: Boolean(existing.pinned || input.pinned),
            ...(expiry.hasExplicit
              ? (expiry.value === undefined ? {} : { expiresAt: expiry.value })
              : (existing.expiresAt === undefined ? {} : { expiresAt: existing.expiresAt })),
            ...(embedding === undefined ? {} : { embedding: [...embedding] }),
            createdAt: existing.createdAt,
            updatedAt: now,
          }
          await proceduresTable.put(record.id, record)
          return {
            ...cloneProcedure(record),
            conflictResolution: 'deduplicated',
          }
        }

        const nextHistory = appendConflictHistory(existing.conflictHistory, existing.ruleText, now, 'merged')
        const embedding = await computeEmbeddingAsync(`${triggerPattern} ${mergedRule}`, input.embedding)
        const record: ProceduralRule = {
          id: existing.id,
          scope,
          triggerPattern,
          normalizedKey,
          ruleText: mergedRule,
          successCount: existing.successCount,
          failureCount: existing.failureCount,
          verified: input.verified ?? existing.verified,
          quarantined: false,
          utilityScore: existing.utilityScore,
          revision: (existing.revision ?? 1) + 1,
          conflictHistory: nextHistory,
          pinned: input.pinned ?? existing.pinned ?? false,
          ...(expiry.hasExplicit
            ? (expiry.value === undefined ? {} : { expiresAt: expiry.value })
            : (existing.expiresAt === undefined ? {} : { expiresAt: existing.expiresAt })),
          ...(embedding === undefined ? {} : { embedding: [...embedding] }),
          createdAt: existing.createdAt,
          updatedAt: now,
        }
        await proceduresTable.put(record.id, record)
        return {
          ...cloneProcedure(record),
          conflictResolution: 'merged',
          previousValue: existing.ruleText,
        }
      }

      const nextHistory = appendConflictHistory(existing.conflictHistory, existing.ruleText, now, 'superseded')
      const embedding = await computeEmbeddingAsync(`${triggerPattern} ${ruleText}`, input.embedding)
      const record: ProceduralRule = {
        id: existing.id,
        scope,
        triggerPattern,
        normalizedKey,
        ruleText,
        successCount: existing.successCount,
        failureCount: existing.failureCount,
        verified: input.verified ?? existing.verified,
        quarantined: false,
        utilityScore: existing.utilityScore,
        revision: (existing.revision ?? 1) + 1,
        conflictHistory: nextHistory,
        pinned: input.pinned ?? existing.pinned ?? false,
        ...(expiry.hasExplicit
          ? (expiry.value === undefined ? {} : { expiresAt: expiry.value })
          : (existing.expiresAt === undefined ? {} : { expiresAt: existing.expiresAt })),
        ...(embedding === undefined ? {} : { embedding: [...embedding] }),
        createdAt: existing.createdAt,
        updatedAt: now,
      }
      await proceduresTable.put(record.id, record)
      return {
        ...cloneProcedure(record),
        conflictResolution: 'superseded',
        previousValue: existing.ruleText,
      }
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
      const expiry = resolveExpiresAt(now, input)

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

      const mergedLessons = existing !== undefined && lessons.length === 0 ? [...existing.lessons] : lessons
      const embedding = await computeEmbeddingAsync(
        `${summary} ${input.outcome} ${mergedLessons.join(' ')}`,
        input.embedding,
      )

      const record: MemoryEpisode = {
        id,
        sessionId,
        scope,
        summary,
        outcome: input.outcome,
        reworkCount,
        lessons: mergedLessons,
        quarantined,
        ...(quarantined ? { taintSources: [...(taintSources ?? [])] } : {}),
        utilityScore: existing?.utilityScore ?? DEFAULT_UTILITY_SCORE,
        recallCount: existing?.recallCount ?? 0,
        pinned: input.pinned ?? existing?.pinned ?? false,
        ...(expiry.hasExplicit
          ? (expiry.value === undefined ? {} : { expiresAt: expiry.value })
          : (existing?.expiresAt === undefined ? {} : { expiresAt: existing.expiresAt })),
        ...(embedding === undefined ? {} : { embedding: [...embedding] }),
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

  // -------------------------------------------------------------------------
  // Hybrid BM25 + Embedding MemRL Retrieval (Sync & Async)
  // -------------------------------------------------------------------------

  interface RecallCandidateEntry {
    readonly docId: string
    readonly kind: MemoryKind
    readonly id: string
    readonly scope: string
    readonly text: string
    readonly primaryText: string
    readonly timestamp: number
    readonly utilityScore: number
    readonly quarantined: boolean
    readonly taintSources?: readonly string[]
    readonly summaryText: string
    readonly embedding?: readonly number[]
    readonly fact?: ProfileFact
    readonly procedure?: ProceduralRule
    readonly episode?: MemoryEpisode
  }

  const collectEligibleRecallCandidates = (
    query: RecallMemoryQuery,
    now: number,
    excludedIds: ReadonlySet<string>,
  ): RecallCandidateEntry[] => {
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

    const entries: RecallCandidateEntry[] = []

    if (allowedKinds.has('profile')) {
      for (const [, fact] of profileFactsTable.entries()) {
        if (excludedIds.has(fact.id)) continue
        if (!allowedScopes.has(fact.scope)) continue
        if (fact.quarantined && !includeQuarantined) continue
        if (sinceTimestamp !== undefined && fact.updatedAt < sinceTimestamp) continue
        const cloned = cloneFact(fact)
        entries.push({
          docId: `profile:${cloned.id}`,
          kind: 'profile',
          id: cloned.id,
          scope: cloned.scope,
          text: factSearchText(cloned),
          primaryText: `${cloned.category} ${cloned.key}`,
          timestamp: cloned.updatedAt,
          utilityScore: cloned.utilityScore,
          quarantined: cloned.quarantined,
          ...(cloned.taintSources === undefined ? {} : { taintSources: [...cloned.taintSources] }),
          summaryText: summarizeFact(cloned),
          ...(cloned.embedding === undefined ? {} : { embedding: cloned.embedding }),
          fact: cloned,
        })
      }
    }

    if (allowedKinds.has('procedure')) {
      for (const [, proc] of proceduresTable.entries()) {
        if (excludedIds.has(proc.id)) continue
        if (!allowedScopes.has(proc.scope)) continue
        if (proc.quarantined && !includeQuarantined) continue
        if (sinceTimestamp !== undefined && proc.updatedAt < sinceTimestamp) continue
        const cloned = cloneProcedure(proc)
        entries.push({
          docId: `procedure:${cloned.id}`,
          kind: 'procedure',
          id: cloned.id,
          scope: cloned.scope,
          text: procedureSearchText(cloned),
          primaryText: cloned.triggerPattern,
          timestamp: cloned.updatedAt,
          utilityScore: cloned.utilityScore,
          quarantined: cloned.quarantined,
          ...(cloned.taintSources === undefined ? {} : { taintSources: [...cloned.taintSources] }),
          summaryText: summarizeProcedure(cloned),
          ...(cloned.embedding === undefined ? {} : { embedding: cloned.embedding }),
          procedure: cloned,
        })
      }
    }

    if (allowedKinds.has('episode')) {
      for (const [, ep] of episodesTable.entries()) {
        if (excludedIds.has(ep.id)) continue
        if (!allowedScopes.has(ep.scope)) continue
        if (ep.quarantined && !includeQuarantined) continue
        if (sinceTimestamp !== undefined && ep.timestamp < sinceTimestamp) continue
        const cloned = cloneEpisode(ep)
        entries.push({
          docId: `episode:${cloned.id}`,
          kind: 'episode',
          id: cloned.id,
          scope: cloned.scope,
          text: episodeSearchText(cloned),
          primaryText: cloned.summary,
          timestamp: cloned.timestamp,
          utilityScore: cloned.utilityScore,
          quarantined: cloned.quarantined,
          ...(cloned.taintSources === undefined ? {} : { taintSources: [...cloned.taintSources] }),
          summaryText: summarizeEpisode(cloned),
          ...(cloned.embedding === undefined ? {} : { embedding: cloned.embedding }),
          episode: cloned,
        })
      }
    }

    return entries
  }

  const scoreAndRankCandidates = (
    entries: readonly RecallCandidateEntry[],
    queryText: string | undefined,
    queryEmbedding: readonly number[] | undefined,
    resolvedEmbeddings: ReadonlyMap<string, readonly number[]>,
    now: number,
    limit: number,
  ): readonly RecalledMemoryItem[] => {
    if (entries.length === 0) return []

    const normalizedQuery = typeof queryText === 'string' ? queryText.trim() : ''
    const hasTextQuery = normalizedQuery.length > 0
    const hasQueryEmbedding = isValidEmbedding(queryEmbedding)
    const weight = clamp(0, 1, getConfig().memoryEmbeddingWeight)

    const bm25Scores = hasTextQuery
      ? computeBm25Scores(
        normalizedQuery,
        entries.map(entry => ({
          id: entry.docId,
          text: entry.text,
          primaryText: entry.primaryText,
        })),
      )
      : undefined

    const ranked: RecalledMemoryItem[] = []

    for (const entry of entries) {
      let relevance: number
      if (!hasTextQuery && !hasQueryEmbedding) {
        relevance = 1.0
      } else {
        const bm25Score = bm25Scores?.get(entry.docId) ?? 0
        const recordEmbedding = resolvedEmbeddings.get(entry.docId) ?? entry.embedding

        if (hasQueryEmbedding && isValidEmbedding(recordEmbedding)) {
          const cosSim = Math.max(0, cosineSimilarity(queryEmbedding, recordEmbedding))
          if (hasTextQuery) {
            relevance = round4((1 - weight) * bm25Score + weight * cosSim)
          } else {
            relevance = round4(cosSim)
          }
        } else if (hasTextQuery) {
          relevance = bm25Score
        } else {
          relevance = 0
        }
      }

      if (relevance <= 0) continue

      const recency = computeRecencyDecay(Math.max(0, now - entry.timestamp) / MS_PER_DAY)
      const utility = clamp(MIN_UTILITY_SCORE, MAX_UTILITY_SCORE, entry.utilityScore)
      const score = round4(relevance * recency * utility)

      ranked.push({
        kind: entry.kind,
        id: entry.id,
        scope: entry.scope,
        score,
        relevance,
        recency,
        utilityScore: entry.utilityScore,
        quarantined: entry.quarantined,
        ...(entry.taintSources === undefined ? {} : { taintSources: [...entry.taintSources] }),
        timestamp: entry.timestamp,
        summaryText: entry.summaryText,
        ...(entry.fact === undefined ? {} : { fact: entry.fact }),
        ...(entry.procedure === undefined ? {} : { procedure: entry.procedure }),
        ...(entry.episode === undefined ? {} : { episode: entry.episode }),
      })
    }

    ranked.sort(compareRankedItems)
    return ranked.slice(0, limit)
  }

  const recallMemory = (query: RecallMemoryQuery = {}): readonly RecalledMemoryItem[] => {
    if (closed) return []
    const hasExplicitNow = typeof query.now === 'number' && Number.isFinite(query.now)
    const now = hasExplicitNow ? query.now! : Date.now()
    const limit = typeof query.limit === 'number' && Number.isInteger(query.limit) && query.limit > 0
      ? query.limit
      : DEFAULT_RECALL_LIMIT

    const prunePlan = getOrComputePrunePlan(now, hasExplicitNow)
    if (prunePlan.allIds.length > 0) {
      scheduleLazyPrune(now)
    }

    const entries = collectEligibleRecallCandidates(query, now, prunePlan.allIdSet)
    if (entries.length === 0) return []

    const normalizedQuery = typeof query.query === 'string' ? query.query.trim() : ''
    const queryEmbedding = isValidEmbedding(query.queryEmbedding)
      ? query.queryEmbedding
      : (normalizedQuery.length > 0 ? computeEmbeddingSync(normalizedQuery) : undefined)

    const resolvedEmbeddings = new Map<string, readonly number[]>()
    if (isValidEmbedding(queryEmbedding)) {
      for (const entry of entries) {
        if (isValidEmbedding(entry.embedding)) {
          resolvedEmbeddings.set(entry.docId, entry.embedding)
        } else {
          const lazyVec = computeEmbeddingSync(entry.text)
          if (lazyVec !== undefined) {
            resolvedEmbeddings.set(entry.docId, lazyVec)
          }
        }
      }
    }

    return scoreAndRankCandidates(entries, query.query, queryEmbedding, resolvedEmbeddings, now, limit)
  }

  const recallMemoryAsync = async (query: RecallMemoryQuery = {}): Promise<readonly RecalledMemoryItem[]> => {
    if (closed) return []
    const hasExplicitNow = typeof query.now === 'number' && Number.isFinite(query.now)
    const now = hasExplicitNow ? query.now! : Date.now()
    const limit = typeof query.limit === 'number' && Number.isInteger(query.limit) && query.limit > 0
      ? query.limit
      : DEFAULT_RECALL_LIMIT

    const prunePlan = getOrComputePrunePlan(now, hasExplicitNow)
    if (prunePlan.allIds.length > 0) {
      await pruneExpiredMemories({ now })
    }

    if (closed) return []
    const entries = collectEligibleRecallCandidates(query, now, new Set())
    if (entries.length === 0) return []

    const normalizedQuery = typeof query.query === 'string' ? query.query.trim() : ''
    const queryEmbedding = isValidEmbedding(query.queryEmbedding)
      ? query.queryEmbedding
      : (normalizedQuery.length > 0 ? await computeEmbeddingAsync(normalizedQuery) : undefined)

    const resolvedEmbeddings = new Map<string, readonly number[]>()
    const newlyEmbedded: Array<{ readonly entry: RecallCandidateEntry; readonly vec: readonly number[] }> = []

    if (isValidEmbedding(queryEmbedding)) {
      const toEmbed: RecallCandidateEntry[] = []
      for (const entry of entries) {
        if (isValidEmbedding(entry.embedding)) {
          resolvedEmbeddings.set(entry.docId, entry.embedding)
        } else {
          toEmbed.push(entry)
        }
      }
      if (toEmbed.length > 0) {
        const computed = await Promise.all(
          toEmbed.map(async (entry) => ({
            entry,
            vec: await computeEmbeddingAsync(entry.text),
          })),
        )
        for (const { entry, vec } of computed) {
          if (vec !== undefined) {
            resolvedEmbeddings.set(entry.docId, vec)
            newlyEmbedded.push({ entry, vec })
          }
        }
      }
    }

    // Lazily persist newly computed embeddings without clobbering concurrent record edits.
    if (newlyEmbedded.length > 0 && !closed) {
      await enqueueWrite(async () => {
        if (closed) return
        for (const { entry, vec } of newlyEmbedded) {
          if (entry.kind === 'profile') {
            const current = profileFactsTable.get(entry.id)
            if (current !== undefined && current.embedding === undefined && factSearchText(current) === entry.text) {
              await profileFactsTable.put(entry.id, { ...cloneFact(current), embedding: [...vec] })
            }
          } else if (entry.kind === 'procedure') {
            const current = proceduresTable.get(entry.id)
            if (current !== undefined && current.embedding === undefined && procedureSearchText(current) === entry.text) {
              await proceduresTable.put(entry.id, { ...cloneProcedure(current), embedding: [...vec] })
            }
          } else {
            const current = episodesTable.get(entry.id)
            if (current !== undefined && current.embedding === undefined && episodeSearchText(current) === entry.text) {
              await episodesTable.put(entry.id, { ...cloneEpisode(current), embedding: [...vec] })
            }
          }
        }
      })
    }

    return scoreAndRankCandidates(entries, query.query, queryEmbedding, resolvedEmbeddings, now, limit)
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
      const strategy = getConfig().memoryConflictStrategy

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

        const normalizedKey = fact.normalizedKey ?? normalizeMemoryKey(fact.key)
        const matchingClean: ProfileFact[] = []
        for (const [otherId, other] of profileFactsTable.entries()) {
          if (
            otherId !== targetId
            && !other.quarantined
            && other.scope === fact.scope
            && other.category === fact.category
            && (other.normalizedKey ?? normalizeMemoryKey(other.key)) === normalizedKey
          ) {
            matchingClean.push(other)
          }
        }

        if (matchingClean.length > 0) {
          matchingClean.sort((a, b) => b.updatedAt - a.updatedAt)
          const primaryClean = matchingClean[0]!
          const extraCleanIds = matchingClean.slice(1).map(c => c.id)
          await profileFactsTable.deleteMany([targetId, ...extraCleanIds])

          let nextValue = fact.value
          let conflictResolution: MemoryConflictResolution = 'superseded'
          let previousValue: string | undefined = primaryClean.value
          let nextRevision = (primaryClean.revision ?? 1) + 1
          let nextHistory = cloneConflictHistory(primaryClean.conflictHistory)

          if (normalizeComparableValue(primaryClean.value) === normalizeComparableValue(fact.value)) {
            nextValue = primaryClean.value
            conflictResolution = 'deduplicated'
            previousValue = undefined
            nextRevision = primaryClean.revision ?? 1
          } else if (strategy === 'merge') {
            const merged = mergeMemoryClauses(primaryClean.value, fact.value)
            if (normalizeComparableValue(merged) === normalizeComparableValue(primaryClean.value)) {
              nextValue = primaryClean.value
              conflictResolution = 'deduplicated'
              previousValue = undefined
              nextRevision = primaryClean.revision ?? 1
            } else {
              nextValue = merged
              conflictResolution = 'merged'
              nextHistory = appendConflictHistory(primaryClean.conflictHistory, primaryClean.value, now, 'unquarantined')
            }
          } else {
            nextValue = fact.value
            conflictResolution = 'superseded'
            nextHistory = appendConflictHistory(primaryClean.conflictHistory, primaryClean.value, now, 'unquarantined')
          }

          const embedding = await computeEmbeddingAsync(
            `${primaryClean.category} ${primaryClean.key} ${nextValue}`,
          ) ?? (nextValue === primaryClean.value ? primaryClean.embedding : fact.embedding)

          const mergedClean: ProfileFact = {
            id: primaryClean.id,
            scope: primaryClean.scope,
            category: primaryClean.category,
            key: primaryClean.key,
            normalizedKey,
            value: nextValue,
            confidence: Math.max(primaryClean.confidence, fact.confidence),
            provenance: primaryClean.provenance === 'user_explicit' ? 'user_explicit' : fact.provenance,
            quarantined: false,
            utilityScore: primaryClean.utilityScore,
            recallCount: primaryClean.recallCount,
            revision: nextRevision,
            ...(nextHistory === undefined ? {} : { conflictHistory: nextHistory }),
            pinned: Boolean(primaryClean.pinned || fact.pinned),
            ...(fact.expiresAt !== undefined
              ? { expiresAt: fact.expiresAt }
              : (primaryClean.expiresAt === undefined ? {} : { expiresAt: primaryClean.expiresAt })),
            ...(embedding === undefined ? {} : { embedding: [...embedding] }),
            createdAt: primaryClean.createdAt,
            updatedAt: now,
          }
          await profileFactsTable.put(mergedClean.id, mergedClean)
          return {
            found: true,
            id: mergedClean.id,
            decision,
            status: 'approved',
            kind: 'profile',
            scope: mergedClean.scope,
            quarantined: false,
            conflictResolution,
            mergedIntoId: mergedClean.id,
            ...(previousValue === undefined ? {} : { previousValue }),
            fact: cloneFact(mergedClean),
          }
        }

        const embedding = fact.embedding ?? await computeEmbeddingAsync(factSearchText(fact))
        const promoted: ProfileFact = {
          id: fact.id,
          scope: fact.scope,
          category: fact.category,
          key: fact.key,
          normalizedKey,
          value: fact.value,
          confidence: fact.confidence,
          provenance: fact.provenance,
          quarantined: false,
          utilityScore: fact.utilityScore,
          recallCount: fact.recallCount,
          revision: fact.revision ?? 1,
          ...(fact.conflictHistory === undefined ? {} : { conflictHistory: cloneConflictHistory(fact.conflictHistory)! }),
          pinned: fact.pinned ?? false,
          ...(fact.expiresAt === undefined ? {} : { expiresAt: fact.expiresAt }),
          ...(embedding === undefined ? {} : { embedding: [...embedding] }),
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
          conflictResolution: 'created',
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

        const normalizedKey = proc.normalizedKey ?? normalizeMemoryKey(proc.triggerPattern)
        const matchingClean: ProceduralRule[] = []
        for (const [otherId, other] of proceduresTable.entries()) {
          if (
            otherId !== targetId
            && !other.quarantined
            && other.scope === proc.scope
            && (other.normalizedKey ?? normalizeMemoryKey(other.triggerPattern)) === normalizedKey
          ) {
            matchingClean.push(other)
          }
        }

        if (matchingClean.length > 0) {
          matchingClean.sort((a, b) => b.updatedAt - a.updatedAt)
          const primaryClean = matchingClean[0]!
          const extraCleanIds = matchingClean.slice(1).map(c => c.id)
          await proceduresTable.deleteMany([targetId, ...extraCleanIds])

          let nextRuleText = proc.ruleText
          let conflictResolution: MemoryConflictResolution = 'superseded'
          let previousValue: string | undefined = primaryClean.ruleText
          let nextRevision = (primaryClean.revision ?? 1) + 1
          let nextHistory = cloneConflictHistory(primaryClean.conflictHistory)

          if (normalizeComparableValue(primaryClean.ruleText) === normalizeComparableValue(proc.ruleText)) {
            nextRuleText = primaryClean.ruleText
            conflictResolution = 'deduplicated'
            previousValue = undefined
            nextRevision = primaryClean.revision ?? 1
          } else if (strategy === 'merge') {
            const merged = mergeMemoryClauses(primaryClean.ruleText, proc.ruleText)
            if (normalizeComparableValue(merged) === normalizeComparableValue(primaryClean.ruleText)) {
              nextRuleText = primaryClean.ruleText
              conflictResolution = 'deduplicated'
              previousValue = undefined
              nextRevision = primaryClean.revision ?? 1
            } else {
              nextRuleText = merged
              conflictResolution = 'merged'
              nextHistory = appendConflictHistory(primaryClean.conflictHistory, primaryClean.ruleText, now, 'unquarantined')
            }
          } else {
            nextRuleText = proc.ruleText
            conflictResolution = 'superseded'
            nextHistory = appendConflictHistory(primaryClean.conflictHistory, primaryClean.ruleText, now, 'unquarantined')
          }

          const embedding = await computeEmbeddingAsync(
            `${primaryClean.triggerPattern} ${nextRuleText}`,
          ) ?? (nextRuleText === primaryClean.ruleText ? primaryClean.embedding : proc.embedding)

          const mergedClean: ProceduralRule = {
            id: primaryClean.id,
            scope: primaryClean.scope,
            triggerPattern: primaryClean.triggerPattern,
            normalizedKey,
            ruleText: nextRuleText,
            successCount: primaryClean.successCount,
            failureCount: primaryClean.failureCount,
            verified: true,
            quarantined: false,
            utilityScore: primaryClean.utilityScore,
            revision: nextRevision,
            ...(nextHistory === undefined ? {} : { conflictHistory: nextHistory }),
            pinned: Boolean(primaryClean.pinned || proc.pinned),
            ...(proc.expiresAt !== undefined
              ? { expiresAt: proc.expiresAt }
              : (primaryClean.expiresAt === undefined ? {} : { expiresAt: primaryClean.expiresAt })),
            ...(embedding === undefined ? {} : { embedding: [...embedding] }),
            createdAt: primaryClean.createdAt,
            updatedAt: now,
          }
          await proceduresTable.put(mergedClean.id, mergedClean)
          return {
            found: true,
            id: mergedClean.id,
            decision,
            status: 'approved',
            kind: 'procedure',
            scope: mergedClean.scope,
            quarantined: false,
            conflictResolution,
            mergedIntoId: mergedClean.id,
            ...(previousValue === undefined ? {} : { previousValue }),
            procedure: cloneProcedure(mergedClean),
          }
        }

        const embedding = proc.embedding ?? await computeEmbeddingAsync(procedureSearchText(proc))
        const promoted: ProceduralRule = {
          id: proc.id,
          scope: proc.scope,
          triggerPattern: proc.triggerPattern,
          normalizedKey,
          ruleText: proc.ruleText,
          successCount: proc.successCount,
          failureCount: proc.failureCount,
          verified: true,
          quarantined: false,
          utilityScore: proc.utilityScore,
          revision: proc.revision ?? 1,
          ...(proc.conflictHistory === undefined ? {} : { conflictHistory: cloneConflictHistory(proc.conflictHistory)! }),
          pinned: proc.pinned ?? false,
          ...(proc.expiresAt === undefined ? {} : { expiresAt: proc.expiresAt }),
          ...(embedding === undefined ? {} : { embedding: [...embedding] }),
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
          conflictResolution: 'created',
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
        const embedding = ep.embedding ?? await computeEmbeddingAsync(episodeSearchText(ep))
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
          pinned: ep.pinned ?? false,
          ...(ep.expiresAt === undefined ? {} : { expiresAt: ep.expiresAt }),
          ...(embedding === undefined ? {} : { embedding: [...embedding] }),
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
    const hasExplicitNow = typeof opts.now === 'number' && Number.isFinite(opts.now)
    const now = hasExplicitNow ? opts.now! : Date.now()

    const prunePlan = getOrComputePrunePlan(now, hasExplicitNow)
    if (prunePlan.allIds.length > 0) {
      scheduleLazyPrune(now)
    }

    const allowedScopes = resolveAllowedScopes({
      cwd: opts.cwd,
      scope: opts.scope,
      projectScopes: opts.projectScopes,
    })

    const effectiveMaxFacts = opts.maxFacts !== undefined && opts.maxFacts > 0 ? Math.floor(opts.maxFacts) : 8
    const effectiveMaxProcedures = opts.maxProcedures !== undefined && opts.maxProcedures > 0 ? Math.floor(opts.maxProcedures) : 6
    const effectiveMaxEpisodes = opts.maxEpisodes !== undefined && opts.maxEpisodes > 0 ? Math.floor(opts.maxEpisodes) : 4
    const normalizedGoalQuery = typeof opts.goalQuery === 'string'
      ? opts.goalQuery.trim().replace(/\s+/g, ' ')
      : ''

    const canUseCache = prunePlan.allIds.length === 0
    let cacheKey = ''
    if (canUseCache) {
      cacheKey = JSON.stringify([
        memoryRevision,
        cfg.memoryTtlDays,
        cfg.memoryMaxEntriesPerScope,
        Array.from(allowedScopes).sort(),
        normalizedGoalQuery,
        maxChars,
        effectiveMaxFacts,
        effectiveMaxProcedures,
        effectiveMaxEpisodes,
      ])
      const cached = promptContextCache.get(cacheKey)
      if (cached !== undefined) {
        promptContextCache.delete(cacheKey)
        promptContextCache.set(cacheKey, cached)
        return cached
      }
    }

    const facts: ProfileFact[] = []
    for (const [, f] of profileFactsTable.entries()) {
      if (!prunePlan.allIdSet.has(f.id)) facts.push(f)
    }
    const procedures: ProceduralRule[] = []
    for (const [, p] of proceduresTable.entries()) {
      if (!prunePlan.allIdSet.has(p.id)) procedures.push(p)
    }
    const episodes: MemoryEpisode[] = []
    for (const [, e] of episodesTable.entries()) {
      if (!prunePlan.allIdSet.has(e.id)) episodes.push(e)
    }

    const formatted = formatPersonalMemoryContextFromRecords(
      { facts, procedures, episodes },
      {
        allowedScopes,
        maxChars,
        maxFacts: effectiveMaxFacts,
        maxProcedures: effectiveMaxProcedures,
        maxEpisodes: effectiveMaxEpisodes,
        ...(normalizedGoalQuery.length > 0 ? { goalQuery: normalizedGoalQuery } : {}),
      },
    )

    if (canUseCache) {
      if (promptContextCache.size >= PROMPT_CONTEXT_CACHE_MAX_ENTRIES) {
        const oldestKey = promptContextCache.keys().next().value
        if (oldestKey !== undefined) {
          promptContextCache.delete(oldestKey)
        }
      }
      promptContextCache.set(cacheKey, formatted)
    }

    return formatted
  }

  const getMemoryStats = (query: MemoryStatsQuery = {}): MemoryStats => {
    if (closed) {
      return {
        activeCounts: { profile: 0, episode: 0, procedure: 0 },
        quarantinedCount: 0,
      }
    }
    const hasScopeFilter = query.scope !== undefined
      || query.cwd !== undefined
      || (query.projectScopes !== undefined && query.projectScopes.length > 0)
    const allowedScopes = hasScopeFilter
      ? resolveAllowedScopes({
        cwd: query.cwd,
        scope: query.scope,
        projectScopes: query.projectScopes,
      })
      : undefined
    const now = typeof query.now === 'number' && Number.isFinite(query.now) ? query.now : Date.now()
    const memoryTtlDays = getConfig().memoryTtlDays

    let profile = 0
    let episode = 0
    let procedure = 0
    let quarantinedCount = 0

    for (const [, fact] of profileFactsTable.entries()) {
      if (allowedScopes !== undefined && !allowedScopes.has(fact.scope)) continue
      if (fact.quarantined) {
        quarantinedCount += 1
      } else if (!isRecordExpired(fact, now, memoryTtlDays)) {
        profile += 1
      }
    }

    for (const [, ep] of episodesTable.entries()) {
      if (allowedScopes !== undefined && !allowedScopes.has(ep.scope)) continue
      if (ep.quarantined) {
        quarantinedCount += 1
      } else if (!isRecordExpired(ep, now, memoryTtlDays)) {
        episode += 1
      }
    }

    for (const [, proc] of proceduresTable.entries()) {
      if (allowedScopes !== undefined && !allowedScopes.has(proc.scope)) continue
      if (proc.quarantined) {
        quarantinedCount += 1
      } else if (!isRecordExpired(proc, now, memoryTtlDays)) {
        procedure += 1
      }
    }

    return {
      activeCounts: { profile, episode, procedure },
      quarantinedCount,
    }
  }

  return {
    deriveRepoScope,
    setMemoryEmbedder,
    rememberFact,
    upsertProcedure,
    recordEpisode,
    recallMemory,
    recallMemoryAsync,
    forgetMemory,
    pruneExpiredMemories,
    listQuarantinedMemories,
    approveQuarantinedMemory,
    recordMemoryOutcome,
    formatPersonalMemoryContext,
    getMemoryStats,
    consolidateLedgerEpisode,
    markClosed(): void {
      closed = true
    },
  }
}
