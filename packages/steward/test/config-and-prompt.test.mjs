import test from 'node:test'
import assert from 'node:assert/strict'
import {
  createFullMockHarness,
  volatile,
} from '@dsh-bunny/test-utils'
import { apply as applyState } from '@dsh-bunny/state'
import {
  apply,
  Config,
  DEFAULT_CONFIG,
  inject,
  name,
  readConfig,
  STEWARD_POLICY_CONTEXT_NAME,
  STEWARD_SECTION_NAME,
  STEWARD_SECTION_RETIREMENT,
} from '../dist/index.js'

test('plugin exports metadata, volatile Schemastery Config (volatileForm parity), and readConfig unwrapping', () => {
  assert.equal(name, 'bunny-steward')
  assert.deepEqual([...inject], ['systemPrompt', 'tools', 'bunnyState'])

  // Verify every one of the 8 fields carries meta.volatile === true (DSH volatileForm contract)
  const expectedFields = [
    'alwaysOn',
    'maxAutoNudgesPerTurn',
    'inboxPolicy',
    'outboxDefaultLevel',
    'outboxToolOverrides',
    'requireVerificationBeforeOutboxDeliverable',
    'enableSessionAllowlist',
    'maxInterruptionsPerHour',
  ]
  assert.equal(Config.type, 'object')
  assert.deepEqual(Object.keys(Config.dict ?? {}), expectedFields)
  for (const field of expectedFields) {
    assert.equal(
      Config.dict[field].meta.volatile,
      true,
      `expected Config.dict.${field}.meta.volatile === true`,
    )
  }

  // Schemastery Config({}) yields per-field Volatile handles with RFC 3.3 + P1-5 defaults
  const parsed = Config({})
  assert.equal(typeof parsed.alwaysOn.get, 'function')
  assert.equal(parsed.alwaysOn.get(), true)
  assert.equal(parsed.maxAutoNudgesPerTurn.get(), 3)
  assert.equal(parsed.inboxPolicy.get(), 'guarded')
  assert.equal(parsed.outboxDefaultLevel.get(), 'L1')
  assert.deepEqual(parsed.outboxToolOverrides.get(), {})
  assert.equal(parsed.requireVerificationBeforeOutboxDeliverable.get(), true)
  assert.equal(parsed.enableSessionAllowlist.get(), true)
  assert.equal(parsed.maxInterruptionsPerHour.get(), 20)

  // readConfig unwraps Schemastery volatile handles, plain objects, test-utils volatile(), and undefined
  assert.deepEqual(readConfig(parsed), DEFAULT_CONFIG)
  assert.deepEqual(readConfig(undefined), DEFAULT_CONFIG)
  assert.deepEqual(
    readConfig({
      alwaysOn: false,
      maxAutoNudgesPerTurn: 99, // clamped to 20
      inboxPolicy: 'strict',
      outboxDefaultLevel: 'L2',
      outboxToolOverrides: { 'webhook_*': 'L2', read: 'L0', invalid: 'L9' },
      requireVerificationBeforeOutboxDeliverable: false,
      enableSessionAllowlist: false,
      maxInterruptionsPerHour: 0,
    }),
    {
      alwaysOn: false,
      maxAutoNudgesPerTurn: 20,
      inboxPolicy: 'strict',
      outboxDefaultLevel: 'L2',
      outboxToolOverrides: { 'webhook_*': 'L2', read: 'L0' },
      requireVerificationBeforeOutboxDeliverable: false,
      enableSessionAllowlist: false,
      maxInterruptionsPerHour: 0,
    },
  )

  // Negative integers clamped to 0; invalid enums fall back to defaults
  assert.deepEqual(
    readConfig({
      maxAutoNudgesPerTurn: -5,
      maxInterruptionsPerHour: -10,
      inboxPolicy: 'unknown',
      outboxDefaultLevel: 'L99',
    }),
    {
      ...DEFAULT_CONFIG,
      maxAutoNudgesPerTurn: 0,
      maxInterruptionsPerHour: 0,
    },
  )

  // Live per-field and root volatile() handles update dynamically
  const policyHandle = volatile('guarded')
  const overridesHandle = volatile({ 'mcp__*': 'L2' })
  const allowlistHandle = volatile(true)
  const budgetHandle = volatile(20)
  assert.equal(readConfig({ inboxPolicy: policyHandle }).inboxPolicy, 'guarded')
  policyHandle.set('strict')
  assert.equal(readConfig({ inboxPolicy: policyHandle }).inboxPolicy, 'strict')
  assert.deepEqual(readConfig({ outboxToolOverrides: overridesHandle }).outboxToolOverrides, { 'mcp__*': 'L2' })
  overridesHandle.set({ 'mcp__*': 'L0' })
  assert.deepEqual(readConfig({ outboxToolOverrides: overridesHandle }).outboxToolOverrides, { 'mcp__*': 'L0' })
  allowlistHandle.set(false)
  budgetHandle.set(5)
  assert.equal(readConfig({ enableSessionAllowlist: allowlistHandle }).enableSessionAllowlist, false)
  assert.equal(readConfig({ maxInterruptionsPerHour: budgetHandle }).maxInterruptionsPerHour, 5)

  const rootHandle = volatile({ alwaysOn: false, maxAutoNudgesPerTurn: 5, maxInterruptionsPerHour: 12 })
  assert.equal(readConfig(rootHandle).alwaysOn, false)
  assert.equal(readConfig(rootHandle).maxAutoNudgesPerTurn, 5)
  assert.equal(readConfig(rootHandle).maxInterruptionsPerHour, 12)
})

test('registers bunny:steward prompt section, bunnySteward service, optional settings, and cleans up on dispose', async () => {
  const harness = createFullMockHarness()
  const settingsCalls = []
  harness.ctx.provide('settings', {
    configure(presentation, owner) {
      settingsCalls.push({ presentation, owner })
      return () => {
        settingsCalls.push({ disposed: true })
      }
    },
  })

  await applyState(harness.ctx)
  settingsCalls.length = 0

  const alwaysOnHandle = volatile(true)
  const inboxPolicyHandle = volatile('guarded')
  apply(harness.ctx, {
    alwaysOn: alwaysOnHandle,
    inboxPolicy: inboxPolicyHandle,
  })

  // Public service provided via 2-arg ctx.provide('bunnySteward', ...)
  const steward = harness.ctx.get('bunnySteward')
  assert.ok(steward)
  assert.equal(steward.getConfig().alwaysOn, true)
  assert.equal(steward.getConfig().inboxPolicy, 'guarded')
  assert.equal(steward.getConfig().enableSessionAllowlist, true)
  assert.equal(steward.getConfig().maxInterruptionsPerHour, 20)
  assert.equal(typeof steward.wasSteeredInTurn, 'function')
  assert.equal(typeof steward.approveToolForSession, 'function')
  assert.equal(typeof steward.isApprovedForSession, 'function')
  assert.equal(typeof steward.clearSessionApprovals, 'function')

  // Optional settings integration invoked with { auto: true }
  assert.equal(settingsCalls.length, 1)
  assert.deepEqual(settingsCalls[0].presentation, { auto: true })

  // Prompt section registered with numeric order & exact retirement string
  const sections = harness.systemPrompt.getSections()
  const section = sections.find(s => s.name === STEWARD_SECTION_NAME)
  assert.ok(section)
  assert.equal(typeof section.order, 'number')
  assert.equal(Number.isFinite(section.order), true)
  assert.equal(section.order, harness.systemPrompt.getSectionOrder('PLAN_POLICY') + 20)
  assert.equal(section.retirement, STEWARD_SECTION_RETIREMENT)
  assert.equal(section.retirement, 'The instructions for bunny:steward no longer apply.')

  const renderedInitial = harness.systemPrompt.renderSections()
  assert.match(renderedInitial, /bunny_ledger_update/)
  assert.match(renderedInitial, /planStep/)

  const policyCtx = harness.systemPrompt.getContexts().find(c => c.name === STEWARD_POLICY_CONTEXT_NAME)
  assert.ok(policyCtx, 'bunny:steward-policy context must be registered')
  const renderedCtxInitial = harness.systemPrompt.renderContexts()
  assert.match(renderedCtxInitial, /alwaysOn: `true`/)
  assert.match(renderedCtxInitial, /inboxPolicy: `guarded`/)
  assert.match(renderedCtxInitial, /outboxDefaultLevel: `L1`/)
  assert.match(renderedCtxInitial, /requireVerificationBeforeOutboxDeliverable: `true`/)

  // Volatile live update keeps section byte-identical (KV cache stability) and updates context immediately
  alwaysOnHandle.set(false)
  inboxPolicyHandle.set('strict')
  const renderedUpdated = harness.systemPrompt.renderSections()
  assert.equal(renderedUpdated, renderedInitial, 'bunny:steward section must remain static across volatile config changes')
  const renderedCtxUpdated = harness.systemPrompt.renderContexts()
  assert.match(renderedCtxUpdated, /alwaysOn: `false`/)
  assert.match(renderedCtxUpdated, /inboxPolicy: `strict`/)

  // Clean disposal removes all listeners, prompt sections, and contexts
  await harness.ctx.dispose()
  assert.equal(harness.systemPrompt.getSections().find(s => s.name === STEWARD_SECTION_NAME), undefined)
  assert.equal(harness.systemPrompt.getContexts().find(c => c.name === STEWARD_POLICY_CONTEXT_NAME), undefined)
  assert.equal(harness.ctx.listenerCount('agent/pre-step'), 0)
  assert.equal(harness.ctx.listenerCount('tools/pre-execute'), 0)
  assert.equal(harness.ctx.listenerCount('agent/turn-stopping'), 0)
  assert.equal(harness.ctx.listenerCount('agent/status'), 0)
  assert.equal(harness.ctx.listenerCount('agent/disposed'), 0)
  assert.equal(harness.ctx.listenerCount('session/disposed'), 0)
  assert.equal(harness.ctx.listenerCount('im/send-markdown'), 0)
  assert.equal(harness.ctx.listenerCount('im/publish'), 0)
  assert.equal(harness.ctx.listenerCount('im/before-send'), 0)
})
