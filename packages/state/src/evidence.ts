/**
 * Automatic evidence path capture from successful file-modifying tool results
 * and `deliverables/presented` events.
 *
 * @module @dsh-bunny/state/evidence
 */

import { dedupeStrings } from './schema.js'
import type { BunnyStateController } from './service.js'
import type {
  DshRuntimeContext,
  DshSession,
  DshSessionEvent,
  DshToolExecution,
  DshToolExecutionResult,
  ResolvedConfig,
} from './types.js'

/** File-mutating tool names that modify workspace files and invalidate prior verification. */
export const FILE_MUTATING_TOOLS: ReadonlySet<string> = new Set([
  'write',
  'edit',
  'apply_patch',
  'write_file',
  'edit_file',
  'create_file',
  'delete_file',
  'remove_file',
  'move_file',
  'rename_file',
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
  'fs_write',
  'fs_edit',
  'fs_delete',
  'fs_remove',
  'fs_move',
])

/** Non-mutating deliverable presentation tools monitored for evidence capture only. */
export const DELIVERABLE_TOOLS: ReadonlySet<string> = new Set([
  'present',
])

/** All file-modifying and deliverable tool names monitored for automatic evidence capture. */
export const FILE_MODIFYING_TOOLS: ReadonlySet<string> = new Set([
  ...FILE_MUTATING_TOOLS,
  ...DELIVERABLE_TOOLS,
])

const PATH_FIELD_KEYS = [
  'file_path',
  'filePath',
  'path',
  'target_file',
  'targetFile',
  'TargetFile',
] as const

const PATCH_PATH_RE = /^\*\*\*\s+(?:Update|Add|Delete|Move to)\s+File:\s+(.+?)\s*$/gm

function extractPatchPaths(text: string): string[] {
  const paths: string[] = []
  PATCH_PATH_RE.lastIndex = 0
  let match: RegExpExecArray | null = PATCH_PATH_RE.exec(text)
  while (match !== null) {
    const captured = match[1]?.trim()
    if (captured && captured.length > 0) {
      paths.push(captured)
    }
    match = PATCH_PATH_RE.exec(text)
  }
  return paths
}

function extractFilesArrayPaths(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const paths: string[] = []
  for (const item of raw) {
    if (typeof item === 'string' && item.trim().length > 0) {
      paths.push(item.trim())
    } else if (item !== null && typeof item === 'object') {
      const obj = item as Record<string, unknown>
      for (const key of PATH_FIELD_KEYS) {
        const val = obj[key]
        if (typeof val === 'string' && val.trim().length > 0) {
          paths.push(val.trim())
          break
        }
      }
    }
  }
  return paths
}

/**
 * Extract candidate file paths from tool arguments (and optionally result value
 * for `present`) for automatic Work Ledger evidence capture.
 */
export function extractEvidencePaths(
  toolName: string,
  rawArgs: unknown,
  resultValue?: unknown,
): string[] {
  const paths: string[] = []

  if (rawArgs !== null && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
    const args = rawArgs as Record<string, unknown>
    for (const key of PATH_FIELD_KEYS) {
      const val = args[key]
      if (typeof val === 'string' && val.trim().length > 0) {
        paths.push(val.trim())
      }
    }
    if (Array.isArray(args.paths)) {
      paths.push(...extractFilesArrayPaths(args.paths))
    }
    if (Array.isArray(args.files)) {
      paths.push(...extractFilesArrayPaths(args.files))
    }
    if (toolName === 'apply_patch') {
      for (const patchKey of ['patch', 'input', 'diff'] as const) {
        const patchText = args[patchKey]
        if (typeof patchText === 'string') {
          paths.push(...extractPatchPaths(patchText))
        }
      }
    }
  } else if (typeof rawArgs === 'string' && toolName === 'apply_patch') {
    paths.push(...extractPatchPaths(rawArgs))
  }

  if (toolName === 'present' && resultValue !== null && typeof resultValue === 'object') {
    const val = resultValue as { files?: unknown }
    if (Array.isArray(val.files)) {
      paths.push(...extractFilesArrayPaths(val.files))
    }
  }

  return dedupeStrings(paths)
}

/**
 * Register listeners on `tools/result`, `session/event` (`deliverables/presented`),
 * and direct `deliverables/presented` events to auto-capture evidence paths
 * and invalidate stale verification on actual file mutations.
 */
export function registerEvidenceCaptureHooks(
  ctx: DshRuntimeContext,
  controller: BunnyStateController,
  getConfig: () => ResolvedConfig,
): () => void {
  const recordSafely = (sessionId: string, paths: readonly string[]): void => {
    if (paths.length === 0) return
    void controller.recordEvidenceBatch(sessionId, paths).catch((error: unknown) => {
      ctx.logger.warn(`bunny-state: failed to persist auto-captured evidence for ${sessionId}: ${String(error)}`)
    })
  }

  const offToolResult = ctx.on('tools/result', (exec: DshToolExecution, result: DshToolExecutionResult) => {
    const cfg = getConfig()
    if (!cfg.enabled) return
    if (!result || result.isError) return
    if (!exec) return
    const sessionId = exec.agent?.session?.id
    if (!sessionId) return
    controller.observeSessionCwd(sessionId, exec.agent?.session?.header?.cwd)

    if (FILE_MUTATING_TOOLS.has(exec.name)) {
      const paths = cfg.autoCaptureEvidence
        ? extractEvidencePaths(exec.name, exec.arguments, result.value)
        : []
      void controller.recordMutationFromHook(sessionId, paths).catch((error: unknown) => {
        ctx.logger.warn(`bunny-state: failed to record file mutation for ${sessionId}: ${String(error)}`)
      })
      return
    }

    if (cfg.autoCaptureEvidence && DELIVERABLE_TOOLS.has(exec.name)) {
      const paths = extractEvidencePaths(exec.name, exec.arguments, result.value)
      recordSafely(sessionId, paths)
    }
  })

  // DSH `tool-present` records `session.append('deliverables/presented', { turn, callId, files })`,
  // which publishes over `session/event`.
  const offSessionEvent = ctx.on('session/event', (session: DshSession, event: DshSessionEvent) => {
    const cfg = getConfig()
    if (!cfg.enabled || !cfg.autoCaptureEvidence) return
    if (!session?.id || event?.type !== 'deliverables/presented') return
    const files = (event.data as { files?: unknown })?.files
    const paths = extractFilesArrayPaths(files)
    recordSafely(session.id, paths)
  })

  // Also support direct `deliverables/presented` Cordis emissions if a host/plugin emits it directly.
  const offDeliverables = ctx.on('deliverables/presented', (...args: unknown[]) => {
    const cfg = getConfig()
    if (!cfg.enabled || !cfg.autoCaptureEvidence) return
    const first = args[0]
    const second = args[1]
    let sessionId: string | undefined
    let filesRaw: unknown

    if (first !== null && typeof first === 'object') {
      const obj = first as Record<string, unknown>
      if (typeof obj.sessionId === 'string') {
        sessionId = obj.sessionId
        filesRaw = obj.files ?? obj.paths
      } else if (typeof obj.id === 'string' && second !== null && typeof second === 'object') {
        sessionId = obj.id
        filesRaw = (second as Record<string, unknown>).files ?? (second as Record<string, unknown>).paths
      } else if (obj.session !== null && typeof obj.session === 'object') {
        sessionId = (obj.session as { id?: string }).id
        filesRaw = obj.files ?? obj.paths
      }
    }
    if (!sessionId) return
    const paths = extractFilesArrayPaths(filesRaw)
    recordSafely(sessionId, paths)
  })

  return () => {
    offToolResult()
    offSessionEvent()
    offDeliverables()
  }
}
