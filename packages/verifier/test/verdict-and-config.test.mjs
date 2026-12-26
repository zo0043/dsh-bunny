import assert from 'node:assert/strict'
import test from 'node:test'
import { volatile } from '@dsh-bunny/test-utils'
import {
  Config,
  DEFAULT_CONFIG,
  parseVerificationVerdict,
  readConfig,
  sanitizeReadOnlyTools,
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
  ]

  for (const input of badInputs) {
    const verdict = parseVerificationVerdict(input)
    assert.equal(verdict.passed, false, `Expected fail-closed for input: ${JSON.stringify(input)}`)
    assert.ok(verdict.issues.length > 0)
    assert.ok(verdict.requiredFixes.length > 0)
    assert.equal(verdict.issues[0], 'Verifier returned invalid verdict format')
  }
})

test('Config schema and readConfig: unwraps per-field volatile handles, root volatile, and plain objects', () => {
  assert.equal(typeof Config, 'function')
  assert.deepEqual(readConfig(undefined), {
    ...DEFAULT_CONFIG,
    readOnlyTools: [...DEFAULT_CONFIG.readOnlyTools],
    checkCommands: [...DEFAULT_CONFIG.checkCommands],
  })

  const enabled = volatile(true)
  const mode = volatile('on-workspace-changes')
  const isolation = volatile('ephemeral-agent')
  const maxSilentReworks = volatile(2)
  const readOnlyTools = volatile(['read', 'grep'])
  const verifierProvider = volatile('  ')
  const verifierModel = volatile('deepseek-reasoner')
  const checkCommands = volatile(['echo ok'])
  const checkTimeoutMs = volatile(500) // clamped to >= 1000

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

  // Live volatile updates reflect immediately
  enabled.set(false)
  mode.set('always')
  maxSilentReworks.set(99) // clamped to 5
  verifierProvider.set('anthropic')
  checkTimeoutMs.set(12_500)

  snap = readConfig(cfg)
  assert.equal(snap.enabled, false)
  assert.equal(snap.mode, 'always')
  assert.equal(snap.maxSilentReworks, 5)
  assert.equal(snap.verifierProvider, 'anthropic')
  assert.equal(snap.checkTimeoutMs, 12_500)
})

test('sanitizeReadOnlyTools: strips delegation tools and reserved run_code', () => {
  const sanitized = sanitizeReadOnlyTools([
    'read',
    'grep',
    'subagent',
    'subagent_fork',
    'hive_split_work',
    'bunny_verify_now',
    'run_code',
    'read',
  ])
  assert.deepEqual(sanitized, ['read', 'grep'])
})
