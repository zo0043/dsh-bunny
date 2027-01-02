/**
 * `@dsh-bunny/bundle` — Aggregated DeepSeek Harness Host+Client bundle mounting
 * the six `@dsh-bunny/*` core plugins plus the `bunny-dashboard` Host operator
 * slash-command bridge (`cordis.patch.yml` + Desktop/Web UI `./client`).
 *
 * @module @dsh-bunny/bundle
 */

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import {
  registerBunnyDashboardCommands,
  type BunnyDashboardConfig,
  type BunnyDashboardContextLike,
} from './dashboard.js'

/** Stable Cordis Host plugin identifier (matches `bunny-dashboard` in `cordis.patch.yml`). */
export const name = 'bunny-dashboard'

/** Zero hard dependencies so headless/minimal DSH profiles never stall. */
export const inject = [] as const

/** Published npm bundle package name. */
export const BUNDLE_NAME = '@dsh-bunny/bundle'

/** Absolute filesystem path to this bundle's `cordis.patch.yml`. */
export const PATCH_PATH = fileURLToPath(new URL('../cordis.patch.yml', import.meta.url))

/** Single plugin entry inside a Cordis `- insert:` patch block. */
export interface BundlePluginEntry {
  readonly id: string
  readonly name: string
  readonly service?: string
  readonly config?: Readonly<Record<string, unknown>>
}

/** Top-level `- insert:` operation inside `cordis.patch.yml`. */
export interface BundlePatchInsertOp {
  readonly insert: readonly BundlePluginEntry[]
}

/** Loaded and parsed representation of `cordis.patch.yml`. */
export interface LoadedBundlePatch {
  readonly path: string
  readonly raw: string
  readonly operations: readonly BundlePatchInsertOp[]
  readonly plugins: readonly BundlePluginEntry[]
}

/**
 * Canonical ordered list of plugins mounted by `@dsh-bunny/bundle`, aligned
 * with `packages/bundle/cordis.patch.yml` (6 core plugins + `bunny-dashboard` self-mount).
 */
export const BUNDLE_PLUGINS: readonly BundlePluginEntry[] = Object.freeze([
  Object.freeze({
    id: 'bunny-state',
    name: '@dsh-bunny/state',
    service: 'bunnyState',
    config: Object.freeze({
      softCompactRatio: 0.6,
    }),
  }),
  Object.freeze({
    id: 'bunny-guard',
    name: '@dsh-bunny/guard',
    service: 'bunnyGuard',
    config: Object.freeze({
      enforceOneLevelDelegation: true,
      mcpRugPullMode: 'block',
    }),
  }),
  Object.freeze({
    id: 'bunny-steward',
    name: '@dsh-bunny/steward',
    service: 'bunnySteward',
    config: Object.freeze({
      alwaysOn: true,
      inboxPolicy: 'guarded',
    }),
  }),
  Object.freeze({
    id: 'bunny-verifier',
    name: '@dsh-bunny/verifier',
    service: 'bunnyVerifier',
    config: Object.freeze({
      mode: 'on-workspace-changes',
      maxSilentReworks: 2,
    }),
  }),
  Object.freeze({
    id: 'bunny-hive',
    name: '@dsh-bunny/hive',
    service: 'bunnyHive',
    config: Object.freeze({
      maxSeatsPerRoom: 6,
      enforceSeatWriteScope: true,
    }),
  }),
  Object.freeze({
    id: 'bunny-heartbeat',
    name: '@dsh-bunny/heartbeat',
    service: 'bunnyHeartbeat',
    config: Object.freeze({
      enabled: true,
      intervalMs: 0,
      maxInterruptionsPerHour: 3,
      allowCriticalDuringQuietHours: true,
      deliverToIm: false,
    }),
  }),
  Object.freeze({
    id: 'bunny-dashboard',
    name: '@dsh-bunny/bundle',
  }),
])

/**
 * Activate the `bunny-dashboard` Host plugin on a Cordis Context.
 *
 * Uses optional Fiber-safe `ctx.inject(['commands'], ...)` to register the 9
 * human-direct operator slash commands (`/bunny-status`, `/bunny-approve-mcp`,
 * `/bunny-approve-memory`, `/bunny-reconcile`, `/bunny-heartbeat`,
 * `/bunny-approve-seat`, `/bunny-memory-prune`, `/bunny-verify`,
 * `/bunny-hive-cancel`) without blocking headless profiles that omit `commands`.
 */
export function apply(
  ctx: BunnyDashboardContextLike,
  config?: Partial<BunnyDashboardConfig>,
): void {
  registerBunnyDashboardCommands(ctx, config)
}

export {
  collectBunnyDashboardSnapshot,
  DEFAULT_MAX_VISIBLE_ITEMS,
  formatBunnyDashboardMarkdown,
  registerBunnyDashboardCommands,
  type BunnyDashboardConfig,
  type BunnyDashboardContextLike,
  type BunnyDashboardDigestItem,
  type BunnyDashboardGuardSnapshot,
  type BunnyDashboardHeartbeatSnapshot,
  type BunnyDashboardHivePendingApproval,
  type BunnyDashboardHiveRoomSummary,
  type BunnyDashboardHiveSeatSummary,
  type BunnyDashboardHiveSnapshot,
  type BunnyDashboardLedgerSnapshot,
  type BunnyDashboardMcpToolItem,
  type BunnyDashboardMemorySnapshot,
  type BunnyDashboardOutboundReceiptItem,
  type BunnyDashboardPlanStep,
  type BunnyDashboardPluginsAvailability,
  type BunnyDashboardQuarantinedMemory,
  type BunnyDashboardSnapshot,
  type BunnyDashboardStewardSnapshot,
  type CollectDashboardSnapshotOptions,
  type DisposableHandle,
  type DshCommandAgentLike,
  type DshCommandAgentSessionHeaderLike,
  type DshCommandAgentSessionLike,
  type DshCommandDefinition,
  type DshCommandInvocation,
  type DshCommandResult,
  type DshCommandsServiceLike,
  type DshLoggerLike,
  type DshSessionLookupLike,
} from './dashboard.js'

function stripInlineComment(rawValue: string): string {
  let quote: '"' | '\'' | undefined
  for (let i = 0; i < rawValue.length; i += 1) {
    const ch = rawValue[i]
    if (quote) {
      if (ch === '\\' && quote === '"') {
        i += 1
        continue
      }
      if (ch === quote) quote = undefined
      continue
    }
    if (ch === '"' || ch === '\'') {
      quote = ch
      continue
    }
    if (ch === '#' && (i === 0 || /\s/.test(rawValue[i - 1] ?? ''))) {
      return rawValue.slice(0, i).trim()
    }
  }
  return rawValue.trim()
}

function parseScalarValue(rawValue: string): unknown {
  const value = stripInlineComment(rawValue)
  if (value === 'true') return true
  if (value === 'false') return false
  if (value === 'null' || value === '~') return null
  if (value === '{}') return {}
  if (value === '[]') return []
  if (
    (value.startsWith('\'') && value.endsWith('\'') && value.length >= 2)
    || (value.startsWith('"') && value.endsWith('"') && value.length >= 2)
  ) {
    const inner = value.slice(1, -1)
    return value.startsWith('\'')
      ? inner.replace(/''/g, '\'')
      : JSON.parse(value)
  }
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value)) {
    return Number(value)
  }
  if ((value.startsWith('[') && value.endsWith(']')) || (value.startsWith('{') && value.endsWith('}'))) {
    return JSON.parse(value)
  }
  return value
}

function splitKeyValue(text: string): { key: string; value: string } {
  const colonIdx = text.indexOf(':')
  if (colonIdx <= 0) {
    throw new Error(`Invalid YAML mapping line in cordis.patch.yml: "${text}"`)
  }
  const key = text.slice(0, colonIdx).trim()
  const value = text.slice(colonIdx + 1).trim()
  return { key, value }
}

/**
 * Parse a standard Cordis bundle `cordis.patch.yml` containing `- insert:`
 * plugin entries and scalar/inline `config:` mappings.
 */
export function parseBundlePatchYaml(raw: string): readonly BundlePatchInsertOp[] {
  const operations: BundlePatchInsertOp[] = []
  let currentInsert: Array<{ id?: string; name?: string; config?: Record<string, unknown> }> | undefined
  let currentEntry: { id?: string; name?: string; config?: Record<string, unknown> } | undefined
  let entryIndent = -1
  let configIndent = -1

  const lines = raw.split(/\r?\n/)
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const line = lines[lineIndex] ?? ''
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue

    const indent = line.length - line.trimStart().length

    if (indent === 0 && trimmed === '- insert:') {
      currentInsert = []
      currentEntry = undefined
      entryIndent = -1
      configIndent = -1
      operations.push({ insert: currentInsert as unknown as readonly BundlePluginEntry[] })
      continue
    }

    if (!currentInsert) {
      throw new Error(`Unexpected YAML content before "- insert:" at line ${lineIndex + 1}: "${trimmed}"`)
    }

    // New item inside `- insert:` list
    if (trimmed.startsWith('- ') && (entryIndent === -1 || indent <= entryIndent)) {
      entryIndent = indent
      configIndent = -1
      currentEntry = {}
      currentInsert.push(currentEntry)
      const rest = trimmed.slice(2).trim()
      if (rest) {
        const { key, value } = splitKeyValue(rest)
        if (key === 'id') currentEntry.id = String(parseScalarValue(value))
        else if (key === 'name') currentEntry.name = String(parseScalarValue(value))
        else if (key === 'config') {
          currentEntry.config = {}
          configIndent = indent + 2
        }
      }
      continue
    }

    if (!currentEntry) {
      throw new Error(`Unexpected YAML entry at line ${lineIndex + 1}: "${trimmed}"`)
    }

    // Inside `config:` block of current plugin entry
    if (configIndent !== -1 && indent > configIndent) {
      if (!currentEntry.config) currentEntry.config = {}
      const { key, value } = splitKeyValue(trimmed)
      currentEntry.config[key] = parseScalarValue(value)
      continue
    }

    // Entry-level field (`id`, `name`, `config`)
    configIndent = -1
    const { key, value } = splitKeyValue(trimmed)
    if (key === 'id') {
      currentEntry.id = String(parseScalarValue(value))
    } else if (key === 'name') {
      currentEntry.name = String(parseScalarValue(value))
    } else if (key === 'config') {
      currentEntry.config = value ? (parseScalarValue(value) as Record<string, unknown>) : {}
      configIndent = indent
    } else {
      throw new Error(`Unsupported key "${key}" on plugin entry at line ${lineIndex + 1}`)
    }
  }

  for (const op of operations) {
    for (const entry of op.insert) {
      if (!entry.id || !entry.name) {
        throw new Error(`Incomplete cordis.patch.yml entry (missing id or name): ${JSON.stringify(entry)}`)
      }
    }
  }

  return operations
}

/**
 * Read and parse `@dsh-bunny/bundle`'s `cordis.patch.yml` from disk.
 */
export function loadBundlePatch(patchPath: string = PATCH_PATH): LoadedBundlePatch {
  const raw = readFileSync(patchPath, 'utf8')
  const operations = parseBundlePatchYaml(raw)
  const plugins = operations.flatMap(op => op.insert)
  return {
    path: patchPath,
    raw,
    operations,
    plugins,
  }
}
