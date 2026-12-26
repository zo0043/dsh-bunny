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
