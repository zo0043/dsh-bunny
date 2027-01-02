/**
 * Pure deterministic consensus & disagreement synthesis matrix builder for
 * `hive_think_independently` (P2-3: Heterogeneous Model Routing & Blind Synthesis).
 *
 * Gracefully combines structured `{ stance, confidence, keyEvidence, risks }`
 * outputs and unstructured prose conclusions across seats without throwing on
 * empty, running, aborted, or failed seats.
 *
 * @module @dsh-bunny/hive/synthesis
 */

import type {
  ThinkPerspectiveResult,
  ThinkSynthesisDisagreementPoint,
  ThinkSynthesisHighConfidenceFinding,
  ThinkSynthesisMatrix,
} from './types.js'

const MAX_PROSE_STANCE_CHARS = 160

const EXPLICIT_STANCE_LINE_RE = /^(?:[-*]\s*)?(?:stance|recommendation|verdict|decision|conclusion)\s*[:：]\s*(.+)$/imu

const HIGH_CONFIDENCE_LABELS = new Set([
  'high',
  'very high',
  'very-high',
  'very_high',
  'certain',
  'strong',
])

/**
 * Format a seat's optional `provider` and `model` override into a canonical label
 * (`"provider/model"`, `"model"`, or `"provider"`). Returns `undefined` when neither is set.
 */
export function formatSeatModelId(
  provider: string | undefined,
  model: string | undefined,
): string | undefined {
  const cleanProvider = typeof provider === 'string' ? provider.trim() : ''
  const cleanModel = typeof model === 'string' ? model.trim() : ''
  if (cleanProvider.length > 0 && cleanModel.length > 0) {
    return `${cleanProvider}/${cleanModel}`
  }
  if (cleanModel.length > 0) return cleanModel
  if (cleanProvider.length > 0) return cleanProvider
  return undefined
}

/**
 * Collect deduplicated, first-seen-ordered model identifiers across seats/perspectives.
 */
export function collectDistinctModels(
  items: ReadonlyArray<{ readonly provider?: string; readonly model?: string }>,
): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of items) {
    if (!item) continue
    const label = formatSeatModelId(item.provider, item.model)
    if (label !== undefined && !seen.has(label)) {
      seen.add(label)
      out.push(label)
    }
  }
  return out
}

const FILLER_VERBS_RE = /\b(?:use|using|recommend|recommended|recommends|prefer|preferred|prefers|adopt|adopted|adopts|choose|chosen|select|selected|should)\b/gu

const CONVERSATIONAL_PREAMBLE_RE = /^(?:(?:sure|certainly|of course|okay|ok|alright|yes|no problem|happy to help|glad to help|thanks|thank you)(?:[,!.\s:]|$)|(?:here(?:'s| is| are)\b|let me\b|i(?:'ve| have|'m| am)?\s+(?:analyzed|reviewed|examined|checked|inspected|looked at|evaluated|assessed|investigated|explored)\b)|(?:after\s+(?:analyzing|reviewing|examining|checking|evaluating|assessing)\b))/iu

const LEADING_INTERJECTION_RE = /^(?:sure|certainly|of course|okay|ok|alright)[,!\s]+/iu

/**
 * Normalize a stance or short claim string into a canonical comparison key:
 * case-folded with separators and punctuation collapsed to single spaces,
 * stripping common filler verbs (e.g. `use`, `recommend`, `prefer`) when non-empty content remains.
 */
export function normalizeStanceKey(raw: string): string {
  const collapsed = raw
    .toLowerCase()
    .replace(/[\p{P}\p{S}_]+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
  if (collapsed.length === 0) return ''
  const stripped = collapsed
    .replace(FILLER_VERBS_RE, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
  return stripped.length > 0 ? stripped : collapsed
}

/**
 * Determine whether a structured `confidence` value qualifies as high confidence:
 * numeric `>= 0.7` (in `[0, 1]`, or percentage `>= 70` in `(1, 100]`), or string `'high'` / `'very high'` / numeric strings.
 */
export function isHighConfidence(confidence: number | string | undefined): boolean {
  if (typeof confidence === 'number') {
    if (!Number.isFinite(confidence)) return false
    if (confidence <= 1) return confidence >= 0.7
    if (confidence <= 100) return confidence >= 70
    return false
  }
  if (typeof confidence === 'string') {
    const normalized = confidence.trim().toLowerCase()
    if (normalized.length === 0) return false
    if (HIGH_CONFIDENCE_LABELS.has(normalized)) return true
    if (normalized.endsWith('%')) {
      const pct = Number(normalized.slice(0, -1).trim())
      return Number.isFinite(pct) && pct >= 70 && pct <= 100
    }
    const num = Number(normalized)
    if (Number.isFinite(num)) {
      if (num <= 1) return num >= 0.7
      if (num <= 100) return num >= 70
    }
  }
  return false
}

function isPureJsonObjectString(text: string): boolean {
  if (!text.startsWith('{') || !text.endsWith('}')) return false
  try {
    const parsed: unknown = JSON.parse(text)
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
  } catch {
    return false
  }
}

function truncateProseStance(candidate: string): string {
  return candidate.length <= MAX_PROSE_STANCE_CHARS
    ? candidate
    : `${candidate.slice(0, MAX_PROSE_STANCE_CHARS - 3).trimEnd()}...`
}

/**
 * Extract a concise stance string from unstructured prose when `structured.stance` is absent.
 * Skips conversational preambles such as "I analyzed..." or "Sure...".
 */
function extractProseStance(conclusion: string | undefined): string | undefined {
  if (typeof conclusion !== 'string') return undefined
  const trimmed = conclusion.trim()
  if (trimmed.length === 0) return undefined
  if (isPureJsonObjectString(trimmed)) return undefined

  // Strip fenced code blocks before scanning prose lines so embedded JSON snippets don't become the stance.
  const withoutFences = trimmed.replace(/```[\s\S]*?```/gu, ' ').trim()
  const source = withoutFences.length > 0 ? withoutFences : trimmed

  const explicit = EXPLICIT_STANCE_LINE_RE.exec(source)
  if (explicit?.[1]) {
    const candidate = explicit[1].trim()
    if (candidate.length > 0) {
      return truncateProseStance(candidate)
    }
  }

  const lines = source
    .split(/\r?\n/u)
    .map(line => line.trim())
    .filter(line => line.length > 0)
  if (lines.length === 0) return undefined

  let firstCandidate: string | undefined
  for (const line of lines) {
    const sentences = line.split(/(?<=[.!?。！？])\s+/u)
    for (const rawSentence of sentences) {
      const sentence = rawSentence.trim()
      if (sentence.length === 0) continue
      if (firstCandidate === undefined) {
        firstCandidate = sentence
      }
      if (!CONVERSATIONAL_PREAMBLE_RE.test(sentence)) {
        return truncateProseStance(sentence)
      }
      // If a line starts with an interjection like "Sure, Use Redis.", strip the interjection if substantive text follows.
      const withoutInterjection = sentence.replace(LEADING_INTERJECTION_RE, '').trim()
      if (
        withoutInterjection.length > 0
        && withoutInterjection !== sentence
        && !CONVERSATIONAL_PREAMBLE_RE.test(withoutInterjection)
      ) {
        return truncateProseStance(withoutInterjection)
      }
    }
  }

  return firstCandidate !== undefined ? truncateProseStance(firstCandidate) : undefined
}

function deduplicateStrings(items: readonly string[] | undefined): string[] {
  if (!Array.isArray(items) || items.length === 0) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of items) {
    if (typeof raw !== 'string') continue
    const trimmed = raw.trim()
    if (trimmed.length === 0) continue
    const key = normalizeStanceKey(trimmed) || trimmed.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(trimmed)
  }
  return out
}

interface AnalyzedSeat {
  readonly seatId: string
  readonly stance: string
  readonly stanceKey: string
  readonly confidence?: number | string
}

/**
 * Pure deterministic synthesizer for `hive_think_independently` perspective results.
 *
 * Detects unanimous alignment vs divergent stances across completed seats, surfaces
 * shared evidence, collects high-confidence findings (`>= 0.7` or `'high'`), deduplicates
 * combined risks, and reports model diversity across all seats.
 */
export function buildThinkSynthesisMatrix(
  perspectives: readonly ThinkPerspectiveResult[],
): ThinkSynthesisMatrix {
  if (!Array.isArray(perspectives) || perspectives.length === 0) {
    return {
      consensusPoints: [],
      disagreementPoints: [],
      highConfidenceFindings: [],
      combinedRisks: [],
      modelDiversity: [],
      hasDivergentStances: false,
    }
  }

  const modelDiversity = collectDistinctModels(perspectives)
  const analyzedSeats: AnalyzedSeat[] = []
  const highConfidenceFindings: ThinkSynthesisHighConfidenceFinding[] = []

  // Normalized key -> { displayText, seatIds } for cross-seat evidence deduplication & consensus detection.
  const evidenceByKey = new Map<string, { text: string; seatIds: Set<string> }>()
  // Normalized key -> displayText for cross-seat risk deduplication.
  const riskByKey = new Map<string, string>()

  for (const perspective of perspectives) {
    if (!perspective || perspective.status !== 'completed') continue

    const seatId = typeof perspective.seatId === 'string' ? perspective.seatId : ''
    const structured = perspective.structured
    const rawStructuredStance = typeof structured?.stance === 'string' && structured.stance.trim().length > 0
      ? structured.stance.trim()
      : undefined
    const extractedStance = rawStructuredStance ?? extractProseStance(perspective.conclusion)
    const stanceKey = extractedStance !== undefined ? normalizeStanceKey(extractedStance) : ''
    const confidence = structured?.confidence

    if (extractedStance !== undefined && stanceKey.length > 0) {
      analyzedSeats.push({
        seatId,
        stance: extractedStance,
        stanceKey,
        ...(confidence === undefined ? {} : { confidence }),
      })
    }

    const seatEvidence = deduplicateStrings(structured?.keyEvidence)
    for (const item of seatEvidence) {
      const key = normalizeStanceKey(item) || item.toLowerCase()
      const existing = evidenceByKey.get(key)
      if (existing) {
        existing.seatIds.add(seatId)
      } else {
        evidenceByKey.set(key, { text: item, seatIds: new Set([seatId]) })
      }
    }

    const seatRisks = deduplicateStrings(structured?.risks)
    for (const risk of seatRisks) {
      const key = normalizeStanceKey(risk) || risk.toLowerCase()
      if (!riskByKey.has(key)) {
        riskByKey.set(key, risk)
      }
    }

    if (confidence !== undefined && isHighConfidence(confidence)) {
      highConfidenceFindings.push({
        seatId,
        stance: extractedStance ?? (perspective.angle?.trim() || '(unspecified)'),
        keyEvidence: seatEvidence,
        confidence,
      })
    }
  }

  // Group completed seats with stances by normalized stance key (preserving first-seen order).
  const stanceGroups = new Map<string, AnalyzedSeat[]>()
  for (const seat of analyzedSeats) {
    const group = stanceGroups.get(seat.stanceKey)
    if (group) {
      group.push(seat)
    } else {
      stanceGroups.set(seat.stanceKey, [seat])
    }
  }

  const hasDivergentStances = stanceGroups.size >= 2
  const consensusPoints: string[] = []
  const disagreementPoints: ThinkSynthesisDisagreementPoint[] = []

  if (!hasDivergentStances && stanceGroups.size === 1) {
    const onlyGroup = [...stanceGroups.values()][0]!
    if (onlyGroup.length >= 2) {
      const canonicalStance = onlyGroup[0]!.stance
      const seatIds = onlyGroup.map(s => s.seatId).join(', ')
      consensusPoints.push(`Aligned stance (${seatIds}): ${canonicalStance}`)
    }
  } else if (hasDivergentStances) {
    disagreementPoints.push({
      dimension: 'overall_stance',
      positions: analyzedSeats.map(seat => ({
        seatId: seat.seatId,
        stance: seat.stance,
        ...(seat.confidence === undefined ? {} : { confidence: seat.confidence }),
      })),
    })

    // Surface partial majority/subgroup alignments when >= 2 seats share a stance despite overall divergence.
    for (const group of stanceGroups.values()) {
      if (group.length >= 2) {
        const canonicalStance = group[0]!.stance
        const seatIds = group.map(s => s.seatId).join(', ')
        consensusPoints.push(
          `Partial alignment (${group.length}/${analyzedSeats.length} seats: ${seatIds}): ${canonicalStance}`,
        )
      }
    }
  }

  // Surface evidence items independently corroborated by >= 2 completed seats.
  for (const entry of evidenceByKey.values()) {
    if (entry.seatIds.size >= 2) {
      consensusPoints.push(`Shared evidence (${[...entry.seatIds].join(', ')}): ${entry.text}`)
    }
  }

  return {
    consensusPoints,
    disagreementPoints,
    highConfidenceFindings,
    combinedRisks: [...riskByKey.values()],
    modelDiversity,
    hasDivergentStances,
  }
}
