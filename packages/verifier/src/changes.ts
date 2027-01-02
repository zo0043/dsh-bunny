/**
 * Per-turn workspace change and deliverable evidence tracking for
 * `@dsh-bunny/verifier`.
 *
 * Combines `ctx.get('workspaceChanges')` (handling both real DSH `workspace/changes`
 * event sequence keys and Layer 1 mock turn-number keys) with in-memory tracking
 * of successful file-modifying tool results and `deliverables/presented` events.
 *
 * @module @dsh-bunny/verifier/changes
 */

import type {
  DshAgent,
  DshRuntimeContext,
  DshSession,
  DshSessionEvent,
  DshToolExecution,
  DshToolExecutionResult,
  DshWorkspaceChangesService,
  DshWorkspaceChangesSummary,
  DshWorkspaceFileDiff,
  TurnChangeEvidence,
} from './types.js'

/** File-modifying and deliverable-producing tool names monitored per turn. */
export const MUTATING_TOOLS: ReadonlySet<string> = new Set([
  'write',
  'edit',
  'apply_patch',
  'write_file',
  'edit_file',
  'create_file',
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
  'fs_write',
  'fs_edit',
  'delete',
  'delete_file',
  'remove_file',
  'rm',
  'move',
  'rename',
  'present',
])

/** Shell/command execution tool names treated as potential workspace mutations when `workspaceChanges` is absent. */
export const SHELL_TOOLS: ReadonlySet<string> = new Set([
  'bash',
  'shell',
  'exec',
])

const PATH_FIELD_KEYS = [
  'file_path',
  'filePath',
  'path',
  'target_file',
  'targetFile',
  'TargetFile',
  'destination',
  'dest',
] as const

const PATCH_PATH_RE = /^\*\*\*\s+(?:Update|Add|Delete|Move to)\s+File:\s+(.+?)\s*$/gm
const MAX_DIFF_FILES = 5

function extractPatchPaths(text: string): string[] {
  const paths: string[] = []
  PATCH_PATH_RE.lastIndex = 0
  let match: RegExpExecArray | null = PATCH_PATH_RE.exec(text)
  while (match !== null) {
    const captured = match[1]?.trim()
    if (captured && captured.length > 0) paths.push(captured)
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

/** Extract candidate mutated or presented file paths from tool inputs/outputs. */
export function extractChangedPaths(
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

  return [...new Set(paths)]
}

interface SessionTurnChangeRecord {
  readonly modifiedPaths: Set<string>
  readonly presentedPaths: Set<string>
  /** Maps turn number -> latest `workspace/changes` session event seq. */
  readonly workspaceChangeSeqByTurn: Map<number, number>
  hasUnattributedMutation: boolean
  hasUnattributedShellMutation: boolean
}

function createEmptyRecord(): SessionTurnChangeRecord {
  return {
    modifiedPaths: new Set<string>(),
    presentedPaths: new Set<string>(),
    workspaceChangeSeqByTurn: new Map<number, number>(),
    hasUnattributedMutation: false,
    hasUnattributedShellMutation: false,
  }
}

export interface TurnChangeTracker {
  recordMutation(sessionId: string, paths: readonly string[]): void
  recordShellCall(sessionId: string): void
  recordPresented(sessionId: string, paths: readonly string[]): void
  recordWorkspaceChangesEvent(sessionId: string, turn: number, seq: number): void
  collectEvidence(
    ctx: DshRuntimeContext,
    agent: DshAgent,
    turn: number,
    signal?: AbortSignal,
  ): Promise<TurnChangeEvidence>
  clearSession(sessionId: string): void
}

/** Create an in-memory per-turn change tracker for all active sessions. */
export function createTurnChangeTracker(): TurnChangeTracker {
  const bySession = new Map<string, SessionTurnChangeRecord>()

  const getOrCreate = (sessionId: string): SessionTurnChangeRecord => {
    let record = bySession.get(sessionId)
    if (!record) {
      record = createEmptyRecord()
      bySession.set(sessionId, record)
    }
    return record
  }

  const findWorkspaceSummary = (
    workspaceChanges: DshWorkspaceChangesService,
    agent: DshAgent,
    turn: number,
    record: SessionTurnChangeRecord | undefined,
  ): { summary: DshWorkspaceChangesSummary; seq: number } | undefined => {
    const sessionId = agent.session.id
    const candidateSeqs: number[] = []

    const trackedSeq = record?.workspaceChangeSeqByTurn.get(turn)
    if (trackedSeq !== undefined) candidateSeqs.push(trackedSeq)

    // Scan ownEvents backwards for the latest `workspace/changes` event matching this turn.
    const events = agent.session.ownEvents?.()
    if (events) {
      for (let i = events.length - 1; i >= 0; i -= 1) {
        const ev = events[i]
        if (ev?.type === 'workspace/changes') {
          const evTurn = (ev.data as { turn?: unknown })?.turn
          if (evTurn === turn && !candidateSeqs.includes(ev.seq)) {
            candidateSeqs.push(ev.seq)
            break
          }
        }
      }
    }

    // Fallback: mock services / callers that key summaries directly by `turn`.
    if (!candidateSeqs.includes(turn)) {
      candidateSeqs.push(turn)
    }

    for (const seq of candidateSeqs) {
      const summary = workspaceChanges.summary(sessionId, seq)
      if (summary !== undefined) {
        return { summary, seq }
      }
    }
    return undefined
  }

  return {
    recordMutation(sessionId: string, paths: readonly string[]): void {
      const record = getOrCreate(sessionId)
      if (paths.length === 0) {
        record.hasUnattributedMutation = true
        return
      }
      for (const p of paths) record.modifiedPaths.add(p)
    },

    recordShellCall(sessionId: string): void {
      const record = getOrCreate(sessionId)
      record.hasUnattributedShellMutation = true
    },

    recordPresented(sessionId: string, paths: readonly string[]): void {
      const record = getOrCreate(sessionId)
      if (paths.length === 0) {
        record.hasUnattributedMutation = true
        return
      }
      for (const p of paths) record.presentedPaths.add(p)
    },

    recordWorkspaceChangesEvent(sessionId: string, turn: number, seq: number): void {
      const record = getOrCreate(sessionId)
      record.workspaceChangeSeqByTurn.set(turn, seq)
    },

    async collectEvidence(
      ctx: DshRuntimeContext,
      agent: DshAgent,
      turn: number,
      signal?: AbortSignal,
    ): Promise<TurnChangeEvidence> {
      const sessionId = agent.session.id
      const record = bySession.get(sessionId)
      const modifiedPaths = record ? [...record.modifiedPaths] : []
      const presentedPaths = record ? [...record.presentedPaths] : []

      let workspaceSummary: DshWorkspaceChangesSummary | undefined
      const diffs: DshWorkspaceFileDiff[] = []

      const workspaceChanges = ctx.get<DshWorkspaceChangesService>('workspaceChanges')
      const hasWorkspaceChangesService = Boolean(workspaceChanges && typeof workspaceChanges.summary === 'function')
      if (workspaceChanges && typeof workspaceChanges.summary === 'function') {
        const located = findWorkspaceSummary(workspaceChanges, agent, turn, record)
        if (located !== undefined) {
          workspaceSummary = located.summary
          if (typeof workspaceChanges.diff === 'function' && located.summary.files.length > 0) {
            const diffSignal = signal ?? new AbortController().signal
            const count = Math.min(located.summary.files.length, MAX_DIFF_FILES)
            for (let i = 0; i < count; i += 1) {
              if (diffSignal.aborted) break
              try {
                const fileDiff = await workspaceChanges.diff(sessionId, located.seq, i, diffSignal)
                if (fileDiff !== undefined) diffs.push(fileDiff)
              } catch (error: unknown) {
                if (diffSignal.aborted) throw error
                ctx.logger.debug?.(`bunny-verifier: diff(${sessionId}, ${located.seq}, ${i}) failed: ${String(error)}`)
              }
            }
          }
        }
      }

      const hasWorkspaceFiles = workspaceSummary !== undefined
        && (workspaceSummary.total > 0 || workspaceSummary.files.length > 0)
      const hasChanges = hasWorkspaceFiles
        || modifiedPaths.length > 0
        || presentedPaths.length > 0
        || (record?.hasUnattributedMutation ?? false)
        || (!hasWorkspaceChangesService && (record?.hasUnattributedShellMutation ?? false))

      return {
        hasChanges,
        modifiedPaths,
        presentedPaths,
        ...(workspaceSummary === undefined ? {} : { workspaceSummary }),
        diffs,
      }
    },

    clearSession(sessionId: string): void {
      bySession.delete(sessionId)
    },
  }
}

/**
 * Subscribe to `tools/result`, `session/event`, and direct `deliverables/presented`
 * to track workspace mutations and deliverables for non-verifier sessions.
 */
export function registerChangeTrackingHooks(
  ctx: DshRuntimeContext,
  tracker: TurnChangeTracker,
  isVerifierSession: (sessionId: string) => boolean,
): () => void {
  const offToolResult = ctx.on('tools/result', (exec: DshToolExecution, result: DshToolExecutionResult) => {
    if (!exec || !result || result.isError) return
    const sessionId = exec.agent?.session?.id
    if (!sessionId || isVerifierSession(sessionId)) return

    if (MUTATING_TOOLS.has(exec.name)) {
      const paths = extractChangedPaths(exec.name, exec.arguments, result.value)
      if (exec.name === 'present') {
        tracker.recordPresented(sessionId, paths)
      } else {
        tracker.recordMutation(sessionId, paths)
      }
      return
    }

    if (SHELL_TOOLS.has(exec.name)) {
      tracker.recordShellCall(sessionId)
    }
  })

  const offSessionEvent = ctx.on('session/event', (session: DshSession, event: DshSessionEvent) => {
    if (!session?.id || !event || isVerifierSession(session.id)) return
    if (event.type === 'deliverables/presented') {
      const files = (event.data as { files?: unknown })?.files
      tracker.recordPresented(session.id, extractFilesArrayPaths(files))
    } else if (event.type === 'workspace/changes') {
      const turn = (event.data as { turn?: unknown })?.turn
      if (typeof turn === 'number') {
        tracker.recordWorkspaceChangesEvent(session.id, turn, event.seq)
      }
    }
  })

  const offDeliverables = ctx.on('deliverables/presented', (...args: unknown[]) => {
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

    if (!sessionId || isVerifierSession(sessionId)) return
    tracker.recordPresented(sessionId, extractFilesArrayPaths(filesRaw))
  })

  return () => {
    offToolResult()
    offSessionEvent()
    offDeliverables()
  }
}
