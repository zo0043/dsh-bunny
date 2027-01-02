import assert from 'node:assert/strict'
import test from 'node:test'
import { createMockSession, createUserMessage, volatile } from '@dsh-bunny/test-utils'
import {
  buildVerifierPrompt,
  Config,
  DEFAULT_CONFIG,
  extractInitialUserPrompt,
  parseVerificationVerdict,
  readConfig,
  sanitizeReadOnlyTools,
  shouldTriggerRework,
} from '../dist/index.js'

test('parseVerificationVerdict: accepts direct raw JSON passed and failed verdicts', () => {
  const ok = parseVerificationVerdict(
    JSON.stringify({ passed: true, issues: [], requiredFixes: [] }),
  )
  assert.equal(ok.passed, true)
  assert.deepEqual(ok.issues, [])
  assert.deepEqual(ok.requiredFixes, [])

  const fail = parseVerificationVerdict(
    JSON.stringify({
      passed: false,
      issues: ['Missing error handling in parser.ts'],
      requiredFixes: ['Handle empty input in parseConfig()'],
    }),
  )
  assert.equal(fail.passed, false)
  assert.deepEqual(fail.issues, ['Missing error handling in parser.ts'])
  assert.deepEqual(fail.requiredFixes, ['Handle empty input in parseConfig()'])
})

test('parseVerificationVerdict: extracts JSON from markdown fenced blocks (preferring last valid block)', () => {
  const output = [
    'I inspected the files. Example snippet:',
    '```json',
    '{"notAVerdict": 123}',
    '```',
    'Final verdict:',
    '```json',
    '{"passed": false, "issues": ["Unit test assertion is weak"], "requiredFixes": ["Assert exact error code"]}',
    '```',
  ].join('\n')

  const verdict = parseVerificationVerdict(output)
  assert.equal(verdict.passed, false)
  assert.deepEqual(verdict.issues, ['Unit test assertion is weak'])
  assert.deepEqual(verdict.requiredFixes, ['Assert exact error code'])
})

test('parseVerificationVerdict: extracts embedded JSON object from prose with braces in strings', () => {
  const output =
    'After reviewing src/app.ts, I conclude: {"passed": true, "issues": [], "requiredFixes": []} — looks good {checked}!'
  const verdict = parseVerificationVerdict(output)
  assert.equal(verdict.passed, true)
  assert.deepEqual(verdict.issues, [])
  assert.deepEqual(verdict.requiredFixes, [])
})

test('parseVerificationVerdict: fails closed on malformed, empty, or schema-invalid outputs', () => {
  const badInputs = [
    '',
    '   \n\t  ',
    'Everything looks great! Ship it!',
    '{"passed": "yes", "issues": [], "requiredFixes": []}',
    '{"issues": [], "requiredFixes": []}',
    '{"passed": true, "issues": "none", "requiredFixes": []}',
    '[true, [], []]',
    '```json\n{ broken json }\n```',
    '{"passed": true, "aspects": {"completeness": true, "correctness": "yes", "safety": true}, "findings": []}',
    '{"passed": true, "findings": [{"severity": "critical", "issue": "bad", "requiredFix": "fix"}]}',
    '{"passed": true, "findings": [{"severity": "blocker", "issue": "", "requiredFix": "fix"}]}',
  ]

  for (const input of badInputs) {
    const verdict = parseVerificationVerdict(input)
    assert.equal(verdict.passed, false, `Expected fail-closed for input: ${JSON.stringify(input)}`)
    assert.ok(verdict.issues.length > 0)
    assert.ok(verdict.requiredFixes.length > 0)
    assert.equal(verdict.issues[0], 'Verifier returned invalid verdict format')
  }
})

test('parseVerificationVerdict v2: parses multi-aspect graded verdict and populates issues/requiredFixes from findings', () => {
  const raw = JSON.stringify({
    passed: false,
    aspects: { completeness: true, correctness: false, safety: true },
    findings: [
      {
        severity: 'blocker',
        file: 'src/calc.ts',
        line: 14,
        issue: 'add() returns a - b instead of a + b',
        requiredFix: 'Replace a - b with a + b in src/calc.ts',
      },
      {
        severity: 'nit',
        file: 'src/calc.ts',
        issue: 'Consider adding JSDoc comment',
        requiredFix: 'Add JSDoc to add()',
      },
    ],
  })

  const verdict = parseVerificationVerdict(raw)
  assert.equal(verdict.passed, false)
  assert.deepEqual(verdict.aspects, { completeness: true, correctness: false, safety: true })
  assert.equal(verdict.findings?.length, 2)
  assert.equal(verdict.findings?.[0]?.severity, 'blocker')
  assert.equal(verdict.findings?.[0]?.file, 'src/calc.ts')
  assert.equal(verdict.findings?.[0]?.line, 14)
  assert.deepEqual(verdict.issues, [
    '[blocker] (src/calc.ts:14) add() returns a - b instead of a + b',
    '[nit] (src/calc.ts) Consider adding JSDoc comment',
  ])
  assert.deepEqual(verdict.requiredFixes, [
    'Replace a - b with a + b in src/calc.ts',
    'Add JSDoc to add()',
  ])
})

test('parseVerificationVerdict v2: fail-closed enforcement forces passed=false when aspects.safety=false or blocker finding exists despite passed=true', () => {
  const unsafeAspect = parseVerificationVerdict(JSON.stringify({
    passed: true,
    aspects: { completeness: true, correctness: true, safety: false },
    findings: [],
  }))
  assert.equal(unsafeAspect.passed, false)
  assert.equal(unsafeAspect.aspects?.safety, false)
  assert.match(unsafeAspect.issues[0] ?? '', /safety/i)
  assert.match(unsafeAspect.requiredFixes[0] ?? '', /safety/i)

  const blockerDespitePassed = parseVerificationVerdict(JSON.stringify({
    passed: true,
    aspects: { completeness: true, correctness: true, safety: true },
    findings: [
      {
        severity: 'blocker',
        file: 'src/auth.ts',
        line: 9,
        issue: 'Hardcoded API token committed',
        requiredFix: 'Read token from environment variable instead',
      },
    ],
  }))
  assert.equal(blockerDespitePassed.passed, false)
  assert.match(blockerDespitePassed.issues[0] ?? '', /Hardcoded API token committed/)
  assert.deepEqual(blockerDespitePassed.requiredFixes, ['Read token from environment variable instead'])
})

test('shouldTriggerRework: enforces anti-over-intervention severity gating while failing closed on failed aspects and legacy verdicts', () => {
  const passed = parseVerificationVerdict(JSON.stringify({
    passed: true,
    aspects: { completeness: true, correctness: true, safety: true },
    findings: [],
  }))
  assert.equal(shouldTriggerRework(passed, 'blocker'), false)
  assert.equal(shouldTriggerRework(passed, 'warning'), false)

  const nitOnlyFailed = parseVerificationVerdict(JSON.stringify({
    passed: false,
    aspects: { completeness: true, correctness: true, safety: true },
    findings: [{ severity: 'nit', issue: 'Minor spacing', requiredFix: 'Trim trailing space' }],
  }))
  assert.equal(shouldTriggerRework(nitOnlyFailed, 'blocker'), false)
  assert.equal(shouldTriggerRework(nitOnlyFailed, 'warning'), false)

  const warningOnlyFailed = parseVerificationVerdict(JSON.stringify({
    passed: false,
    aspects: { completeness: true, correctness: true, safety: true },
    findings: [{ severity: 'warning', issue: 'Missing edge-case test', requiredFix: 'Add null test' }],
  }))
  assert.equal(shouldTriggerRework(warningOnlyFailed, 'blocker'), false)
  assert.equal(shouldTriggerRework(warningOnlyFailed, 'warning'), true)

  const blockerFailed = parseVerificationVerdict(JSON.stringify({
    passed: false,
    aspects: { completeness: true, correctness: true, safety: true },
    findings: [{ severity: 'blocker', issue: 'Broken import', requiredFix: 'Fix import path' }],
  }))
  assert.equal(shouldTriggerRework(blockerFailed, 'blocker'), true)

  const failedAspectWithNit = parseVerificationVerdict(JSON.stringify({
    passed: true,
    aspects: { completeness: true, correctness: true, safety: false },
    findings: [{ severity: 'nit', issue: 'Minor note', requiredFix: 'Polish' }],
  }))
  assert.equal(failedAspectWithNit.passed, false)
  assert.equal(shouldTriggerRework(failedAspectWithNit, 'blocker'), true)

  const legacyFailed = parseVerificationVerdict(JSON.stringify({
    passed: false,
    issues: ['Broken build'],
    requiredFixes: ['Fix TypeScript error'],
  }))
  assert.equal(shouldTriggerRework(legacyFailed, 'blocker'), true)
})

test('Config schema and readConfig: unwraps per-field volatile handles, root volatile, and plain objects including v2 fields', () => {
  assert.equal(typeof Config, 'function')
  // Every field on Config schema must be marked `.volatile()` for real DSH `volatileForm(Config)`
  for (const [key, field] of Object.entries(Config.dict ?? {})) {
    assert.equal(field.meta?.volatile, true, `Config.${key} must have .volatile()`)
  }
  assert.ok('blindToAssistantProse' in (Config.dict ?? {}))
  assert.ok('reworkOnSeverity' in (Config.dict ?? {}))
  assert.ok('runChecksInParallel' in (Config.dict ?? {}))

  assert.deepEqual(readConfig(undefined), {
    ...DEFAULT_CONFIG,
    readOnlyTools: [...DEFAULT_CONFIG.readOnlyTools],
    checkCommands: [...DEFAULT_CONFIG.checkCommands],
  })
  assert.equal(DEFAULT_CONFIG.blindToAssistantProse, true)
  assert.equal(DEFAULT_CONFIG.reworkOnSeverity, 'blocker')
  assert.equal(DEFAULT_CONFIG.runChecksInParallel, false)

  const enabled = volatile(true)
  const mode = volatile('on-workspace-changes')
  const isolation = volatile('ephemeral-agent')
  const maxSilentReworks = volatile(2)
  const readOnlyTools = volatile(['read', 'grep'])
  const verifierProvider = volatile('  ')
  const verifierModel = volatile('deepseek-reasoner')
  const checkCommands = volatile(['echo ok'])
  const checkTimeoutMs = volatile(500) // clamped to >= 1000
  const blindToAssistantProse = volatile(true)
  const reworkOnSeverity = volatile('warning')
  const runChecksInParallel = volatile(true)

  const cfg = {
    enabled,
    mode,
    isolation,
    maxSilentReworks,
    readOnlyTools,
    verifierProvider,
    verifierModel,
    checkCommands,
    checkTimeoutMs,
    blindToAssistantProse,
    reworkOnSeverity,
    runChecksInParallel,
  }

  let snap = readConfig(cfg)
  assert.equal(snap.enabled, true)
  assert.equal(snap.mode, 'on-workspace-changes')
  assert.equal(snap.isolation, 'ephemeral-agent')
  assert.equal(snap.maxSilentReworks, 2)
  assert.deepEqual(snap.readOnlyTools, ['read', 'grep'])
  assert.equal(snap.verifierProvider, undefined)
  assert.equal(snap.verifierModel, 'deepseek-reasoner')
  assert.deepEqual(snap.checkCommands, ['echo ok'])
  assert.equal(snap.checkTimeoutMs, 1000)
  assert.equal(snap.blindToAssistantProse, true)
  assert.equal(snap.reworkOnSeverity, 'warning')
  assert.equal(snap.runChecksInParallel, true)

  // Live volatile updates reflect immediately
  enabled.set(false)
  mode.set('always')
  maxSilentReworks.set(99) // clamped to 5
  verifierProvider.set('anthropic')
  checkTimeoutMs.set(12_500)
  blindToAssistantProse.set(false)
  reworkOnSeverity.set('invalid-value') // falls back to 'blocker'
  runChecksInParallel.set(false)

  snap = readConfig(cfg)
  assert.equal(snap.enabled, false)
  assert.equal(snap.mode, 'always')
  assert.equal(snap.maxSilentReworks, 5)
  assert.equal(snap.verifierProvider, 'anthropic')
  assert.equal(snap.checkTimeoutMs, 12_500)
  assert.equal(snap.blindToAssistantProse, false)
  assert.equal(snap.reworkOnSeverity, 'blocker')
  assert.equal(snap.runChecksInParallel, false)
})

test('buildVerifierPrompt: blinds assistant prose by default, includes initialUserPrompt and passed Step-1 checks, and opts into lastAssistantReply when blindToAssistantProse=false', () => {
  const baseInput = {
    sessionId: 'sess-prompt',
    turn: 1,
    cwd: '/workspace/demo',
    ledgerContext: 'Goal: Fix bug',
    evidence: { hasChanges: true, modifiedPaths: ['src/a.ts'], presentedPaths: [], diffs: [] },
    initialUserPrompt: 'Please fix the off-by-one bug in paginate()',
    lastAssistantReply: 'I fixed everything perfectly, no bugs remain!',
    passedCheckResults: [
      {
        command: 'pnpm test',
        exitCode: 0,
        signal: null,
        timedOut: false,
        stdout: 'ok',
        stderr: '',
        durationMs: 42,
      },
    ],
    readOnlyTools: ['read', 'grep'],
  }

  const blindPrompt = buildVerifierPrompt({ ...baseInput, blindToAssistantProse: true })
  assert.match(blindPrompt, /Original User Request \(Ground Truth\)/)
  assert.match(blindPrompt, /Please fix the off-by-one bug in paginate\(\)/)
  assert.match(blindPrompt, /Step-1 Deterministic Checks \(All Passed\)/)
  assert.match(blindPrompt, /`pnpm test` \(exit 0, 42ms\)/)
  assert.doesNotMatch(blindPrompt, /Main Agent Proposed Final Response/)
  assert.doesNotMatch(blindPrompt, /I fixed everything perfectly/)

  const nonBlindPrompt = buildVerifierPrompt({ ...baseInput, blindToAssistantProse: false })
  assert.match(nonBlindPrompt, /Original User Request \(Ground Truth\)/)
  assert.match(nonBlindPrompt, /Main Agent Proposed Final Response/)
  assert.match(nonBlindPrompt, /I fixed everything perfectly/)
})

test('extractInitialUserPrompt: prefers earliest non-internal user message over steward/verifier steers', () => {
  const session = createMockSession({ id: 'sess-init-prompt' })
  session.append('user/message', createUserMessage('Internal nudge', { kind: 'bunny-steward' }))
  session.append('user/message', createUserMessage('Build a CSV parser with RFC 4180 quoting', { kind: 'user' }))
  session.append('user/message', createUserMessage('Follow-up message', { kind: 'user' }))

  assert.equal(extractInitialUserPrompt(session), 'Build a CSV parser with RFC 4180 quoting')
})

test('sanitizeReadOnlyTools: strips delegation tools and reserved run_code', () => {
  const sanitized = sanitizeReadOnlyTools([
    'read',
    'grep',
    'bash',
    'shell',
    'exec',
    'write',
    'edit',
    'multi_edit',
    'patch',
    'rm',
    'mv',
    'cp',
    'delete',
    'create_file',
    'write_file',
    'edit_file',
    'apply_patch',
    'subagent',
    'subagent_fork',
    'hive_split_work',
    'bunny_verify_now',
    'run_code',
    'read',
    'ls',
  ])
  assert.deepEqual(sanitized, ['read', 'grep', 'ls'])
})
