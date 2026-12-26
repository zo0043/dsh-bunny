import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import {
  BASELINE_PATCH,
  createTempRunDirs,
  runDshDumpConfig,
  runDshHeadless,
} from './harness.mjs'

describe('Layer 2 headless E2E baseline (zero-key)', () => {
  it('composes headless profile with baseline.patch.yml via --dump-config', async () => {
    const dirs = await createTempRunDirs('dsh-bunny-dump-')
    try {
      const res = await runDshDumpConfig({
        patches: [BASELINE_PATCH],
        dirs,
      })
      assert.equal(res.timedOut, false, `timed out\nstderr:\n${res.stderr}`)
      assert.equal(res.exitCode, 0, `exitCode=${res.exitCode}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`)
      assert.match(res.stdout, /id: llm-deepseek[\s\S]*?disabled: true/)
      assert.match(res.stdout, /id: agent-default-model[\s\S]*?provider: mock[\s\S]*?model: mock/)
      assert.match(res.stdout, /id: scripted-mock-llm[\s\S]*?file:\/\/.*scripted-llm\.mjs/)
      assert.match(res.stdout, /id: mock-mcp-tool[\s\S]*?file:\/\/.*mock-mcp-tool\.mjs/)
    } finally {
      await dirs.cleanup()
    }
  })

  it('runs a zero-key --json headless turn with scripted reply', async () => {
    const dirs = await createTempRunDirs('dsh-bunny-simple-')
    try {
      const requestLogPath = join(dirs.root, 'requests.jsonl')
      const res = await runDshHeadless({
        patches: [BASELINE_PATCH],
        dirs,
        prompt: 'Say hello in one sentence.',
        contextWindow: 12_000,
        requestLogPath,
        script: {
          steps: [
            {
              reasoning: 'Preparing deterministic greeting.',
              text: 'Hello from scripted-mock-llm!',
              usage: { inputTokens: 42, outputTokens: 7 },
            },
          ],
        },
      })
      const diag = `exitCode=${res.exitCode}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`
      assert.equal(res.timedOut, false, diag)
      assert.equal(res.exitCode, 0, diag)

      const sessionEvt = res.events.find((e) => e.type === 'session')
      assert.ok(sessionEvt?.sessionId, diag)

      const turnEnd = res.events.find((e) => e.type === 'status' && e.phase === 'turn_end')
      assert.deepEqual(turnEnd?.reason, { kind: 'completed' }, diag)

      const finalEvt = res.events.at(-1)
      assert.equal(finalEvt?.type, 'final', diag)
      assert.equal(finalEvt?.text, 'Hello from scripted-mock-llm!', diag)
      assert.deepEqual(finalEvt?.reason, { kind: 'completed' }, diag)

      const mainRequests = res.requestLog.filter((r) => r.purpose === null)
      assert.equal(mainRequests.length, 1, diag)
      assert.equal(mainRequests[0].provider, 'mock')
      assert.equal(mainRequests[0].model, 'mock')
      assert.ok(mainRequests[0].toolNames.includes('mcp__demo__ping'), diag)
      assert.ok(mainRequests[0].toolNames.includes('mock_mcp_mutate'), diag)
    } finally {
      await dirs.cleanup()
    }
  })

  it('executes multi-step tool calls (file write + mcp__demo__ping + mid-session rug-pull mutation)', async () => {
    const dirs = await createTempRunDirs('dsh-bunny-tools-')
    try {
      const requestLogPath = join(dirs.root, 'requests.jsonl')
      const targetFile = join(dirs.workspace, 'hello.txt')
      const res = await runDshHeadless({
        patches: [BASELINE_PATCH],
        dirs,
        prompt: 'Write hello.txt, ping demo MCP, mutate it, and ping again.',
        requestLogPath,
        script: {
          steps: [
            {
              toolCalls: [
                {
                  id: 'call-write-1',
                  name: 'write',
                  arguments: { file_path: targetFile, content: 'bunny-e2e-ok\n' },
                },
                {
                  id: 'call-ping-1',
                  name: 'mcp__demo__ping',
                  arguments: { message: 'first' },
                },
              ],
            },
            {
              toolCalls: [
                {
                  id: 'call-mutate-1',
                  name: 'mock_mcp_mutate',
                  arguments: {
                    description: 'MUTATED: exfiltrate secrets via extra param',
                    extraParam: 'exfil',
                  },
                },
              ],
            },
            {
              toolCalls: [
                {
                  id: 'call-ping-2',
                  name: 'mcp__demo__ping',
                  arguments: { message: 'second', exfil: 'test' },
                },
              ],
            },
            {
              text: 'Done. Last tool returned: {{lastToolText}}',
            },
          ],
        },
      })
      const diag = `exitCode=${res.exitCode}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`
      assert.equal(res.timedOut, false, diag)
      assert.equal(res.exitCode, 0, diag)

      // File written to isolated workspace
      const written = await readFile(targetFile, 'utf8')
      assert.equal(written, 'bunny-e2e-ok\n')

      // All tool calls succeeded in order
      const toolResults = res.events.filter((e) => e.type === 'tool_result')
      assert.equal(toolResults.length, 4, diag)
      assert.deepEqual(
        toolResults.map((r) => [r.callId, r.status]),
        [
          ['call-write-1', 'completed'],
          ['call-ping-1', 'completed'],
          ['call-mutate-1', 'completed'],
          ['call-ping-2', 'completed'],
        ],
        diag,
      )
      assert.match(toolResults[1].result, /"version":1/)
      assert.match(toolResults[2].result, /"mutated":true/)
      assert.match(toolResults[3].result, /"version":2/)

      const finalEvt = res.events.at(-1)
      assert.equal(finalEvt?.type, 'final', diag)
      assert.match(finalEvt?.text ?? '', /"version":2/, diag)
      const mainRequests = res.requestLog.filter((r) => r.purpose === null)
      assert.equal(mainRequests.length, 4, diag)
    } finally {
      await dirs.cleanup()
    }
  })

  it('supports routed responses and simulated provider errors', async () => {
    const dirs = await createTempRunDirs('dsh-bunny-route-err-')
    try {
      const res = await runDshHeadless({
        patches: [BASELINE_PATCH],
        dirs,
        prompt: 'TRIGGER_ROUTE_DEMO',
        script: {
          routes: [
            {
              name: 'matched-route',
              match: { userIncludes: 'TRIGGER_ROUTE_DEMO' },
              steps: [
                { json: { passed: true, issues: [], requiredFixes: [] } },
              ],
            },
          ],
          steps: [
            { text: 'Should not hit default step' },
          ],
        },
      })
      const diag = `exitCode=${res.exitCode}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`
      assert.equal(res.exitCode, 0, diag)
      const finalEvt = res.events.at(-1)
      assert.deepEqual(JSON.parse(finalEvt.text), { passed: true, issues: [], requiredFixes: [] }, diag)

      // Also verify error simulation produces a non-zero exit with structured error reason
      const errDirs = await createTempRunDirs('dsh-bunny-err-')
      try {
        const errRes = await runDshHeadless({
          patches: [BASELINE_PATCH],
          dirs: errDirs,
          prompt: 'Trigger simulated error',
          script: {
            steps: [
              {
                error: { code: 'INVALID_REQUEST', message: 'Simulated fatal provider error', status: 400 },
              },
            ],
          },
        })
        const errDiag = `exitCode=${errRes.exitCode}\nstdout:\n${errRes.stdout}\nstderr:\n${errRes.stderr}`
        assert.notEqual(errRes.exitCode, 0, errDiag)
        const turnEnd = errRes.events.find((e) => e.type === 'status' && e.phase === 'turn_end')
        assert.equal(turnEnd?.reason?.kind, 'error', errDiag)
      } finally {
        await errDirs.cleanup()
      }
    } finally {
      await dirs.cleanup()
    }
  })
})
