/**
 * Step 1: Zero-LLM deterministic fast check runner via `node:child_process`.
 *
 * Runs configured `checkCommands` sequentially (default) or concurrently
 * (`parallel: true`) in the agent's workspace directory with per-command
 * timeout and `AbortSignal` cancellation. Any non-zero exit or timeout fails
 * verification without invoking the Step-2 LLM Verifier.
 *
 * @module @dsh-bunny/verifier/checks
 */

import { spawn } from 'node:child_process'
import type { DeterministicCheckResult, VerificationVerdict } from './types.js'

const MAX_CAPTURED_BYTES = 8 * 1024

export interface RunDeterministicChecksOptions {
  readonly cwd: string
  readonly timeoutMs: number
  readonly signal?: AbortSignal
  /** When true, run all check commands concurrently via `Promise.all`. */
  readonly parallel?: boolean
}

export interface DeterministicChecksOutcome {
  readonly passed: boolean
  readonly results: readonly DeterministicCheckResult[]
  readonly failureVerdict?: VerificationVerdict
}

function createAbortError(reason?: unknown): Error {
  if (reason instanceof Error) return reason
  const err = new Error(typeof reason === 'string' && reason.length > 0 ? reason : 'Deterministic check aborted')
  err.name = 'AbortError'
  return err
}

function shellCommand(command: string): { file: string; args: string[] } {
  if (process.platform === 'win32') {
    return {
      file: process.env.ComSpec ?? 'cmd.exe',
      args: ['/d', '/s', '/c', command],
    }
  }
  return {
    file: '/bin/sh',
    args: ['-c', command],
  }
}

function runSingleCommand(
  command: string,
  options: RunDeterministicChecksOptions,
): Promise<DeterministicCheckResult> {
  if (options.signal?.aborted) {
    return Promise.reject(createAbortError(options.signal.reason))
  }

  return new Promise<DeterministicCheckResult>((resolve, reject) => {
    const startTime = Date.now()
    const { file, args } = shellCommand(command)
    const useProcessGroup = process.platform !== 'win32'
    const child = spawn(file, args, {
      cwd: options.cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: useProcessGroup,
      windowsHide: true,
    })

    let stdout = ''
    let stderr = ''
    let stdoutBytes = 0
    let stderrBytes = 0
    let timedOut = false
    let aborted = false
    let settled = false
    let forceKillTimer: NodeJS.Timeout | undefined

    const sendSignal = (sig: NodeJS.Signals): void => {
      if (useProcessGroup && typeof child.pid === 'number' && child.pid > 0) {
        try {
          process.kill(-child.pid, sig)
          return
        } catch {
          // Fall through to direct child kill if group already exited.
        }
      }
      try {
        child.kill(sig)
      } catch {
        // Ignore if process already exited.
      }
    }

    const killChild = (): void => {
      sendSignal('SIGTERM')
      forceKillTimer = setTimeout(() => {
        sendSignal('SIGKILL')
      }, 500)
      forceKillTimer.unref?.()
    }

    const timeoutTimer = setTimeout(() => {
      timedOut = true
      killChild()
    }, options.timeoutMs)
    timeoutTimer.unref?.()

    const onAbort = (): void => {
      aborted = true
      killChild()
    }
    options.signal?.addEventListener('abort', onAbort, { once: true })

    const cleanup = (): void => {
      clearTimeout(timeoutTimer)
      if (forceKillTimer !== undefined) clearTimeout(forceKillTimer)
      options.signal?.removeEventListener('abort', onAbort)
    }

    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdoutBytes >= MAX_CAPTURED_BYTES) return
      const remaining = MAX_CAPTURED_BYTES - stdoutBytes
      const slice = chunk.subarray(0, remaining)
      stdout += slice.toString('utf8')
      stdoutBytes += slice.length
    })

    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderrBytes >= MAX_CAPTURED_BYTES) return
      const remaining = MAX_CAPTURED_BYTES - stderrBytes
      const slice = chunk.subarray(0, remaining)
      stderr += slice.toString('utf8')
      stderrBytes += slice.length
    })

    child.on('error', (error: Error) => {
      if (settled) return
      settled = true
      cleanup()
      if (aborted) {
        reject(createAbortError(options.signal?.reason))
        return
      }
      resolve({
        command,
        exitCode: 1,
        signal: null,
        timedOut: false,
        stdout: stdout.trim(),
        stderr: (stderr.trim() || error.message).trim(),
        durationMs: Date.now() - startTime,
      })
    })

    child.on('close', (exitCode: number | null, termSignal: NodeJS.Signals | null) => {
      if (settled) return
      settled = true
      cleanup()
      if (aborted) {
        reject(createAbortError(options.signal?.reason))
        return
      }
      resolve({
        command,
        exitCode,
        signal: termSignal,
        timedOut,
        stdout: stdout.trim(),
        stderr: stderr.trim(),
        durationMs: Date.now() - startTime,
      })
    })
  })
}

function summarizeOutput(result: DeterministicCheckResult): string {
  const combined = [result.stderr, result.stdout].filter(s => s.length > 0).join('\n').trim()
  if (combined.length === 0) return ''
  return combined.length > 600 ? `${combined.slice(0, 600)}...` : combined
}

function buildFailureDetail(
  result: DeterministicCheckResult,
  timeoutMs: number,
): { issue: string; fix: string } {
  const outputSnippet = summarizeOutput(result)
  const reason = result.timedOut
    ? `Deterministic check timed out after ${timeoutMs}ms: \`${result.command}\``
    : `Deterministic check failed (exit ${result.exitCode ?? 'null'}${result.signal ? `, signal ${result.signal}` : ''}): \`${result.command}\``
  const issue = outputSnippet.length > 0 ? `${reason}\n${outputSnippet}` : reason
  const fix = `Fix the failure reported by \`${result.command}\` and ensure the command exits with status 0.`
  return { issue, fix }
}

/**
 * Format a concise summary of passed Step-1 deterministic checks for
 * passthrough into the Step-2 Verifier prompt.
 */
export function formatPassedChecksSummary(
  results: readonly DeterministicCheckResult[],
): string {
  const lines: string[] = []
  for (const result of results) {
    if (result.timedOut || result.exitCode !== 0) continue
    lines.push(`- \`${result.command}\` (exit 0, ${result.durationMs}ms)`)
  }
  return lines.join('\n')
}

/**
 * Execute Step-1 deterministic check commands sequentially (default) or
 * concurrently (`options.parallel === true`).
 *
 * Returns a ready-to-use `{ passed: false, source: 'deterministic', issues, requiredFixes }`
 * verdict if any command exits non-zero or times out.
 */
export async function runDeterministicChecks(
  commands: readonly string[],
  options: RunDeterministicChecksOptions,
): Promise<DeterministicChecksOutcome> {
  if (commands.length === 0) {
    return { passed: true, results: [] }
  }

  if (options.parallel && commands.length > 1) {
    options.signal?.throwIfAborted()
    const results = await Promise.all(
      commands.map(command => runSingleCommand(command, options)),
    )
    const failed = results.filter(r => r.timedOut || r.exitCode !== 0)
    if (failed.length > 0) {
      const issues: string[] = []
      const requiredFixes: string[] = []
      for (const failure of failed) {
        const detail = buildFailureDetail(failure, options.timeoutMs)
        issues.push(detail.issue)
        requiredFixes.push(detail.fix)
      }
      return {
        passed: false,
        results,
        failureVerdict: {
          passed: false,
          source: 'deterministic',
          issues,
          requiredFixes,
          checkResults: results,
        },
      }
    }
    return { passed: true, results }
  }

  const results: DeterministicCheckResult[] = []

  for (const command of commands) {
    options.signal?.throwIfAborted()
    const result = await runSingleCommand(command, options)
    results.push(result)

    if (result.timedOut || result.exitCode !== 0) {
      const { issue, fix } = buildFailureDetail(result, options.timeoutMs)
      return {
        passed: false,
        results,
        failureVerdict: {
          passed: false,
          source: 'deterministic',
          issues: [issue],
          requiredFixes: [fix],
          checkResults: results,
        },
      }
    }
  }

  return { passed: true, results }
}
