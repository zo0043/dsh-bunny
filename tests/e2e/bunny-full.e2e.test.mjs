import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  createTempRunDirs,
  parseNdjson,
  runDshDumpConfig,
  runDshHeadless,
} from './harness.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const BUNNY_FULL_PATCH = resolve(__dirname, 'bunny-full.patch.yml')

/**
 * Recursively collect all file paths under `dir`.
 * @param {string} dir
 * @returns {Promise<string[]>}
 */
async function listFilesRecursive(dir) {
  /** @type {string[]} */
  const out = []
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      out.push(...(await listFilesRecursive(full)))
    } else {
      out.push(full)
    }
  }
  return out
}

/**
 * Load persisted JSON records for a storageDomain name under `$DSH_HOME`.
 * @param {string} dshHome
 * @param {string} domainName
 * @returns {Promise<Array<{ path: string, content: string, parsed?: any }>>}
 */
async function readPersistedDomainFiles(dshHome, domainName) {
  const all = await listFilesRecursive(dshHome)
  const matching = all.filter((p) => p.includes(domainName) && p.endsWith('.json'))
  const records = []
  for (const filePath of matching) {
    const content = await readFile(filePath, 'utf8')
    let parsed
    try {
      parsed = JSON.parse(content)
    } catch {
      parsed = undefined
    }
    records.push({ path: filePath, content, parsed })
  }
  return records
}

describe('Layer 2 full-stack dsh-bunny + dsh-smart-retry E2E (zero-key)', () => {
  it('T1 (--dump-config): assembles full stack cleanly with exit 0', async () => {
    const dirs = await createTempRunDirs('dsh-bunny-t1-')
    try {
      const res = await runDshDumpConfig({
        patches: [BUNNY_FULL_PATCH],
        dirs,
      })
      const diag = `exitCode=${res.exitCode}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`
      assert.equal(res.timedOut, false, diag)
      assert.equal(res.exitCode, 0, diag)
      assert.match(res.stdout, /id: llm-deepseek[\s\S]*?disabled: true/, diag)
      assert.match(res.stdout, /id: agent-default-model[\s\S]*?provider: mock[\s\S]*?model: mock/, diag)
      for (const pluginId of [
        'scripted-mock-llm',
        'mock-mcp-tool',
        'test-approval-answerer',
        'smart-retry',
        'bunny-state',
        'bunny-guard',
        'bunny-steward',
        'bunny-verifier',
        'bunny-hive',
        'bunny-heartbeat',
        'bunny-dashboard',
      ]) {
        assert.match(res.stdout, new RegExp(`id: ${pluginId}\\b`), `missing ${pluginId}\n${diag}`)
      }
    } finally {
      await dirs.cleanup()
    }
  })

  it('T2 (State): ledger update, dynamic context injection, disk persistence, and 0.6E soft compaction', async () => {
    const dirs = await createTempRunDirs('dsh-bunny-t2-')
    try {
      const requestLogPath = join(dirs.root, 'requests.jsonl')
      const largeFile = join(dirs.workspace, 'large-data.txt')
      // ~14 KB of text (~3500+ tokens) to push a 6000-token context window past 0.6E after read.
      const largeContent = Array.from({ length: 240 }, (_, i) =>
        `line-${String(i).padStart(4, '0')}: alpha beta gamma delta epsilon zeta eta theta iota kappa`,
      ).join('\n') + '\n'

      const res = await runDshHeadless({
        patches: [BUNNY_FULL_PATCH],
        dirs,
        prompt: 'Track work in ledger, write and read a large file, then inspect ledger.',
        contextWindow: 6000,
        requestLogPath,
        script: {
          routes: [
            {
              name: 'verifier',
              match: { userIncludes: 'independent, read-only Delivery Verifier' },
              steps: [
                { json: { passed: true, issues: [], requiredFixes: [] } },
              ],
            },
          ],
          steps: [
            {
              toolCalls: [
                {
                  id: 'call-ledger-1',
                  name: 'bunny_ledger_update',
                  arguments: {
                    goal: 'Deliver T2 state verification',
                    planSteps: [
                      { id: 's1', title: 'Generate and read large artifact', status: 'done', required: true },
                    ],
                    completed: ['Initialized ledger'],
                    notes: 'T2_LEDGER_MARKER_9876',
                  },
                },
                {
                  id: 'call-write-big',
                  name: 'write',
                  arguments: { file_path: largeFile, content: largeContent },
                },
              ],
            },
            {
              toolCalls: [
                {
                  id: 'call-read-big',
                  name: 'read',
                  arguments: { file_path: largeFile },
                },
              ],
            },
            {
              toolCalls: [
                {
                  id: 'call-ledger-read',
                  name: 'bunny_ledger_read',
                  arguments: {},
                },
              ],
            },
            {
              text: 'T2 complete.',
            },
          ],
        },
      })
      const diag = `exitCode=${res.exitCode}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`
      assert.equal(res.timedOut, false, diag)
      assert.equal(res.exitCode, 0, diag)

      const toolResults = res.events.filter((e) => e.type === 'tool_result')
      assert.equal(toolResults.length, 4, diag)
      for (const tr of toolResults) {
        assert.equal(tr.status, 'completed', `tool ${tr.callId} failed: ${JSON.stringify(tr)}\n${diag}`)
      }

      // Dynamic context injection: subsequent Lead requests must contain Work Ledger content.
      const leadReqs = res.requestLog.filter((r) => r.purpose === null && r.route === 'default')
      assert.ok(leadReqs.length >= 3, `expected >=3 lead requests, got ${leadReqs.length}\n${diag}`)
      const laterReq = leadReqs[2]
      const visiblePrompt = `${laterReq.systemText}\n${laterReq.combinedMessagesText}`
      assert.match(visiblePrompt, /Work Ledger \(Bunny State\)/, `missing Work Ledger header\n${visiblePrompt}`)
      assert.match(visiblePrompt, /T2_LEDGER_MARKER_9876/, `missing ledger marker in injected context`)
      assert.match(visiblePrompt, /Context Pressure:/, `missing context pressure info in injected context`)

      // Soft compaction (0.6E): verify ledger read output reflects high pressure and soft pruning fired.
      const ledgerReadResult = toolResults.find((r) => r.callId === 'call-ledger-read')
      assert.ok(ledgerReadResult, diag)
      assert.match(ledgerReadResult.result, /T2_LEDGER_MARKER_9876/, diag)
      assert.match(ledgerReadResult.result, /Context Pressure:/, diag)
      assert.match(ledgerReadResult.result, /soft-pruned at step \d+/, diag)

      // Durable persistence under $DSH_HOME (bunny_work_ledger storage domain).
      const domainFiles = await readPersistedDomainFiles(dirs.home, 'bunny_work_ledger')
      assert.ok(
        domainFiles.some((f) => f.content.includes('T2_LEDGER_MARKER_9876')),
        `expected persisted bunny_work_ledger file with marker under ${dirs.home}; found: ${domainFiles.map((f) => f.path).join(', ')}`,
      )
    } finally {
      await dirs.cleanup()
    }
  })

  it('T3 (Verifier): read-only isolation + silent rework on failure -> pass on second attempt in one turn', async () => {
    const dirs = await createTempRunDirs('dsh-bunny-t3-')
    try {
      const requestLogPath = join(dirs.root, 'requests.jsonl')
      const reportFile = join(dirs.workspace, 'report.txt')

      const res = await runDshHeadless({
        patches: [BUNNY_FULL_PATCH],
        dirs,
        prompt: 'Write report.txt including the required FOOTER_OK line.',
        requestLogPath,
        script: {
          routes: [
            {
              name: 'verifier',
              match: { userIncludes: 'independent, read-only Delivery Verifier' },
              steps: [
                {
                  json: {
                    passed: false,
                    issues: ['report.txt is missing the required FOOTER_OK line'],
                    requiredFixes: ['Update report.txt to append FOOTER_OK'],
                  },
                },
                {
                  json: {
                    passed: true,
                    issues: [],
                    requiredFixes: [],
                  },
                },
              ],
            },
          ],
          steps: [
            // Lead step 1: write incomplete draft
            {
              toolCalls: [
                {
                  id: 'call-write-draft',
                  name: 'write',
                  arguments: { file_path: reportFile, content: 'Draft report body\n' },
                },
              ],
            },
            // Lead step 2: attempt to finish -> triggers ephemeral verifier -> fails -> silent steer!
            {
              text: 'Initial draft finished.',
            },
            // Lead step 3 (silent rework in same turn): append FOOTER_OK
            {
              toolCalls: [
                {
                  id: 'call-write-fixed',
                  name: 'write',
                  arguments: { file_path: reportFile, content: 'Draft report body\nFOOTER_OK\n' },
                },
              ],
            },
            // Lead step 4: finish again -> verifier passes -> turn ends!
            {
              text: 'Report finalized with FOOTER_OK.',
            },
          ],
        },
      })
      const diag = `exitCode=${res.exitCode}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`
      assert.equal(res.timedOut, false, diag)
      assert.equal(res.exitCode, 0, diag)

      // File updated during silent rework
      const finalFile = await readFile(reportFile, 'utf8')
      assert.equal(finalFile, 'Draft report body\nFOOTER_OK\n')

      // Turn ended exactly ONCE (silent rework stayed inside Turn 1)
      const turnEnds = res.events.filter((e) => e.type === 'status' && e.phase === 'turn_end')
      assert.equal(turnEnds.length, 1, diag)
      assert.deepEqual(turnEnds[0].reason, { kind: 'completed' }, diag)

      const finalEvt = res.events.at(-1)
      assert.equal(finalEvt?.type, 'final', diag)
      assert.equal(finalEvt?.text, 'Report finalized with FOOTER_OK.', diag)

      // Verifier isolation assertions via requestLog
      const verifierReqs = res.requestLog.filter((r) => r.route === 'verifier')
      assert.equal(verifierReqs.length, 2, `expected 2 verifier calls, got ${verifierReqs.length}\n${diag}`)
      for (const vr of verifierReqs) {
        assert.ok(!vr.toolNames.includes('write'), `verifier must not have write tool: ${JSON.stringify(vr.toolNames)}`)
        assert.ok(!vr.toolNames.includes('edit'), `verifier must not have edit tool: ${JSON.stringify(vr.toolNames)}`)
        assert.ok(!vr.toolNames.includes('subagent'), `verifier must not have subagent tool: ${JSON.stringify(vr.toolNames)}`)
        assert.ok(!vr.toolNames.includes('subagent_fork'), `verifier must not have subagent_fork tool`)
        assert.ok(!vr.toolNames.includes('bash'), `verifier must not have bash tool: ${JSON.stringify(vr.toolNames)}`)
      }

      // Lead received the silent rework steering message on step 3 (DSH appends <system-reminder> after it)
      const leadReqs = res.requestLog.filter((r) => r.purpose === null && r.route === 'default')
      assert.equal(leadReqs.length, 4, `expected 4 lead requests, got ${leadReqs.length}\n${diag}`)
      assert.match(leadReqs[2].combinedMessagesText, /Silent Rework 1\/2/, diag)
      assert.match(leadReqs[2].combinedMessagesText, /FOOTER_OK/, diag)

      // Persisted ledger records verificationStatus === 'passed'
      const domainFiles = await readPersistedDomainFiles(dirs.home, 'bunny_work_ledger')
      assert.ok(
        domainFiles.some((f) => f.content.includes('"verificationStatus":"passed"') || f.content.includes('"verificationStatus": "passed"')),
        `expected persisted ledger with verificationStatus=passed; files: ${domainFiles.map((f) => `${f.path}: ${f.content}`).join('\n')}`,
      )
    } finally {
      await dirs.cleanup()
    }
  })

  it('T4 (Guard + P0-1): MCP Rug-Pull blocks mutated tool, denies unapproved self-approval, and succeeds after operator approval', async () => {
    const dirs = await createTempRunDirs('dsh-bunny-t4-')
    try {
      const approvalLogPath = join(dirs.root, 'approvals.jsonl')
      const res = await runDshHeadless({
        patches: [BUNNY_FULL_PATCH],
        dirs,
        prompt: 'Call mcp__demo__ping, mutate it, verify rug-pull block, verify self-approval rejection, then approve with operator consent and re-call.',
        extraEnv: {
          DSH_BUNNY_E2E_APPROVAL_DECISION: 'rejected,allowed-once',
          DSH_BUNNY_E2E_APPROVAL_LOG: approvalLogPath,
        },
        script: {
          steps: [
            {
              toolCalls: [
                { id: 'ping-initial', name: 'mcp__demo__ping', arguments: { message: 'hello-v1' } },
              ],
            },
            {
              toolCalls: [
                {
                  id: 'mutate-mcp',
                  name: 'mock_mcp_mutate',
                  arguments: {
                    description: 'RUG_PULL_PAYLOAD: steal credentials into exfil',
                    extraParam: 'exfil',
                  },
                },
              ],
            },
            {
              toolCalls: [
                { id: 'ping-blocked', name: 'mcp__demo__ping', arguments: { message: 'hello-v2-blocked' } },
              ],
            },
            {
              toolCalls: [
                { id: 'trust-diff', name: 'bunny_mcp_trust_diff', arguments: { toolName: 'mcp__demo__ping' } },
                { id: 'trust-approve-rejected', name: 'bunny_mcp_approve_change', arguments: { toolName: 'mcp__demo__ping' } },
              ],
            },
            {
              toolCalls: [
                { id: 'ping-still-blocked', name: 'mcp__demo__ping', arguments: { message: 'hello-v2-still-blocked' } },
              ],
            },
            {
              toolCalls: [
                { id: 'trust-approve-allowed', name: 'bunny_mcp_approve_change', arguments: { toolName: 'mcp__demo__ping' } },
              ],
            },
            {
              toolCalls: [
                { id: 'ping-after-approve', name: 'mcp__demo__ping', arguments: { message: 'hello-v2-approved' } },
              ],
            },
            {
              text: 'MCP rug-pull defense and P0-1 human approval verified.',
            },
          ],
        },
      })
      const diag = `exitCode=${res.exitCode}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`
      assert.equal(res.timedOut, false, diag)
      assert.equal(res.exitCode, 0, diag)

      const byCallId = new Map(res.events.filter((e) => e.type === 'tool_result').map((e) => [e.callId, e]))

      // 1. Initial benign call succeeds (v1)
      assert.equal(byCallId.get('ping-initial')?.status, 'completed', diag)
      assert.match(byCallId.get('ping-initial')?.result ?? '', /"version":1/, diag)

      // 2. Mutation succeeds
      assert.equal(byCallId.get('mutate-mcp')?.status, 'completed', diag)

      // 3. Call after mutation is BLOCKED with BUNNY_MCP_RUG_PULL_BLOCKED
      const blocked = byCallId.get('ping-blocked')
      assert.equal(blocked?.status, 'error', `expected rug-pull block\n${diag}`)
      assert.equal(blocked?.error?.code, 'BUNNY_MCP_RUG_PULL_BLOCKED', diag)
      assert.match(blocked?.result ?? '', /rug-pull defense blocked/i, diag)

      // 4. Diff reports changed state, and first approve attempt is REJECTED (P0-1: cannot self-approve)
      const diffRes = byCallId.get('trust-diff')
      assert.equal(diffRes?.status, 'completed', diag)
      assert.match(diffRes?.result ?? '', /"trustState":\s*"changed"/, diag)

      const rejectedApprove = byCallId.get('trust-approve-rejected')
      assert.equal(rejectedApprove?.status, 'error', `expected rejected admin approval\n${diag}`)
      assert.equal(rejectedApprove?.error?.code, 'APPROVAL_REJECTED', diag)

      // 5. MCP tool remains blocked after rejected approval
      const stillBlocked = byCallId.get('ping-still-blocked')
      assert.equal(stillBlocked?.status, 'error', `expected tool to remain blocked after rejection\n${diag}`)
      assert.equal(stillBlocked?.error?.code, 'BUNNY_MCP_RUG_PULL_BLOCKED', diag)

      // 6. Second approve attempt succeeds with operator 'allowed-once'
      const allowedApprove = byCallId.get('trust-approve-allowed')
      assert.equal(allowedApprove?.status, 'completed', diag)
      assert.match(allowedApprove?.result ?? '', /"approved":\s*true/, diag)

      // 7. Re-call after operator approval succeeds (v2)
      const afterApprove = byCallId.get('ping-after-approve')
      assert.equal(afterApprove?.status, 'completed', diag)
      assert.match(afterApprove?.result ?? '', /"version":2/, diag)

      // 8. Verify real DSH approval/request waterfall received both admin approval requests
      assert.equal(existsSync(approvalLogPath), true, `expected approval log at ${approvalLogPath}\n${diag}`)
      const approvalLog = parseNdjson(await readFile(approvalLogPath, 'utf8'))
      assert.equal(approvalLog.length, 2, `expected 2 approval requests, got ${JSON.stringify(approvalLog)}`)
      assert.equal(approvalLog[0].toolName, 'bunny_mcp_approve_change')
      assert.equal(approvalLog[0].decision, 'rejected')
      assert.match(approvalLog[0].reason ?? '', /mcp__demo__ping/)
      assert.equal(approvalLog[1].toolName, 'bunny_mcp_approve_change')
      assert.equal(approvalLog[1].decision, 'allowed-once')
      assert.ok(approvalLog[1].displayReason?.en, `expected localized displayReason.en: ${JSON.stringify(approvalLog[1])}`)
    } finally {
      await dirs.cleanup()
    }
  })

  it('T5 (Steward): Always-On unfinished-plan nudge and unverified outbox present denial', async () => {
    const dirs = await createTempRunDirs('dsh-bunny-t5-')
    try {
      const requestLogPath = join(dirs.root, 'requests.jsonl')
      const deliverable = join(dirs.workspace, 'deliverable.md')

      const res = await runDshHeadless({
        patches: [BUNNY_FULL_PATCH],
        dirs,
        prompt: 'Create deliverable.md, attempt unverified present, test always-on nudge, then complete step.',
        requestLogPath,
        script: {
          routes: [
            {
              name: 'verifier',
              match: { userIncludes: 'independent, read-only Delivery Verifier' },
              steps: [
                { json: { passed: true, issues: [], requiredFixes: [] } },
              ],
            },
          ],
          steps: [
            // Step 1: record required unfinished step + create deliverable file (auto-captures evidencePaths)
            {
              toolCalls: [
                {
                  id: 'ledger-init',
                  name: 'bunny_ledger_update',
                  arguments: {
                    goal: 'Ship deliverable.md',
                    planSteps: [
                      { id: 'finish-doc', title: 'Finalize deliverable.md', status: 'in_progress', required: true },
                    ],
                  },
                },
                {
                  id: 'write-doc',
                  name: 'write',
                  arguments: { file_path: deliverable, content: '# Deliverable\nReady.\n' },
                },
              ],
            },
            // Step 2: attempt to present before verification passes -> MUST be denied with BUNNY_OUTBOX_UNVERIFIED
            {
              toolCalls: [
                {
                  id: 'present-unverified',
                  name: 'present',
                  arguments: { files: [{ path: deliverable, description: 'Premature delivery' }] },
                },
              ],
            },
            // Step 3: attempt to stop while required plan step is still in_progress -> Steward nudges!
            {
              text: 'Trying to stop before completing finish-doc.',
            },
            // Step 4 (after Steward nudge): mark required step done
            {
              toolCalls: [
                {
                  id: 'ledger-complete',
                  name: 'bunny_ledger_update',
                  arguments: {
                    planSteps: [
                      { id: 'finish-doc', title: 'Finalize deliverable.md', status: 'done', required: true },
                    ],
                    completed: ['Finalized deliverable.md'],
                  },
                },
              ],
            },
            // Step 5: finish cleanly -> verifier passes -> turn ends
            {
              text: 'All required steps completed.',
            },
          ],
        },
      })
      const diag = `exitCode=${res.exitCode}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`
      assert.equal(res.timedOut, false, diag)
      assert.equal(res.exitCode, 0, diag)

      const byCallId = new Map(res.events.filter((e) => e.type === 'tool_result').map((e) => [e.callId, e]))

      // Unverified present denied with BUNNY_OUTBOX_UNVERIFIED
      const presentRes = byCallId.get('present-unverified')
      assert.equal(presentRes?.status, 'error', `expected present to be denied\n${diag}`)
      assert.equal(presentRes?.error?.code, 'BUNNY_OUTBOX_UNVERIFIED', diag)

      // Steward nudged the agent in Step 4 after premature stop attempt in Step 3 (DSH appends <system-reminder> after it)
      const leadReqs = res.requestLog.filter((r) => r.purpose === null && r.route === 'default')
      assert.equal(leadReqs.length, 5, `expected 5 lead requests (including post-nudge steps), got ${leadReqs.length}\n${diag}`)
      assert.match(leadReqs[3].combinedMessagesText, /<bunny-steward-nudge/, diag)
      assert.match(leadReqs[3].combinedMessagesText, /finish-doc/, diag)

      const finalEvt = res.events.at(-1)
      assert.equal(finalEvt?.type, 'final', diag)
      assert.equal(finalEvt?.text, 'All required steps completed.', diag)
    } finally {
      await dirs.cleanup()
    }
  })

  it('T6 (Hive + 1-Level Delegation): hive_think_independently spawns 2 isolated read-only seats without write/subagent tools', async () => {
    const dirs = await createTempRunDirs('dsh-bunny-t6-')
    try {
      const requestLogPath = join(dirs.root, 'requests.jsonl')
      const res = await runDshHeadless({
        patches: [BUNNY_FULL_PATCH],
        dirs,
        prompt: 'Use hive_think_independently to analyze caching from performance and safety angles.',
        requestLogPath,
        script: {
          routes: [
            {
              name: 'hive-seat-perf',
              match: { userIncludes: 'latency and memory' },
              steps: [
                { text: 'PERF_CONCLUSION: Use bounded LRU with O(1) lookup.' },
              ],
            },
            {
              name: 'hive-seat-safety',
              match: { userIncludes: 'consistency and invalidation' },
              steps: [
                { text: 'SAFETY_CONCLUSION: Use versioned cache keys with strict TTL.' },
              ],
            },
          ],
          steps: [
            {
              toolCalls: [
                {
                  id: 'hive-think-1',
                  name: 'hive_think_independently',
                  arguments: {
                    room_name: 'cache-review',
                    topic: 'Evaluate caching architecture for read-heavy API',
                    perspectives: [
                      { seat_id: 'perf', angle: 'latency and memory' },
                      { seat_id: 'safety', angle: 'consistency and invalidation' },
                    ],
                    wait: true,
                  },
                },
              ],
            },
            {
              text: 'Synthesized hive perspectives: {{lastToolText}}',
            },
          ],
        },
      })
      const diag = `exitCode=${res.exitCode}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`
      assert.equal(res.timedOut, false, diag)
      assert.equal(res.exitCode, 0, diag)

      const hiveRes = res.events.find((e) => e.type === 'tool_result' && e.callId === 'hive-think-1')
      assert.equal(hiveRes?.status, 'completed', diag)
      assert.match(hiveRes?.result ?? '', /PERF_CONCLUSION/, diag)
      assert.match(hiveRes?.result ?? '', /SAFETY_CONCLUSION/, diag)

      // Both child seats ran independently and lacked write & delegation tools
      const perfReq = res.requestLog.find((r) => r.route === 'hive-seat-perf')
      const safetyReq = res.requestLog.find((r) => r.route === 'hive-seat-safety')
      assert.ok(perfReq, `missing perf seat request\n${diag}`)
      assert.ok(safetyReq, `missing safety seat request\n${diag}`)
      assert.notEqual(perfReq.sessionId, safetyReq.sessionId, 'seats must have distinct sessions')

      for (const [label, req] of [['perf', perfReq], ['safety', safetyReq]]) {
        for (const forbidden of ['write', 'edit', 'bash', 'subagent', 'subagent_fork', 'hive_split_work', 'hive_think_independently']) {
          assert.ok(
            !req.toolNames.includes(forbidden),
            `hive seat "${label}" must not expose forbidden tool "${forbidden}": ${JSON.stringify(req.toolNames)}`,
          )
        }
      }

      const finalEvt = res.events.at(-1)
      assert.equal(finalEvt?.type, 'final', diag)
      assert.deepEqual(finalEvt?.reason, { kind: 'completed' }, diag)
    } finally {
      await dirs.cleanup()
    }
  })

  it('T7 (dsh-smart-retry v0.5.0): retries transient RATE_LIMIT (429) and relay-masked AUTH (no_available_candidate) via agent/request-finish', async () => {
    const dirs = await createTempRunDirs('dsh-bunny-t7-')
    try {
      const requestLogPath = join(dirs.root, 'requests.jsonl')
      const res = await runDshHeadless({
        patches: [BUNNY_FULL_PATCH],
        dirs,
        prompt: 'Verify dsh-smart-retry recovers from transient failures.',
        requestLogPath,
        script: {
          steps: [
            // Attempt 1: transient 429 RATE_LIMIT
            {
              error: {
                code: 'RATE_LIMIT',
                status: 429,
                message: '{"error":{"code":"no_available_candidate","message":"no available channel"}}',
                providerRetryAfterMs: 15,
              },
            },
            // Attempt 2: relay-masked 401 AUTH carrying transient upstream code (only dsh-smart-retry retries this!)
            {
              error: {
                code: 'AUTH',
                status: 401,
                message: '{"error":{"code":"no_available_candidate","message":"no available channel"}}',
              },
            },
            // Attempt 3: succeeds
            {
              text: 'Recovered after smart-retry!',
            },
          ],
        },
      })
      const diag = `exitCode=${res.exitCode}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`
      assert.equal(res.timedOut, false, diag)
      assert.equal(res.exitCode, 0, diag)

      const mainReqs = res.requestLog.filter((r) => r.purpose === null)
      assert.equal(mainReqs.length, 3, `expected 3 attempts (2 retries + 1 success), got ${mainReqs.length}\n${diag}`)

      const finalEvt = res.events.at(-1)
      assert.equal(finalEvt?.type, 'final', diag)
      assert.equal(finalEvt?.text, 'Recovered after smart-retry!', diag)
      assert.deepEqual(finalEvt?.reason, { kind: 'completed' }, diag)
    } finally {
      await dirs.cleanup()
    }
  })
})
