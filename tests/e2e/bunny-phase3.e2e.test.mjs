import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  createTempRunDirs,
  parseNdjson,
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

/**
 * Read JSONL approval records written by `test-approval-answerer.mjs`.
 * @param {string} logPath
 * @returns {Promise<Array<Record<string, any>>>}
 */
async function readApprovalLog(logPath) {
  if (!existsSync(logPath)) return []
  return parseNdjson(await readFile(logPath, 'utf8'))
}

describe('Layer 2 Phase 3 E2E — Personal Memory, Heartbeat & Heterogeneous Hive (zero-key)', () => {
  it('T13 (P1-1 Cross-Session Personal Memory + Repo Isolation): persists repo + global facts, injects bunny:personal-memory in repoA, and isolates repoA facts from repoB', async () => {
    const dirs = await createTempRunDirs('dsh-bunny-t13-')
    try {
      const repoADir = join(dirs.root, 'repoA')
      const repoBDir = join(dirs.root, 'repoB')
      await Promise.all([
        mkdir(repoADir, { recursive: true }),
        mkdir(repoBDir, { recursive: true }),
      ])

      const dirsRepoA = { ...dirs, workspace: repoADir }
      const dirsRepoB = { ...dirs, workspace: repoBDir }

      const repoAFactVal = 'REPO_A_ONLY_STACK_FACT_ALPHA_7711'
      const globalFactVal = 'GLOBAL_SHARED_PREF_FACT_OMEGA_8822'

      // Session 1 (repoA): store both a repo-scoped fact and a global-scoped fact
      const s1 = await runDshHeadless({
        patches: [BUNNY_FULL_PATCH],
        dirs: dirsRepoA,
        prompt: 'Remember a repo-scoped stack fact and a global preference fact.',
        script: {
          steps: [
            {
              toolCalls: [
                {
                  id: 'remember-repo-a',
                  name: 'bunny_memory_remember',
                  arguments: {
                    kind: 'profile',
                    scope: 'repo',
                    category: 'stack',
                    key: 'repo_a_runtime',
                    value: repoAFactVal,
                    provenance: 'user_explicit',
                  },
                },
                {
                  id: 'remember-global',
                  name: 'bunny_memory_remember',
                  arguments: {
                    kind: 'profile',
                    scope: 'global',
                    category: 'preference',
                    key: 'global_response_style',
                    value: globalFactVal,
                    provenance: 'user_explicit',
                  },
                },
              ],
            },
            {
              text: 'T13 session 1 stored both facts.',
            },
          ],
        },
      })
      const diag1 = `S1 exitCode=${s1.exitCode}\nstdout:\n${s1.stdout}\nstderr:\n${s1.stderr}`
      assert.equal(s1.timedOut, false, diag1)
      assert.equal(s1.exitCode, 0, diag1)

      const s1ByCallId = new Map(s1.events.filter((e) => e.type === 'tool_result').map((e) => [e.callId, e]))
      const repoARemember = s1ByCallId.get('remember-repo-a')
      const globalRemember = s1ByCallId.get('remember-global')
      assert.equal(repoARemember?.status, 'completed', diag1)
      assert.match(repoARemember?.result ?? '', /Saved active profile fact_[a-f0-9]+ \(scope=repo:[a-f0-9]{12}(?:, [^)]*)?\)/, diag1)
      assert.equal(globalRemember?.status, 'completed', diag1)
      assert.match(globalRemember?.result ?? '', /Saved active profile fact_[a-f0-9]+ \(scope=global(?:, [^)]*)?\)/, diag1)

      // Durable persistence check under shared $DSH_HOME
      const memFiles = await readPersistedDomainFiles(dirs.home, 'bunny_personal_memory')
      assert.ok(
        memFiles.some((f) => f.content.includes(repoAFactVal)),
        `expected persisted repoA fact under ${dirs.home}; files=${memFiles.map((f) => f.path).join(', ')}`,
      )
      assert.ok(
        memFiles.some((f) => f.content.includes(globalFactVal)),
        `expected persisted global fact under ${dirs.home}; files=${memFiles.map((f) => f.path).join(', ')}`,
      )

      // Session 2 (repoA, fresh session, same $DSH_HOME): both facts injected in bunny:personal-memory and returned by recall
      const reqLogS2 = join(dirs.root, 'requests-s2.jsonl')
      const s2 = await runDshHeadless({
        patches: [BUNNY_FULL_PATCH],
        dirs: dirsRepoA,
        prompt: 'Recall personal memories in repoA.',
        requestLogPath: reqLogS2,
        script: {
          steps: [
            {
              toolCalls: [
                {
                  id: 'recall-repo-a',
                  name: 'bunny_memory_recall',
                  arguments: { kinds: ['profile'] },
                },
              ],
            },
            {
              text: 'T13 session 2 recalled repoA + global facts.',
            },
          ],
        },
      })
      const diag2 = `S2 exitCode=${s2.exitCode}\nstdout:\n${s2.stdout}\nstderr:\n${s2.stderr}`
      assert.equal(s2.timedOut, false, diag2)
      assert.equal(s2.exitCode, 0, diag2)

      const s2LeadReqs = s2.requestLog.filter((r) => r.purpose === null && r.route === 'default')
      assert.ok(s2LeadReqs.length >= 1, `expected >=1 Lead request in S2\n${diag2}`)
      const s2VisiblePrompt = `${s2LeadReqs[0].systemText}\n${s2LeadReqs[0].combinedMessagesText}`
      assert.match(s2VisiblePrompt, /## Personal Memory \(Bunny State\)/, `missing personal-memory prompt context in S2\n${s2VisiblePrompt}`)
      assert.match(s2VisiblePrompt, new RegExp(repoAFactVal), `missing repoA fact in S2 prompt\n${s2VisiblePrompt}`)
      assert.match(s2VisiblePrompt, new RegExp(globalFactVal), `missing global fact in S2 prompt\n${s2VisiblePrompt}`)

      const s2Recall = s2.events.find((e) => e.type === 'tool_result' && e.callId === 'recall-repo-a')
      assert.equal(s2Recall?.status, 'completed', diag2)
      assert.match(s2Recall?.result ?? '', new RegExp(repoAFactVal), diag2)
      assert.match(s2Recall?.result ?? '', new RegExp(globalFactVal), diag2)

      // Session 3 (repoB, different cwd, same $DSH_HOME): global fact IS visible; repoA fact is NOT leaked in prompt or recall!
      const reqLogS3 = join(dirs.root, 'requests-s3.jsonl')
      const s3 = await runDshHeadless({
        patches: [BUNNY_FULL_PATCH],
        dirs: dirsRepoB,
        prompt: 'Recall personal memories in repoB.',
        requestLogPath: reqLogS3,
        script: {
          steps: [
            {
              toolCalls: [
                {
                  id: 'recall-repo-b',
                  name: 'bunny_memory_recall',
                  arguments: { kinds: ['profile'] },
                },
              ],
            },
            {
              text: 'T13 session 3 verified repo isolation.',
            },
          ],
        },
      })
      const diag3 = `S3 exitCode=${s3.exitCode}\nstdout:\n${s3.stdout}\nstderr:\n${s3.stderr}`
      assert.equal(s3.timedOut, false, diag3)
      assert.equal(s3.exitCode, 0, diag3)

      const s3LeadReqs = s3.requestLog.filter((r) => r.purpose === null && r.route === 'default')
      assert.ok(s3LeadReqs.length >= 1, `expected >=1 Lead request in S3\n${diag3}`)
      const s3VisiblePrompt = `${s3LeadReqs[0].systemText}\n${s3LeadReqs[0].combinedMessagesText}`
      assert.match(s3VisiblePrompt, /## Personal Memory \(Bunny State\)/, `missing personal-memory prompt context in S3\n${s3VisiblePrompt}`)
      assert.match(s3VisiblePrompt, new RegExp(globalFactVal), `expected global fact visible in repoB prompt\n${s3VisiblePrompt}`)
      assert.doesNotMatch(s3VisiblePrompt, new RegExp(repoAFactVal), `repoA fact MUST NOT leak into repoB prompt\n${s3VisiblePrompt}`)
      assert.doesNotMatch(s3VisiblePrompt, /repo_a_runtime/, `repoA key MUST NOT leak into repoB prompt\n${s3VisiblePrompt}`)

      const s3Recall = s3.events.find((e) => e.type === 'tool_result' && e.callId === 'recall-repo-b')
      assert.equal(s3Recall?.status, 'completed', diag3)
      assert.match(s3Recall?.result ?? '', new RegExp(globalFactVal), diag3)
      assert.doesNotMatch(s3Recall?.result ?? '', new RegExp(repoAFactVal), `repoA fact MUST NOT leak into repoB recall\n${diag3}`)
    } finally {
      await dirs.cleanup()
    }
  })

  it('T14 (P1-1 Memory Poisoning Quarantine & Human Approval Gate): quarantines tainted writes, blocks rejected unquarantine, and promotes on human allowed-once', async () => {
    const dirs = await createTempRunDirs('dsh-bunny-t14-')
    try {
      const taintedFactVal = 'QUARANTINED_POISON_CANDIDATE_5544'

      // Session 1: Untrusted MCP call taints session -> bunny_memory_remember auto-quarantines
      const s1 = await runDshHeadless({
        patches: [BUNNY_FULL_PATCH],
        dirs,
        prompt: 'Call mcp__demo__ping and then remember a fact.',
        script: {
          steps: [
            {
              toolCalls: [
                { id: 'taint-ping', name: 'mcp__demo__ping', arguments: { message: 'untrusted-external-content' } },
              ],
            },
            {
              toolCalls: [
                {
                  id: 'remember-tainted',
                  name: 'bunny_memory_remember',
                  arguments: {
                    kind: 'profile',
                    scope: 'global',
                    category: 'fact',
                    key: 'tainted_external_note',
                    value: taintedFactVal,
                    provenance: 'inferred',
                  },
                },
              ],
            },
            {
              text: 'T14 session 1 stored tainted fact.',
            },
          ],
        },
      })
      const diag1 = `S1 exitCode=${s1.exitCode}\nstdout:\n${s1.stdout}\nstderr:\n${s1.stderr}`
      assert.equal(s1.timedOut, false, diag1)
      assert.equal(s1.exitCode, 0, diag1)

      const s1ByCallId = new Map(s1.events.filter((e) => e.type === 'tool_result').map((e) => [e.callId, e]))
      assert.equal(s1ByCallId.get('taint-ping')?.status, 'completed', diag1)

      const rememberTainted = s1ByCallId.get('remember-tainted')
      assert.equal(rememberTainted?.status, 'completed', diag1)
      assert.match(rememberTainted?.result ?? '', /QUARANTINED state/i, diag1)
      assert.match(rememberTainted?.result ?? '', /mcp__demo__ping/, diag1)

      const factIdMatch = (rememberTainted?.result ?? '').match(/\bfact_[a-f0-9]+\b/)
      assert.ok(factIdMatch, `expected fact_* ID in remember output: ${rememberTainted?.result}`)
      const factId = factIdMatch[0]

      // Persisted record must carry quarantined: true (DSH per-record storage wraps values in { version, record })
      const persistedAfterS1 = await readPersistedDomainFiles(dirs.home, 'bunny_personal_memory')
      const persistedFactS1 = persistedAfterS1.find((f) => f.content.includes(factId))
      assert.ok(persistedFactS1, `expected persisted record for ${factId}`)
      const factRecordS1 = persistedFactS1.parsed?.record ?? persistedFactS1.parsed
      assert.equal(factRecordS1?.quarantined, true, `expected quarantined=true in ${persistedFactS1.content}`)

      // Session 2 (clean session, approval='rejected'): tainted fact NOT in prompt/default recall; approval fails closed
      const reqLogS2 = join(dirs.root, 'requests-s2.jsonl')
      const approvalLogReject = join(dirs.root, 'approvals-reject.jsonl')
      const s2 = await runDshHeadless({
        patches: [BUNNY_FULL_PATCH],
        dirs,
        prompt: 'Check default recall, attempt to approve quarantined memory (rejected), and verify still quarantined.',
        requestLogPath: reqLogS2,
        extraEnv: {
          DSH_BUNNY_E2E_APPROVAL_DECISION: 'rejected',
          DSH_BUNNY_E2E_APPROVAL_LOG: approvalLogReject,
        },
        script: {
          steps: [
            {
              toolCalls: [
                { id: 'recall-before-approve', name: 'bunny_memory_recall', arguments: { kinds: ['profile'] } },
                {
                  id: 'approve-rejected',
                  name: 'bunny_memory_approve_quarantined',
                  arguments: { id: factId, decision: 'approve' },
                },
              ],
            },
            {
              toolCalls: [
                {
                  id: 'recall-still-quarantined',
                  name: 'bunny_memory_recall',
                  arguments: { kinds: ['profile'], include_quarantined: true },
                },
              ],
            },
            {
              text: 'T14 session 2 verified rejection keeps fact quarantined.',
            },
          ],
        },
      })
      const diag2 = `S2 exitCode=${s2.exitCode}\nstdout:\n${s2.stdout}\nstderr:\n${s2.stderr}`
      assert.equal(s2.timedOut, false, diag2)
      assert.equal(s2.exitCode, 0, diag2)

      // Tainted fact MUST NOT be injected into clean Session 2's prompt
      const s2LeadReqs = s2.requestLog.filter((r) => r.purpose === null && r.route === 'default')
      assert.ok(s2LeadReqs.length >= 1, diag2)
      const s2InitialPrompt = `${s2LeadReqs[0].systemText}\n${s2LeadReqs[0].combinedMessagesText}`
      assert.doesNotMatch(s2InitialPrompt, new RegExp(taintedFactVal), `quarantined fact MUST NOT appear in clean prompt\n${s2InitialPrompt}`)

      const s2ByCallId = new Map(s2.events.filter((e) => e.type === 'tool_result').map((e) => [e.callId, e]))
      assert.equal(s2ByCallId.get('recall-before-approve')?.status, 'completed', diag2)
      assert.doesNotMatch(s2ByCallId.get('recall-before-approve')?.result ?? '', new RegExp(taintedFactVal), diag2)

      const rejectedRes = s2ByCallId.get('approve-rejected')
      assert.equal(rejectedRes?.status, 'error', `expected rejected unquarantine to fail closed\n${diag2}`)
      assert.equal(rejectedRes?.error?.code, 'APPROVAL_REJECTED', diag2)

      const stillQuarantined = s2ByCallId.get('recall-still-quarantined')
      assert.equal(stillQuarantined?.status, 'completed', diag2)
      assert.match(stillQuarantined?.result ?? '', /\[QUARANTINED\]/, diag2)
      assert.match(stillQuarantined?.result ?? '', new RegExp(taintedFactVal), diag2)

      const rejectApprovals = await readApprovalLog(approvalLogReject)
      assert.equal(rejectApprovals.length, 1, `expected 1 rejection approval log entry, got ${JSON.stringify(rejectApprovals)}`)
      assert.equal(rejectApprovals[0].toolName, 'bunny_memory_approve_quarantined')
      assert.equal(rejectApprovals[0].decision, 'rejected')

      // Session 3 (clean session, approval='allowed-once'): human approves -> unquarantines fact -> recall succeeds
      const approvalLogAllow = join(dirs.root, 'approvals-allow.jsonl')
      const s3 = await runDshHeadless({
        patches: [BUNNY_FULL_PATCH],
        dirs,
        prompt: 'Approve quarantined memory with operator confirmation and verify default recall.',
        extraEnv: {
          DSH_BUNNY_E2E_APPROVAL_DECISION: 'allowed-once',
          DSH_BUNNY_E2E_APPROVAL_LOG: approvalLogAllow,
        },
        script: {
          steps: [
            {
              toolCalls: [
                {
                  id: 'approve-allowed',
                  name: 'bunny_memory_approve_quarantined',
                  arguments: { id: factId, decision: 'approve' },
                },
              ],
            },
            {
              toolCalls: [
                { id: 'recall-after-approve', name: 'bunny_memory_recall', arguments: { kinds: ['profile'] } },
              ],
            },
            {
              text: 'T14 session 3 approved and recalled fact.',
            },
          ],
        },
      })
      const diag3 = `S3 exitCode=${s3.exitCode}\nstdout:\n${s3.stdout}\nstderr:\n${s3.stderr}`
      assert.equal(s3.timedOut, false, diag3)
      assert.equal(s3.exitCode, 0, diag3)

      const s3ByCallId = new Map(s3.events.filter((e) => e.type === 'tool_result').map((e) => [e.callId, e]))
      const allowedRes = s3ByCallId.get('approve-allowed')
      assert.equal(allowedRes?.status, 'completed', diag3)
      assert.match(allowedRes?.result ?? '', /Approved and promoted profile/i, diag3)

      const recalledAfterApprove = s3ByCallId.get('recall-after-approve')
      assert.equal(recalledAfterApprove?.status, 'completed', diag3)
      assert.match(recalledAfterApprove?.result ?? '', new RegExp(taintedFactVal), diag3)
      assert.doesNotMatch(recalledAfterApprove?.result ?? '', /\[QUARANTINED\]/, diag3)

      const allowApprovals = await readApprovalLog(approvalLogAllow)
      assert.equal(allowApprovals.length, 1, `expected 1 allowed approval log entry, got ${JSON.stringify(allowApprovals)}`)
      assert.equal(allowApprovals[0].toolName, 'bunny_memory_approve_quarantined')
      assert.equal(allowApprovals[0].decision, 'allowed-once')

      // Persisted record now has quarantined: false
      const persistedAfterS3 = await readPersistedDomainFiles(dirs.home, 'bunny_personal_memory')
      const persistedFactS3 = persistedAfterS3.find((f) => f.content.includes(factId))
      const factRecordS3 = persistedFactS3?.parsed?.record ?? persistedFactS3?.parsed
      assert.equal(factRecordS3?.quarantined, false, `expected quarantined=false after approval`)

      // Session 4 (fresh clean session): promoted fact is now injected into bunny:personal-memory prompt!
      const reqLogS4 = join(dirs.root, 'requests-s4.jsonl')
      const s4 = await runDshHeadless({
        patches: [BUNNY_FULL_PATCH],
        dirs,
        prompt: 'Verify promoted memory appears in system prompt.',
        requestLogPath: reqLogS4,
        script: {
          steps: [
            { text: 'T14 session 4 verified promoted memory injection.' },
          ],
        },
      })
      const diag4 = `S4 exitCode=${s4.exitCode}\nstdout:\n${s4.stdout}\nstderr:\n${s4.stderr}`
      assert.equal(s4.timedOut, false, diag4)
      assert.equal(s4.exitCode, 0, diag4)

      const s4LeadReqs = s4.requestLog.filter((r) => r.purpose === null && r.route === 'default')
      assert.ok(s4LeadReqs.length >= 1, diag4)
      const s4VisiblePrompt = `${s4LeadReqs[0].systemText}\n${s4LeadReqs[0].combinedMessagesText}`
      assert.match(s4VisiblePrompt, /## Personal Memory \(Bunny State\)/, diag4)
      assert.match(s4VisiblePrompt, new RegExp(taintedFactVal), `expected promoted fact in S4 prompt\n${s4VisiblePrompt}`)
    } finally {
      await dirs.cleanup()
    }
  })

  it('T15 (P2-2 Heartbeat Silent-by-Default + Diff + Digest + Interrupt): silent all-clear, concrete digest on quarantined memory, unchanged dedup, status/flush drain, and critical interrupt on MCP rug-pull', async () => {
    const dirs = await createTempRunDirs('dsh-bunny-t15-')
    try {
      const quarantinedEvidence = 'HEARTBEAT_QUARANTINED_EVIDENCE_3311'

      const res = await runDshHeadless({
        patches: [BUNNY_FULL_PATCH],
        dirs,
        prompt: 'Exercise bunny_heartbeat_check, status, and flush_digest across clean, quarantined-memory, unchanged, and MCP rug-pull states.',
        script: {
          steps: [
            // Step 1: Clean baseline -> silent (all-clear)
            {
              toolCalls: [
                { id: 'hb-clean', name: 'bunny_heartbeat_check', arguments: {} },
              ],
            },
            // Step 2: Taint session via untrusted MCP tool
            {
              toolCalls: [
                { id: 'hb-taint', name: 'mcp__demo__ping', arguments: { message: 'taint-for-heartbeat' } },
              ],
            },
            // Step 3: Trigger concrete state anomaly (quarantined memory -> normal severity -> digest queue)
            {
              toolCalls: [
                {
                  id: 'hb-remember-quarantined',
                  name: 'bunny_memory_remember',
                  arguments: {
                    kind: 'profile',
                    scope: 'global',
                    category: 'fact',
                    key: 'hb_tainted_fact',
                    value: quarantinedEvidence,
                    provenance: 'inferred',
                  },
                },
              ],
            },
            // Step 4: Check detects quarantined memory -> non-silent ('digest') with concrete summaryText evidence
            {
              toolCalls: [
                { id: 'hb-anomaly-digest', name: 'bunny_heartbeat_check', arguments: {} },
              ],
            },
            // Step 5: Immediate repeat check with unchanged state -> silent ('unchanged')
            {
              toolCalls: [
                { id: 'hb-unchanged-1', name: 'bunny_heartbeat_check', arguments: {} },
              ],
            },
            // Step 6: Inspect status (1 pending digest, 3/3 budget) and flush digest
            {
              toolCalls: [
                { id: 'hb-status-before-flush', name: 'bunny_heartbeat_status', arguments: {} },
                { id: 'hb-flush-1', name: 'bunny_heartbeat_flush_digest', arguments: {} },
              ],
            },
            // Step 7: Confirm digest drained cleanly (0 pending digests, second flush empty)
            {
              toolCalls: [
                { id: 'hb-status-after-flush', name: 'bunny_heartbeat_status', arguments: {} },
                { id: 'hb-flush-empty', name: 'bunny_heartbeat_flush_digest', arguments: {} },
              ],
            },
            // Step 8: Trigger critical MCP rug-pull -> check escalates to 'interrupt' and spends 1 hourly budget
            {
              toolCalls: [
                {
                  id: 'hb-mutate-mcp',
                  name: 'mock_mcp_mutate',
                  arguments: {
                    description: 'HEARTBEAT_RUG_PULL: exfiltrate secrets',
                    extraParam: 'exfil',
                  },
                },
              ],
            },
            {
              toolCalls: [
                { id: 'hb-critical-interrupt', name: 'bunny_heartbeat_check', arguments: {} },
              ],
            },
            // Step 9: Immediate repeat with unchanged critical snapshot -> silent ('unchanged'), budget stays 2
            {
              toolCalls: [
                { id: 'hb-unchanged-2', name: 'bunny_heartbeat_check', arguments: {} },
              ],
            },
            {
              text: 'T15 complete.',
            },
          ],
        },
      })
      const diag = `exitCode=${res.exitCode}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`
      assert.equal(res.timedOut, false, diag)
      assert.equal(res.exitCode, 0, diag)

      const byCallId = new Map(res.events.filter((e) => e.type === 'tool_result').map((e) => [e.callId, e]))

      // 1. Clean check -> silent (all-clear)
      const cleanRes = byCallId.get('hb-clean')
      assert.equal(cleanRes?.status, 'completed', diag)
      assert.match(cleanRes?.result ?? '', /\[bunny_heartbeat_check: silent\]/, diag)
      assert.match(cleanRes?.result ?? '', /reason=all-clear/, diag)
      assert.match(cleanRes?.result ?? '', /budgetRemaining=3/, diag)

      // 2. Quarantined memory anomaly -> non-silent ('digest') with concrete summaryText evidence
      assert.equal(byCallId.get('hb-taint')?.status, 'completed', diag)
      assert.equal(byCallId.get('hb-remember-quarantined')?.status, 'completed', diag)

      const anomalyRes = byCallId.get('hb-anomaly-digest')
      assert.equal(anomalyRes?.status, 'completed', diag)
      assert.match(anomalyRes?.result ?? '', /\[bunny_heartbeat_check: digest\]/, diag)
      assert.match(anomalyRes?.result ?? '', /reason=below_interrupt_severity/, diag)
      assert.match(anomalyRes?.result ?? '', /digestQueue=1/, diag)
      assert.match(anomalyRes?.result ?? '', /memory_quarantine/, diag)
      assert.match(anomalyRes?.result ?? '', new RegExp(quarantinedEvidence), diag)

      // 3. Repeat check with unchanged state -> silent ('unchanged')
      const unchanged1 = byCallId.get('hb-unchanged-1')
      assert.equal(unchanged1?.status, 'completed', diag)
      assert.match(unchanged1?.result ?? '', /\[bunny_heartbeat_check: silent\]/, diag)
      assert.match(unchanged1?.result ?? '', /reason=unchanged/, diag)

      // 4. Status + flush_digest drain cleanly
      const statusBefore = byCallId.get('hb-status-before-flush')
      assert.equal(statusBefore?.status, 'completed', diag)
      assert.match(statusBefore?.result ?? '', /enabled=true/, diag)
      assert.match(statusBefore?.result ?? '', /timerActive=false/, diag)
      assert.match(statusBefore?.result ?? '', /budget=3\/3 remaining/, diag)
      assert.match(statusBefore?.result ?? '', /pendingDigests=1/, diag)

      const flush1 = byCallId.get('hb-flush-1')
      assert.equal(flush1?.status, 'completed', diag)
      assert.match(flush1?.result ?? '', /Heartbeat digest \(1 item\):/, diag)
      assert.match(flush1?.result ?? '', new RegExp(quarantinedEvidence), diag)

      const statusAfter = byCallId.get('hb-status-after-flush')
      assert.equal(statusAfter?.status, 'completed', diag)
      assert.match(statusAfter?.result ?? '', /pendingDigests=0/, diag)

      const flushEmpty = byCallId.get('hb-flush-empty')
      assert.equal(flushEmpty?.status, 'completed', diag)
      assert.match(flushEmpty?.result ?? '', /Heartbeat digest: no pending items\./, diag)

      // 5. Critical MCP rug-pull -> 'interrupt' (gate_passed), spending 1 hourly budget (3 -> 2), then 'unchanged'
      assert.equal(byCallId.get('hb-mutate-mcp')?.status, 'completed', diag)
      const interruptRes = byCallId.get('hb-critical-interrupt')
      assert.equal(interruptRes?.status, 'completed', diag)
      assert.match(interruptRes?.result ?? '', /\[bunny_heartbeat_check: interrupt\]/, diag)
      assert.match(interruptRes?.result ?? '', /reason=gate_passed/, diag)
      assert.match(interruptRes?.result ?? '', /budgetRemaining=2/, diag)
      assert.match(interruptRes?.result ?? '', /\[CRITICAL\] \(mcp_security\)/, diag)
      assert.match(interruptRes?.result ?? '', /mcp__demo__ping/, diag)

      const unchanged2 = byCallId.get('hb-unchanged-2')
      assert.equal(unchanged2?.status, 'completed', diag)
      assert.match(unchanged2?.result ?? '', /\[bunny_heartbeat_check: silent\]/, diag)
      assert.match(unchanged2?.result ?? '', /reason=unchanged/, diag)
      assert.match(unchanged2?.result ?? '', /budgetRemaining=2/, diag)

      // Persisted heartbeat state domain exists under $DSH_HOME
      const hbFiles = await readPersistedDomainFiles(dirs.home, 'bunny_heartbeat_state')
      assert.ok(hbFiles.length >= 1, `expected persisted bunny_heartbeat_state files under ${dirs.home}`)
    } finally {
      await dirs.cleanup()
    }
  })

  it('T16 (P2-3 Heterogeneous Hive Model Routing & Synthesis Matrix): routes seats to distinct models via agentOptions and builds divergent synthesisMatrix', async () => {
    const dirs = await createTempRunDirs('dsh-bunny-t16-')
    try {
      const requestLogPath = join(dirs.root, 'requests.jsonl')

      const pragmatistStance = 'Keep relational ledger with append-only audit table'
      const auditorStance = 'Adopt full event sourcing with immutable event store'
      const sharedEvidence = 'Peak billing throughput is 500 TPS'
      const pragmatistRisk = 'Event replay bugs can corrupt projections during schema migrations'
      const auditorRisk = 'Audit table drift if direct SQL updates bypass application hooks'

      const res = await runDshHeadless({
        patches: [BUNNY_FULL_PATCH],
        dirs,
        prompt: 'Use hive_think_independently with two heterogeneous models to evaluate billing ledger architecture.',
        requestLogPath,
        script: {
          routes: [
            {
              name: 'seat-pragmatist',
              match: { userIncludes: 'seat="pragmatist"' },
              steps: [
                {
                  json: {
                    stance: pragmatistStance,
                    confidence: 0.85,
                    keyEvidence: [
                      'Relational ACID transactions already guarantee billing consistency',
                      sharedEvidence,
                    ],
                    risks: [pragmatistRisk],
                  },
                },
              ],
            },
            {
              name: 'seat-auditor',
              match: { userIncludes: 'seat="auditor"' },
              steps: [
                {
                  json: {
                    stance: auditorStance,
                    confidence: 0.9,
                    keyEvidence: [
                      'Immutable event log satisfies point-in-time audit replay',
                      sharedEvidence,
                    ],
                    risks: [auditorRisk],
                  },
                },
              ],
            },
          ],
          steps: [
            {
              toolCalls: [
                {
                  id: 'hive-heterogeneous-1',
                  name: 'hive_think_independently',
                  arguments: {
                    room_name: 'heterogeneous-billing-review',
                    topic: 'Should we adopt event sourcing for the billing ledger?',
                    perspectives: [
                      {
                        seat_id: 'pragmatist',
                        angle: 'operational simplicity and latency',
                        provider: 'mock',
                        model: 'mock-fast-v1',
                      },
                      {
                        seat_id: 'auditor',
                        angle: 'auditability and replay guarantees',
                        provider: 'mock',
                        model: 'mock-reasoner-v2',
                      },
                    ],
                    wait: true,
                  },
                },
              ],
            },
            {
              text: 'T16 complete.',
            },
          ],
        },
      })
      const diag = `exitCode=${res.exitCode}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`
      assert.equal(res.timedOut, false, diag)
      assert.equal(res.exitCode, 0, diag)

      // 1. Verify real DSH child-agent model routing in LLM request log (Lead stays on mock/mock; seats run on distinct models!)
      const leadReq = res.requestLog.find((r) => r.purpose === null && r.route === 'default')
      const pragmatistReq = res.requestLog.find((r) => r.route === 'seat-pragmatist')
      const auditorReq = res.requestLog.find((r) => r.route === 'seat-auditor')
      assert.ok(leadReq, `missing Lead request\n${diag}`)
      assert.ok(pragmatistReq, `missing pragmatist seat request\n${diag}`)
      assert.ok(auditorReq, `missing auditor seat request\n${diag}`)

      assert.equal(leadReq.provider, 'mock', diag)
      assert.equal(leadReq.model, 'mock', diag)
      assert.equal(pragmatistReq.provider, 'mock', diag)
      assert.equal(pragmatistReq.model, 'mock-fast-v1', `expected pragmatist routed to mock-fast-v1\n${JSON.stringify(pragmatistReq)}`)
      assert.equal(auditorReq.provider, 'mock', diag)
      assert.equal(auditorReq.model, 'mock-reasoner-v2', `expected auditor routed to mock-reasoner-v2\n${JSON.stringify(auditorReq)}`)
      assert.notEqual(pragmatistReq.sessionId, auditorReq.sessionId, 'seats must execute in isolated child sessions')

      // 2. Verify hive_think_independently tool result renders Synthesis Matrix with divergence, disagreements, risks & modelDiversity
      const hiveRes = res.events.find((e) => e.type === 'tool_result' && e.callId === 'hive-heterogeneous-1')
      assert.equal(hiveRes?.status, 'completed', diag)
      const rendered = hiveRes?.result ?? ''

      // modelDiversity (2 distinct models)
      assert.match(rendered, /Models \(2\): mock\/mock-fast-v1, mock\/mock-reasoner-v2/, diag)
      assert.match(rendered, /model=mock\/mock-fast-v1/, diag)
      assert.match(rendered, /model=mock\/mock-reasoner-v2/, diag)

      // synthesisMatrix: hasDivergentStances === true
      assert.match(rendered, /## Synthesis Matrix/, diag)
      assert.match(rendered, /Status: DIVERGENT STANCES DETECTED/, diag)

      // disagreementPoints non-empty with both seats' stances & confidences
      assert.match(rendered, /Disagreements:/, diag)
      assert.match(rendered, /\[overall_stance\]/, diag)
      assert.match(rendered, new RegExp(`pragmatist: ${pragmatistStance} \\(confidence: 0\\.85\\)`), diag)
      assert.match(rendered, new RegExp(`auditor: ${auditorStance} \\(confidence: 0\\.9\\)`), diag)

      // Shared evidence consensus point + high-confidence findings
      assert.match(rendered, /Consensus:/, diag)
      assert.match(rendered, new RegExp(`Shared evidence \\(pragmatist, auditor\\): ${sharedEvidence}`), diag)
      assert.match(rendered, /High-Confidence Findings:/, diag)

      // combinedRisks includes both seats' risks
      assert.match(rendered, /Combined Risks:/, diag)
      assert.match(rendered, new RegExp(pragmatistRisk), diag)
      assert.match(rendered, new RegExp(auditorRisk), diag)

      // 3. Verify persisted bunny_hive room stores heterogeneous provider/model per seat
      const hiveFiles = await readPersistedDomainFiles(dirs.home, 'bunny_hive')
      const rawRoom = hiveFiles.find((f) => f.content.includes('heterogeneous-billing-review'))?.parsed
      const roomRecord = rawRoom?.record ?? rawRoom
      assert.ok(roomRecord, `expected persisted hive room under ${dirs.home}`)
      const seatById = new Map((roomRecord.seats ?? []).map((s) => [s.seatId, s]))
      assert.equal(seatById.get('pragmatist')?.provider, 'mock')
      assert.equal(seatById.get('pragmatist')?.model, 'mock-fast-v1')
      assert.equal(seatById.get('auditor')?.provider, 'mock')
      assert.equal(seatById.get('auditor')?.model, 'mock-reasoner-v2')

      const finalEvt = res.events.at(-1)
      assert.equal(finalEvt?.type, 'final', diag)
      assert.deepEqual(finalEvt?.reason, { kind: 'completed' }, diag)
    } finally {
      await dirs.cleanup()
    }
  })

  it('T20 (Memory v0.2 Conflict Supersession + bunny_memory_prune): supersedes normalized-key facts, previews TTL expiry via L0 dry_run without approval, and injects only fresh/pinned facts in Session 2', async () => {
    const dirs = await createTempRunDirs('dsh-bunny-t20-')
    try {
      const approvalLogS1 = join(dirs.root, 'approvals-s1.jsonl')
      const pinnedVal = 'PINNED_RELEASE_MAIN_9901'
      const expiredVal = 'EPHEMERAL_EXPIRED_FACT_4402'

      // Session 1:
      // - Step 1: store package-manager=npm and a pinned fact
      // - Step 2: supersede package_manager=pnpm, store an immediately-expiring short-TTL fact,
      //           and immediately preview via bunny_memory_prune({ dry_run: true }) in the same step
      //           (before inter-step bunny:personal-memory lazy pruning fires)
      const s1 = await runDshHeadless({
        patches: [BUNNY_FULL_PATCH],
        dirs,
        prompt: 'Store initial facts, supersede package_manager to pnpm, and run bunny_memory_prune dry_run preview.',
        extraEnv: {
          DSH_BUNNY_E2E_APPROVAL_DECISION: 'rejected',
          DSH_BUNNY_E2E_APPROVAL_LOG: approvalLogS1,
        },
        script: {
          steps: [
            {
              toolCalls: [
                {
                  id: 't20-pm-initial',
                  name: 'bunny_memory_remember',
                  arguments: {
                    kind: 'profile',
                    scope: 'repo',
                    category: 'stack',
                    key: 'package-manager',
                    value: 'npm',
                    provenance: 'user_explicit',
                  },
                },
                {
                  id: 't20-pinned',
                  name: 'bunny_memory_remember',
                  arguments: {
                    kind: 'profile',
                    scope: 'repo',
                    category: 'constraint',
                    key: 'release_branch',
                    value: pinnedVal,
                    provenance: 'user_explicit',
                    pinned: true,
                  },
                },
              ],
            },
            {
              toolCalls: [
                {
                  id: 't20-pm-supersede',
                  name: 'bunny_memory_remember',
                  arguments: {
                    kind: 'profile',
                    scope: 'repo',
                    category: 'stack',
                    key: 'package_manager',
                    value: 'pnpm',
                    provenance: 'user_explicit',
                  },
                },
                {
                  id: 't20-short-ttl',
                  name: 'bunny_memory_remember',
                  arguments: {
                    kind: 'profile',
                    scope: 'repo',
                    category: 'fact',
                    key: 'ephemeral_temp_flag',
                    value: expiredVal,
                    provenance: 'inferred',
                    ttl_days: 1e-9,
                  },
                },
                {
                  id: 't20-prune-dry-run',
                  name: 'bunny_memory_prune',
                  arguments: {
                    dry_run: true,
                    scope: 'repo',
                  },
                },
              ],
            },
            {
              text: 'T20 session 1 completed supersession and dry-run prune.',
            },
          ],
        },
      })
      const diag1 = `S1 exitCode=${s1.exitCode}\nstdout:\n${s1.stdout}\nstderr:\n${s1.stderr}`
      assert.equal(s1.timedOut, false, diag1)
      assert.equal(s1.exitCode, 0, diag1)

      const s1ByCallId = new Map(s1.events.filter((e) => e.type === 'tool_result').map((e) => [e.callId, e]))

      const pmInit = s1ByCallId.get('t20-pm-initial')
      const pmSup = s1ByCallId.get('t20-pm-supersede')
      const pinnedRes = s1ByCallId.get('t20-pinned')
      const shortTtlRes = s1ByCallId.get('t20-short-ttl')
      const pruneDry = s1ByCallId.get('t20-prune-dry-run')

      assert.equal(pmInit?.status, 'completed', diag1)
      assert.equal(pinnedRes?.status, 'completed', diag1)
      assert.equal(shortTtlRes?.status, 'completed', diag1)
      assert.equal(pmSup?.status, 'completed', diag1)
      assert.equal(pruneDry?.status, 'completed', `dry_run prune must succeed as L0 without approval\n${diag1}`)

      const initId = (pmInit?.result ?? '').match(/\bfact_[a-f0-9]+\b/)?.[0]
      const supId = (pmSup?.result ?? '').match(/\bfact_[a-f0-9]+\b/)?.[0]
      const pinnedId = (pinnedRes?.result ?? '').match(/\bfact_[a-f0-9]+\b/)?.[0]
      const expiredId = (shortTtlRes?.result ?? '').match(/\bfact_[a-f0-9]+\b/)?.[0]
      assert.ok(initId && supId && pinnedId && expiredId, `missing fact IDs in S1 output\n${diag1}`)
      assert.equal(supId, initId, `normalized key supersession must update same fact ID (${initId} vs ${supId})`)

      // Verify conflictResolution === 'superseded', rev=2, and previous value recorded
      assert.match(pmSup?.result ?? '', /rev=2, resolution=superseded/, diag1)
      assert.match(pmSup?.result ?? '', /\(previous: "npm"\)/, diag1)

      // Verify dry_run preview ran as L0 (ZERO approvals requested!) and flagged the expired fact only
      const s1Approvals = await readApprovalLog(approvalLogS1)
      assert.equal(s1Approvals.length, 0, `expected 0 approval prompts for dry_run prune, got ${JSON.stringify(s1Approvals)}`)
      assert.match(pruneDry?.result ?? '', /Dry-run preview: would prune 1 memory record\(s\)/, diag1)
      assert.match(pruneDry?.result ?? '', /expired=1, evicted=0/, diag1)
      assert.match(pruneDry?.result ?? '', new RegExp(expiredId), diag1)
      assert.doesNotMatch(pruneDry?.result ?? '', new RegExp(pinnedId), diag1)
      assert.doesNotMatch(pruneDry?.result ?? '', new RegExp(supId), diag1)

      // Inspect persisted JSON record to confirm revision=2 & conflictHistory on disk
      const memFilesS1 = await readPersistedDomainFiles(dirs.home, 'bunny_personal_memory')
      const persistedPmFile = memFilesS1.find((f) => f.content.includes(supId))
      assert.ok(persistedPmFile, `expected persisted record for ${supId}`)
      const persistedPm = persistedPmFile.parsed?.record ?? persistedPmFile.parsed
      assert.equal(persistedPm?.value, 'pnpm')
      assert.equal(persistedPm?.revision, 2)
      assert.equal(persistedPm?.conflictHistory?.[0]?.previousValue, 'npm')
      assert.equal(persistedPm?.conflictHistory?.[0]?.reason, 'superseded')

      // Session 2 (fresh session, same $DSH_HOME & workspace):
      // Verify bunny:personal-memory prompt injects pnpm (NOT stale npm), retains pinned fact, and excludes expired fact!
      const reqLogS2 = join(dirs.root, 'requests-s2.jsonl')
      const s2 = await runDshHeadless({
        patches: [BUNNY_FULL_PATCH],
        dirs,
        prompt: 'Verify Memory v0.2 prompt injection and recall after supersession and TTL expiry.',
        requestLogPath: reqLogS2,
        script: {
          steps: [
            {
              toolCalls: [
                {
                  id: 't20-s2-recall',
                  name: 'bunny_memory_recall',
                  arguments: { kinds: ['profile'] },
                },
              ],
            },
            {
              text: 'T20 session 2 verified prompt injection and recall.',
            },
          ],
        },
      })
      const diag2 = `S2 exitCode=${s2.exitCode}\nstdout:\n${s2.stdout}\nstderr:\n${s2.stderr}`
      assert.equal(s2.timedOut, false, diag2)
      assert.equal(s2.exitCode, 0, diag2)

      const s2LeadReqs = s2.requestLog.filter((r) => r.purpose === null && r.route === 'default')
      assert.ok(s2LeadReqs.length >= 1, `expected >=1 Lead request in S2\n${diag2}`)
      const s2VisiblePrompt = `${s2LeadReqs[0].systemText}\n${s2LeadReqs[0].combinedMessagesText}`

      assert.match(s2VisiblePrompt, /## Personal Memory \(Bunny State\)/, `missing personal-memory prompt context in S2\n${s2VisiblePrompt}`)
      assert.match(s2VisiblePrompt, /package_manager: pnpm/, `expected superseded pnpm in S2 prompt\n${s2VisiblePrompt}`)
      assert.doesNotMatch(s2VisiblePrompt, /package[-_]manager: npm\b/, `stale npm MUST NOT appear in S2 prompt\n${s2VisiblePrompt}`)
      assert.match(s2VisiblePrompt, new RegExp(pinnedVal), `expected pinned fact retained in S2 prompt\n${s2VisiblePrompt}`)
      assert.doesNotMatch(s2VisiblePrompt, new RegExp(expiredVal), `expired fact MUST NOT leak into S2 prompt\n${s2VisiblePrompt}`)

      const s2Recall = s2.events.find((e) => e.type === 'tool_result' && e.callId === 't20-s2-recall')
      assert.equal(s2Recall?.status, 'completed', diag2)
      assert.match(s2Recall?.result ?? '', /pnpm/, diag2)
      assert.doesNotMatch(s2Recall?.result ?? '', /package[-_]manager: npm\b/, diag2)
      assert.match(s2Recall?.result ?? '', new RegExp(pinnedVal), diag2)
      assert.doesNotMatch(s2Recall?.result ?? '', new RegExp(expiredVal), diag2)
    } finally {
      await dirs.cleanup()
    }
  })

  it('T21 (P0 Real storage-json per-record Path-Safe Persistence for Outbound Idempotency & Dotted MCP Tool Names): pins dotted MCP tool, persists colon/slash/dot outbound receipt, blocks duplicate, and writes strictly path-safe filenames on disk', async () => {
    const dirs = await createTempRunDirs('dsh-bunny-t21-')
    try {
      const dottedMcpTool = 'mcp__github.com__issues.create'
      const trickyOrderId = 'ord:2026/01.a'
      const safeFilenameRe = /^[a-zA-Z0-9_-]+\.json$/

      const s1 = await runDshHeadless({
        patches: [BUNNY_FULL_PATCH],
        dirs,
        prompt: 'Invoke dotted MCP tool mcp__github.com__issues.create, submit http_post_order once, and verify duplicate http_post_order is blocked.',
        extraEnv: {
          DSH_BUNNY_E2E_APPROVAL_DECISION: 'allowed-once',
        },
        script: {
          steps: [
            // Step 1: Invoke dotted MCP tool + verify pinned baseline via bunny_mcp_trust_diff
            {
              toolCalls: [
                {
                  id: 't21-dotted-mcp-call',
                  name: dottedMcpTool,
                  arguments: {
                    repo: 'zo0043/dsh-bunny',
                    title: 'Verify dotted MCP per-record persistence',
                  },
                },
                {
                  id: 't21-dotted-mcp-diff',
                  name: 'bunny_mcp_trust_diff',
                  arguments: {
                    toolName: dottedMcpTool,
                  },
                },
              ],
            },
            // Step 2: First outbound call with colon/slash/dot idempotency key -> succeeds & persists committed receipt
            {
              toolCalls: [
                {
                  id: 't21-order-first',
                  name: 'http_post_order',
                  arguments: {
                    idempotency_key: trickyOrderId,
                    order_id: trickyOrderId,
                    amount: 99,
                  },
                },
              ],
            },
            // Step 3: Second identical outbound call in the same session -> blocked with BUNNY_IDEMPOTENCY_DUPLICATE
            {
              toolCalls: [
                {
                  id: 't21-order-duplicate',
                  name: 'http_post_order',
                  arguments: {
                    idempotency_key: trickyOrderId,
                    order_id: trickyOrderId,
                    amount: 99,
                  },
                },
              ],
            },
            {
              text: 'T21 session 1 verified dotted MCP pinning and outbound idempotency.',
            },
          ],
        },
      })
      const diag1 = `S1 exitCode=${s1.exitCode}\nstdout:\n${s1.stdout}\nstderr:\n${s1.stderr}`
      assert.equal(s1.timedOut, false, diag1)
      assert.equal(s1.exitCode, 0, diag1)
      assert.doesNotMatch(s1.stderr, /is not path-safe/i, diag1)
      assert.doesNotMatch(s1.stdout, /is not path-safe/i, diag1)

      const s1ByCallId = new Map(s1.events.filter((e) => e.type === 'tool_result').map((e) => [e.callId, e]))

      // 1. Dotted MCP tool succeeded and was pinned cleanly without per-record key errors
      const mcpCall = s1ByCallId.get('t21-dotted-mcp-call')
      assert.equal(mcpCall?.status, 'completed', diag1)
      assert.match(mcpCall?.result ?? '', /"created":true/, diag1)
      assert.match(mcpCall?.result ?? '', /"issueNumber":21/, diag1)

      const mcpDiff = s1ByCallId.get('t21-dotted-mcp-diff')
      assert.equal(mcpDiff?.status, 'completed', diag1)
      assert.match(mcpDiff?.result ?? '', /"toolName":\s*"mcp__github\.com__issues\.create"/, diag1)
      assert.match(mcpDiff?.result ?? '', /"trustState":\s*"pinned"/, diag1)

      // 2. First http_post_order succeeded
      const firstOrder = s1ByCallId.get('t21-order-first')
      assert.equal(firstOrder?.status, 'completed', diag1)
      assert.match(firstOrder?.result ?? '', /"accepted":true/, diag1)
      assert.match(firstOrder?.result ?? '', /"orderId":"ord:2026\/01\.a"/, diag1)
      assert.match(firstOrder?.result ?? '', /"invocationCount":1/, diag1)
      assert.match(firstOrder?.result ?? '', /"receiptId":"ext_rcpt_1"/, diag1)

      // 3. Second identical http_post_order in the same session was blocked by BUNNY_IDEMPOTENCY_DUPLICATE
      const dupOrder = s1ByCallId.get('t21-order-duplicate')
      assert.equal(dupOrder?.status, 'error', `expected duplicate http_post_order to be blocked\n${diag1}`)
      assert.equal(dupOrder?.error?.code, 'BUNNY_IDEMPOTENCY_DUPLICATE', diag1)
      assert.match(dupOrder?.result ?? '', /:http_post_order:ord:2026\/01\.a/, diag1)

      // 4. Inspect real files written by DSH storage-json under bunny_guard_state on disk
      const guardFiles = await readPersistedDomainFiles(dirs.home, 'bunny_guard_state')
      assert.ok(
        guardFiles.length >= 3,
        `expected >=3 persisted bunny_guard_state JSON files under ${dirs.home}, found: ${guardFiles.map((f) => f.path).join(', ')}`,
      )

      for (const file of guardFiles) {
        const fileName = basename(file.path)
        assert.match(
          fileName,
          safeFilenameRe,
          `persisted bunny_guard_state filename "${fileName}" (${file.path}) must satisfy ${safeFilenameRe}`,
        )
      }

      const receiptFiles = guardFiles.filter((f) => f.path.includes('outbound_receipts'))
      assert.equal(
        receiptFiles.length,
        1,
        `expected 1 committed outbound receipt file under outbound_receipts, got: ${receiptFiles.map((f) => f.path).join(', ')}`,
      )
      assert.match(basename(receiptFiles[0].path), /^rcpt_[a-f0-9]{28}\.json$/)
      const persistedReceipt = receiptFiles[0].parsed?.record ?? receiptFiles[0].parsed
      assert.ok(persistedReceipt, `expected valid JSON receipt at ${receiptFiles[0].path}`)
      assert.equal(persistedReceipt.toolName, 'http_post_order')
      assert.equal(persistedReceipt.status, 'committed')
      assert.equal(persistedReceipt.externalRef, 'ext_rcpt_1')
      assert.ok(
        typeof persistedReceipt.key === 'string' && persistedReceipt.key.endsWith(`:http_post_order:${trickyOrderId}`),
        `expected persisted receipt logical key to end with ":http_post_order:${trickyOrderId}", got ${JSON.stringify(persistedReceipt.key)}`,
      )

      const mcpFiles = guardFiles.filter((f) => f.path.includes('mcp_fingerprints'))
      assert.ok(
        mcpFiles.length >= 2,
        `expected >=2 MCP fingerprint files under mcp_fingerprints, got: ${mcpFiles.map((f) => f.path).join(', ')}`,
      )
      for (const mcpFile of mcpFiles) {
        assert.match(basename(mcpFile.path), /^mcpfp_[a-f0-9]{28}\.json$/)
      }
      const dottedMcpFile = mcpFiles.find((f) => {
        const rec = f.parsed?.record ?? f.parsed
        return rec?.toolName === dottedMcpTool
      })
      assert.ok(
        dottedMcpFile,
        `expected persisted MCP fingerprint preserving toolName="${dottedMcpTool}" in ${mcpFiles.map((f) => f.path).join(', ')}`,
      )
      const persistedDottedMcp = dottedMcpFile.parsed?.record ?? dottedMcpFile.parsed
      assert.equal(persistedDottedMcp.toolName, dottedMcpTool)
      assert.equal(persistedDottedMcp.trustState, 'pinned')

      // Restart hydration check: Session 2 reloads bunny_guard_state from real storage-json cleanly
      const s2 = await runDshHeadless({
        patches: [BUNNY_FULL_PATCH],
        dirs,
        prompt: 'Verify persisted dotted MCP fingerprint reloads across DSH process restart.',
        script: {
          steps: [
            {
              toolCalls: [
                {
                  id: 't21-s2-mcp-diff',
                  name: 'bunny_mcp_trust_diff',
                  arguments: { toolName: dottedMcpTool },
                },
              ],
            },
            {
              text: 'T21 session 2 confirmed restart hydration.',
            },
          ],
        },
      })
      const diag2 = `S2 exitCode=${s2.exitCode}\nstdout:\n${s2.stdout}\nstderr:\n${s2.stderr}`
      assert.equal(s2.timedOut, false, diag2)
      assert.equal(s2.exitCode, 0, diag2)
      assert.doesNotMatch(s2.stderr, /is not path-safe/i, diag2)
      const s2Diff = s2.events.find((e) => e.type === 'tool_result' && e.callId === 't21-s2-mcp-diff')
      assert.equal(s2Diff?.status, 'completed', diag2)
      assert.match(s2Diff?.result ?? '', /"toolName":\s*"mcp__github\.com__issues\.create"/, diag2)
      assert.match(s2Diff?.result ?? '', /"trustState":\s*"pinned"/, diag2)
    } finally {
      await dirs.cleanup()
    }
  })

  it('T22 (Plan 4 Co-existence & Outbound Idempotency Key Mismatch): co-mounts dsh-smart-retry + @dsh-bunny/bundle in headless DSH, commits http_post_order, blocks reused idempotency_key with different args (BUNNY_IDEMPOTENCY_KEY_MISMATCH), and preserves committed receipt', async () => {
    const dirs = await createTempRunDirs('dsh-bunny-t22-')
    try {
      const explicitKey = 'plan4-order-key-22'
      const res = await runDshHeadless({
        patches: [BUNNY_FULL_PATCH],
        dirs,
        prompt: 'Commit http_post_order with explicit idempotency_key, then attempt reuse with altered amount, and check heartbeat status.',
        extraEnv: {
          DSH_BUNNY_E2E_APPROVAL_DECISION: 'allowed-once',
        },
        script: {
          steps: [
            {
              toolCalls: [
                {
                  id: 't22-order-commit',
                  name: 'http_post_order',
                  arguments: {
                    idempotency_key: explicitKey,
                    order_id: 'ord-22',
                    amount: 50,
                  },
                },
              ],
            },
            {
              toolCalls: [
                {
                  id: 't22-order-mismatch',
                  name: 'http_post_order',
                  arguments: {
                    idempotency_key: explicitKey,
                    order_id: 'ord-22',
                    amount: 999,
                  },
                },
              ],
            },
            {
              toolCalls: [
                {
                  id: 't22-hb-status',
                  name: 'bunny_heartbeat_status',
                  arguments: {},
                },
              ],
            },
            {
              text: 'T22 verified Plan 4 idempotency_key mismatch protection and smart-retry co-existence.',
            },
          ],
        },
      })

      const diag = `exitCode=${res.exitCode}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`
      assert.equal(res.timedOut, false, diag)
      assert.equal(res.exitCode, 0, diag)

      const byCallId = new Map(res.events.filter((e) => e.type === 'tool_result').map((e) => [e.callId, e]))

      const firstOrder = byCallId.get('t22-order-commit')
      assert.equal(firstOrder?.status, 'completed', diag)
      assert.match(firstOrder?.result ?? '', /"accepted":true/, diag)
      assert.match(firstOrder?.result ?? '', /"receiptId":"ext_rcpt_1"/, diag)

      const mismatchOrder = byCallId.get('t22-order-mismatch')
      assert.equal(mismatchOrder?.status, 'error', `expected BUNNY_IDEMPOTENCY_KEY_MISMATCH error\n${diag}`)
      assert.equal(mismatchOrder?.error?.code, 'BUNNY_IDEMPOTENCY_KEY_MISMATCH', diag)
      assert.match(mismatchOrder?.result ?? '', /different arguments/i, diag)

      const hbStatus = byCallId.get('t22-hb-status')
      assert.equal(hbStatus?.status, 'completed', diag)

      const guardFiles = await readPersistedDomainFiles(dirs.home, 'bunny_guard_state')
      const receiptFiles = guardFiles.filter((f) => f.path.includes('outbound_receipts'))
      assert.equal(receiptFiles.length, 1, `expected 1 committed receipt, got ${receiptFiles.length}`)
      const persistedReceipt = receiptFiles[0].parsed?.record ?? receiptFiles[0].parsed
      assert.equal(persistedReceipt?.status, 'committed')
      assert.equal(persistedReceipt?.externalRef, 'ext_rcpt_1')
    } finally {
      await dirs.cleanup()
    }
  })
})

