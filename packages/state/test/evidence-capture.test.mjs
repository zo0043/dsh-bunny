import test from 'node:test'
import assert from 'node:assert/strict'
import { createFullMockHarness, volatile } from '@dsh-bunny/test-utils'
import { apply } from '../dist/index.js'

const flushMicrotasks = () => new Promise(resolve => setTimeout(resolve, 15))

test('auto-captures evidence paths from successful write/edit/apply_patch/present tools and ignores failures & read-only tools', async () => {
  const harness = createFullMockHarness()
  const autoCapture = volatile(true)

  // Register mock file tools
  harness.tools.register({
    name: 'write',
    description: 'Write a file',
    parameters: { type: 'object', properties: { file_path: { type: 'string' }, fail: { type: 'boolean' } } },
    output: {
      schema: { type: 'object' },
      render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }],
    },
    async execute(args) {
      if (args.fail) throw new Error('disk full')
      return { ok: true }
    },
  })

  harness.tools.register({
    name: 'edit',
    description: 'Edit a file',
    parameters: { type: 'object', properties: { path: { type: 'string' } } },
    output: {
      schema: { type: 'object' },
      render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }],
    },
    async execute() {
      return { ok: true }
    },
  })

  harness.tools.register({
    name: 'apply_patch',
    description: 'Apply unified patch',
    parameters: { type: 'object', properties: { patch: { type: 'string' } } },
    output: {
      schema: { type: 'object' },
      render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }],
    },
    async execute() {
      return { ok: true }
    },
  })

  harness.tools.register({
    name: 'read',
    description: 'Read a file',
    parameters: { type: 'object', properties: { file_path: { type: 'string' } } },
    output: {
      schema: { type: 'object' },
      render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }],
    },
    async execute() {
      return { content: 'hello' }
    },
  })

  await apply(harness.ctx, { autoCaptureEvidence: autoCapture })

  const agent = harness.agents.createMockAgent({ id: 'sess-evidence' })
  const signal = new AbortController().signal

  // 1. Successful write -> captured
  const w1 = await harness.tools.executeTool({
    callId: 'w1',
    name: 'write',
    arguments: { file_path: '/workspace/src/alpha.ts' },
    agent,
    signal,
  })
  assert.equal(w1.isError, false)

  // 2. Failed write -> NOT captured
  const wFail = await harness.tools.executeTool({
    callId: 'w2',
    name: 'write',
    arguments: { file_path: '/workspace/src/failed.ts', fail: true },
    agent,
    signal,
  })
  assert.equal(wFail.isError, true)

  // 3. Read-only tool -> NOT captured
  const r1 = await harness.tools.executeTool({
    callId: 'r1',
    name: 'read',
    arguments: { file_path: '/workspace/src/readonly.ts' },
    agent,
    signal,
  })
  assert.equal(r1.isError, false)

  // 4. Successful edit + duplicate write -> deduped
  await harness.tools.executeTool({
    callId: 'e1',
    name: 'edit',
    arguments: { path: '/workspace/src/beta.ts' },
    agent,
    signal,
  })
  await harness.tools.executeTool({
    callId: 'w3',
    name: 'write',
    arguments: { file_path: '/workspace/src/alpha.ts' },
    agent,
    signal,
  })

  // 5. apply_patch -> extracts Update File & Add File paths
  await harness.tools.executeTool({
    callId: 'p1',
    name: 'apply_patch',
    arguments: {
      patch: [
        '*** Begin Patch',
        '*** Update File: /workspace/src/gamma.ts',
        '@@',
        '+export const x = 1',
        '*** Add File: /workspace/src/delta.ts',
        '+export const y = 2',
        '*** End Patch',
      ].join('\n'),
    },
    agent,
    signal,
  })

  // 6. DSH tool-present appends deliverables/presented to session (emitting session/event)
  agent.session.append('deliverables/presented', {
    turn: 1,
    callId: 'pres-1',
    files: [{ path: '/workspace/report.md', description: 'Final report' }],
  })

  // 7. Direct deliverables/presented Cordis event also supported
  harness.ctx.emit('deliverables/presented', {
    sessionId: agent.session.id,
    files: [{ path: '/workspace/summary.pdf' }],
  })

  await flushMicrotasks()

  const ledger = harness.ctx.bunnyState.getLedger(agent.session.id)
  assert.ok(ledger)
  assert.deepEqual(ledger.evidencePaths, [
    '/workspace/src/alpha.ts',
    '/workspace/src/beta.ts',
    '/workspace/src/gamma.ts',
    '/workspace/src/delta.ts',
    '/workspace/report.md',
    '/workspace/summary.pdf',
  ])

  // 8. Live .volatile() toggle off stops auto-capture immediately
  autoCapture.set(false)
  await harness.tools.executeTool({
    callId: 'w4',
    name: 'write',
    arguments: { file_path: '/workspace/src/ignored-when-off.ts' },
    agent,
    signal,
  })
  await flushMicrotasks()
  assert.equal(
    harness.ctx.bunnyState.getLedger(agent.session.id)?.evidencePaths.includes('/workspace/src/ignored-when-off.ts'),
    false,
  )

  await harness.ctx.dispose()
})

test('P0-3: file mutations increment mutationRevision and invalidate passed verification even on already-listed paths; present does not invalidate', async () => {
  const harness = createFullMockHarness()
  const autoCapture = volatile(true)

  harness.tools.register({
    name: 'write',
    description: 'Write a file',
    parameters: { type: 'object', properties: { file_path: { type: 'string' } } },
    output: {
      schema: { type: 'object' },
      render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }],
    },
    async execute() {
      return { ok: true }
    },
  })

  harness.tools.register({
    name: 'edit',
    description: 'Edit a file',
    parameters: { type: 'object', properties: { path: { type: 'string' } } },
    output: {
      schema: { type: 'object' },
      render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }],
    },
    async execute() {
      return { ok: true }
    },
  })

  harness.tools.register({
    name: 'present',
    description: 'Present deliverables to user',
    parameters: { type: 'object', properties: { files: { type: 'array', items: { type: 'string' } } } },
    output: {
      schema: { type: 'object' },
      render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }],
    },
    async execute(args) {
      return { files: args.files }
    },
  })

  await apply(harness.ctx, { autoCaptureEvidence: autoCapture })

  const agent = harness.agents.createMockAgent({ id: 'sess-p03' })
  const signal = new AbortController().signal
  const state = harness.ctx.bunnyState

  // Before any verification, isVerificationCurrent is false
  assert.equal(state.isVerificationCurrent(agent.session.id), false)

  // Turn 1: write report.txt -> mutationRevision becomes 1
  await harness.tools.executeTool({
    callId: 'c1',
    name: 'write',
    arguments: { file_path: '/workspace/report.txt' },
    agent,
    signal,
  })
  await flushMicrotasks()

  let ledger = state.getLedger(agent.session.id)
  assert.equal(ledger?.mutationRevision, 1)
  assert.equal(ledger?.verifiedAtRevision, -1)
  assert.equal(ledger?.verificationStatus, 'unverified')
  assert.deepEqual(ledger?.evidencePaths, ['/workspace/report.txt'])
  assert.equal(state.isVerificationCurrent(agent.session.id), false)

  // Verifier passes at revision 1 -> verifiedAtRevision === 1 === mutationRevision
  await state.setVerificationStatus(agent.session.id, 'passed', 'All checks passed')
  ledger = state.getLedger(agent.session.id)
  assert.equal(ledger?.verificationStatus, 'passed')
  assert.equal(ledger?.verificationDetails, 'All checks passed')
  assert.equal(ledger?.verifiedAtRevision, 1)
  assert.equal(state.isVerificationCurrent(agent.session.id), true)

  // Calling `present` (tool) and emitting `deliverables/presented` captures evidence
  // WITHOUT incrementing mutationRevision or invalidating 'passed' verification!
  await harness.tools.executeTool({
    callId: 'c2',
    name: 'present',
    arguments: { files: ['/workspace/report.txt', '/workspace/summary.md'] },
    agent,
    signal,
  })
  agent.session.append('deliverables/presented', {
    turn: 1,
    callId: 'c2',
    files: [{ path: '/workspace/appendix.md' }],
  })
  await flushMicrotasks()

  ledger = state.getLedger(agent.session.id)
  assert.equal(ledger?.mutationRevision, 1)
  assert.equal(ledger?.verifiedAtRevision, 1)
  assert.equal(ledger?.verificationStatus, 'passed')
  assert.equal(ledger?.verificationDetails, 'All checks passed')
  assert.equal(state.isVerificationCurrent(agent.session.id), true)
  assert.deepEqual(ledger?.evidencePaths, [
    '/workspace/report.txt',
    '/workspace/summary.md',
    '/workspace/appendix.md',
  ])

  // Turn 2: re-editing ALREADY-LISTED /workspace/report.txt MUST increment mutationRevision
  // to 2, reset verificationStatus to 'unverified', clear stale verificationDetails,
  // and flip isVerificationCurrent to false!
  await harness.tools.executeTool({
    callId: 'c3',
    name: 'edit',
    arguments: { path: '/workspace/report.txt' },
    agent,
    signal,
  })
  await flushMicrotasks()

  ledger = state.getLedger(agent.session.id)
  assert.equal(ledger?.mutationRevision, 2)
  assert.equal(ledger?.verifiedAtRevision, 1)
  assert.equal(ledger?.verificationStatus, 'unverified')
  assert.equal(ledger?.verificationDetails, undefined)
  assert.equal(state.isVerificationCurrent(agent.session.id), false)

  // Stale verifier completion race: passing verifiedRevision=1 when mutationRevision=2
  // MUST NOT make isVerificationCurrent true!
  await state.setVerificationStatus(agent.session.id, 'passed', 'Stale pass from rev 1', 1)
  ledger = state.getLedger(agent.session.id)
  assert.equal(ledger?.verificationStatus, 'passed')
  assert.equal(ledger?.verifiedAtRevision, 1)
  assert.equal(ledger?.mutationRevision, 2)
  assert.equal(state.isVerificationCurrent(agent.session.id), false)

  // Re-verifying at current revision 2 makes isVerificationCurrent true again
  await state.setVerificationStatus(agent.session.id, 'passed', 'Fresh pass at rev 2')
  ledger = state.getLedger(agent.session.id)
  assert.equal(ledger?.verifiedAtRevision, 2)
  assert.equal(state.isVerificationCurrent(agent.session.id), true)

  // Marking failed preserves verifiedAtRevision and returns isVerificationCurrent=false
  await state.setVerificationStatus(agent.session.id, 'failed', 'Regression found')
  ledger = state.getLedger(agent.session.id)
  assert.equal(ledger?.verificationStatus, 'failed')
  assert.equal(ledger?.verifiedAtRevision, 2)
  assert.equal(state.isVerificationCurrent(agent.session.id), false)

  // Re-pass, then disable autoCaptureEvidence: file mutation STILL invalidates verification
  // without appending new evidencePaths
  await state.setVerificationStatus(agent.session.id, 'passed', 'Fixed')
  assert.equal(state.isVerificationCurrent(agent.session.id), true)
  autoCapture.set(false)
  await harness.tools.executeTool({
    callId: 'c4',
    name: 'write',
    arguments: { file_path: '/workspace/untracked.txt' },
    agent,
    signal,
  })
  await flushMicrotasks()

  ledger = state.getLedger(agent.session.id)
  assert.equal(ledger?.mutationRevision, 3)
  assert.equal(ledger?.verificationStatus, 'unverified')
  assert.equal(state.isVerificationCurrent(agent.session.id), false)
  assert.equal(ledger?.evidencePaths.includes('/workspace/untracked.txt'), false)

  // Direct recordMutation API increments revision and records optional paths
  await state.setVerificationStatus(agent.session.id, 'passed', 'Verified rev 3')
  assert.equal(state.isVerificationCurrent(agent.session.id), true)
  const mutated = await state.recordMutation(agent.session.id, ['/workspace/direct.ts'])
  assert.equal(mutated.mutationRevision, 4)
  assert.equal(mutated.verificationStatus, 'unverified')
  assert.equal(mutated.verificationDetails, undefined)
  assert.equal(mutated.evidencePaths.includes('/workspace/direct.ts'), true)
  assert.equal(state.isVerificationCurrent(agent.session.id), false)

  await harness.ctx.dispose()
})

test('P0 mutation race: isVerificationCurrent and getLedger reflect pending mutations synchronously before async table.put settles', async () => {
  const harness = createFullMockHarness()

  // Wrap storageDomain.open so table.put can be paused manually
  let releasePut
  let pauseNextPut = false
  const origOpen = harness.storageDomain.open.bind(harness.storageDomain)
  harness.storageDomain.open = async (spec) => {
    const domain = await origOpen(spec)
    if (spec.name !== 'bunny_work_ledger') return domain
    const origTableFn = domain.table.bind(domain)
    return {
      ...domain,
      close: () => domain.close(),
      table(name) {
        const tbl = origTableFn(name)
        const origPut = tbl.put.bind(tbl)
        return {
          get: tbl.get.bind(tbl),
          entries: tbl.entries.bind(tbl),
          keys: tbl.keys.bind(tbl),
          get size() { return tbl.size },
          delete: tbl.delete.bind(tbl),
          deleteMany: tbl.deleteMany.bind(tbl),
          update: tbl.update.bind(tbl),
          async put(key, value) {
            if (pauseNextPut) {
              await new Promise((resolve) => {
                releasePut = resolve
              })
            }
            return origPut(key, value)
          },
        }
      },
    }
  }

  harness.tools.register({
    name: 'write',
    description: 'Write a file',
    parameters: { type: 'object', properties: { file_path: { type: 'string' } } },
    output: { schema: { type: 'object' }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
    async execute() { return { ok: true } },
  })

  await apply(harness.ctx, {})
  const state = harness.ctx.bunnyState
  const agent = harness.agents.createMockAgent({ id: 'sess-race' })

  await state.recordMutation(agent.session.id, ['/workspace/init.ts'])
  await state.setVerificationStatus(agent.session.id, 'passed', 'Verified rev 1')
  assert.equal(state.isVerificationCurrent(agent.session.id), true)
  assert.equal(state.getLedger(agent.session.id)?.mutationRevision, 1)

  // Pause table.put so the tools/result mutation hook stays in-flight
  pauseNextPut = true
  await harness.tools.executeTool({
    callId: 'race-w1',
    name: 'write',
    arguments: { file_path: '/workspace/raced.ts' },
    agent,
    signal: new AbortController().signal,
  })

  // Synchronously (before table.put resolves), verification MUST NOT be current!
  assert.equal(state.isVerificationCurrent(agent.session.id), false)
  const pendingLedger = state.getLedger(agent.session.id)
  assert.equal(pendingLedger?.mutationRevision, 2)
  assert.equal(pendingLedger?.verificationStatus, 'unverified')

  // Release the in-flight put and verify settled state without double-counting
  pauseNextPut = false
  releasePut?.()
  await flushMicrotasks()

  assert.equal(state.isVerificationCurrent(agent.session.id), false)
  const settledLedger = state.getLedger(agent.session.id)
  assert.equal(settledLedger?.mutationRevision, 2)
  assert.equal(settledLedger?.verificationStatus, 'unverified')

  await harness.ctx.dispose()
})
