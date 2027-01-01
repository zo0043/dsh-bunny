import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  createFullMockHarness,
  createInMemoryDomainFacility,
  createMockContext,
  volatile,
} from '@dsh-bunny/test-utils'
import * as bunnyGuard from '@dsh-bunny/guard'
import * as bunnyHive from '../dist/index.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const HIVE_DIST_INDEX = path.resolve(__dirname, '../dist/index.js')

function makeTool(name, handler) {
  return {
    name,
    description: `Mock tool ${name}`,
    host: 'independent',
    parameters: {
      type: 'object',
      properties: {
        file_path: { type: 'string' },
        command: { type: 'string' },
      },
    },
    output: {
      schema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args, exec) {
      if (handler) return handler(args, exec)
      return { ok: true, tool: name, args }
    },
  }
}

async function waitFor(predicate, timeoutMs = 2000) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    const val = predicate()
    if (val) return val
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  throw new Error('waitFor timed out')
}

async function setupStrictHarness(hiveConfig = {}) {
  const harness = createFullMockHarness()
  const SAFE_KEY_RE = /^[a-zA-Z0-9_-]+$/
  const observedRoomOps = []

  const baseStorage = harness.storageDomain
  const strictStorage = {
    async open(spec) {
      const domain = await baseStorage.open(spec)
      if (spec.layout !== 'per-record' || spec.name !== 'bunny_hive_rooms') {
        return domain
      }
      const assertSafe = (op, key) => {
        observedRoomOps.push({ op, key })
        if (typeof key !== 'string' || !SAFE_KEY_RE.test(key)) {
          throw new Error(`unit '${spec.name}': per-record key '${key}' is not path-safe (must match ${SAFE_KEY_RE})`)
        }
      }
      return {
        name: domain.name,
        close: () => domain.close(),
        table(tableName) {
          const inner = domain.table(tableName)
          return {
            get size() {
              return inner.size
            },
            get(key) {
              assertSafe('get', key)
              return inner.get(key)
            },
            entries() {
              return inner.entries()
            },
            keys() {
              return inner.keys()
            },
            put(key, value) {
              assertSafe('put', key)
              return inner.put(key, value)
            },
            delete(key) {
              assertSafe('delete', key)
              return inner.delete(key)
            },
            deleteMany(keys) {
              for (const key of keys) {
                assertSafe('deleteMany', key)
              }
              return inner.deleteMany(keys)
            },
            update(key, fn) {
              assertSafe('update', key)
              return inner.update(key, fn)
            },
          }
        },
      }
    },
  }

  harness.ctx.provide('storageDomain', strictStorage)
  harness.tools.register(makeTool('read'))
  harness.tools.register(makeTool('grep'))
  harness.tools.register(makeTool('glob'))
  harness.tools.register(makeTool('ls'))
  harness.tools.register(makeTool('write'))
  harness.tools.register(makeTool('bash'))

  await bunnyGuard.apply(harness.ctx, {})
  await bunnyHive.apply(harness.ctx, hiveConfig)

  const leadHandle = await harness.agents.create({
    sessionId: 'lead-gc-1',
    meta: { cwd: '/workspace', origin: 'user', delegationDepth: 0 },
  })
  return { harness, lead: leadHandle.agent, observedRoomOps, baseStorage }
}

describe('@dsh-bunny/hive — path-safe keys, 6-field volatileForm, and maxRetainedRooms auto-GC', () => {
  it('exports 6 .volatile() Config fields, unwraps maxRetainedRooms cleanly, and passes real DSH volatileForm(Config)', () => {
    const expectedFields = [
      'maxSeatsPerRoom',
      'independentThinkToolAllowlist',
      'approvalRelayTimeoutMs',
      'enforceSeatWriteScope',
      'escalateChildApprovalsToIm',
      'maxRetainedRooms',
    ]

    assert.equal(bunnyHive.Config.type, 'object')
    assert.deepEqual(Object.keys(bunnyHive.Config.dict ?? {}), expectedFields)
    for (const field of expectedFields) {
      assert.equal(
        bunnyHive.Config.dict[field].meta.volatile,
        true,
        `expected Config.dict.${field}.meta.volatile === true`,
      )
    }

    const parsed = bunnyHive.Config({})
    assert.equal(parsed.maxRetainedRooms.get(), bunnyHive.DEFAULT_MAX_RETAINED_ROOMS)
    assert.equal(bunnyHive.DEFAULT_MAX_RETAINED_ROOMS, 100)
    assert.equal(bunnyHive.readConfig(parsed).maxRetainedRooms, 100)
    assert.equal(bunnyHive.readConfig({ maxRetainedRooms: 0 }).maxRetainedRooms, 0)
    assert.equal(bunnyHive.readConfig({ maxRetainedRooms: -5 }).maxRetainedRooms, 0)
    assert.equal(bunnyHive.readConfig({ maxRetainedRooms: 12.9 }).maxRetainedRooms, 12)

    const liveCap = volatile(25)
    assert.equal(bunnyHive.readConfig({ maxRetainedRooms: liveCap }).maxRetainedRooms, 25)
    liveCap.set(5)
    assert.equal(bunnyHive.readConfig({ maxRetainedRooms: liveCap }).maxRetainedRooms, 5)

    // Real DSH volatileForm(Config) validation for all 6 volatile fields
    const dshRoot = process.env.DSH_REPO_PATH
      || process.env.DSH_HARNESS_ROOT
      || path.resolve(__dirname, '../../../../deepseek-harness')
    const tsxEsm = path.join(dshRoot, 'node_modules/tsx/dist/esm/index.mjs')
    const dshTsconfig = path.join(dshRoot, 'tsconfig.json')
    if (fs.existsSync(tsxEsm) && fs.existsSync(dshTsconfig)) {
      const checkScript = `
        import assert from 'node:assert/strict';
        import { volatileForm } from '${path.join(dshRoot, 'packages/settings/settings/src/schema.ts')}';
        import * as hive from '${HIVE_DIST_INDEX}';

        const form = volatileForm(hive.Config);
        assert.ok(form, 'volatileForm(hive.Config) must return a live-editable schema');
        assert.deepEqual(Object.keys(form.dict ?? {}), [
          'maxSeatsPerRoom',
          'independentThinkToolAllowlist',
          'approvalRelayTimeoutMs',
          'enforceSeatWriteScope',
          'escalateChildApprovalsToIm',
          'maxRetainedRooms',
        ]);
      `
      execFileSync(process.execPath, ['--import', tsxEsm, '--input-type=module', '-e', checkScript], {
        env: { ...process.env, TSX_TSCONFIG_PATH: dshTsconfig },
        stdio: 'pipe',
      })
    }
  })

  it('P0: strictly enforces path-safe per-record room keys across creation, lookup, approval relay, and legacy non-safe roomIds', async () => {
    const SAFE_KEY_RE = /^[a-zA-Z0-9_-]+$/

    for (const sample of ['hive-12345678-abc', 'room_alpha-1']) {
      assert.equal(bunnyHive.isSafeRoomKey(sample), true)
      assert.equal(bunnyHive.toRoomStorageKey(sample), sample)
    }
    for (const unsafe of ['room:with/colon.v1', '../escape/room', 'a b', '']) {
      assert.equal(bunnyHive.isSafeRoomKey(unsafe), false)
      if (unsafe.length > 0) {
        const mapped = bunnyHive.toRoomStorageKey(unsafe)
        assert.match(mapped, SAFE_KEY_RE)
        assert.ok(mapped.startsWith('hroom_'))
        assert.equal(mapped, bunnyHive.toRoomStorageKey(unsafe))
      }
    }

    // Seed a legacy room with a non-path-safe logical roomId stored under a path-safe storage key
    const baseCtx = createMockContext()
    const sharedStorage = createInMemoryDomainFacility(baseCtx)
    const seedDomain = await sharedStorage.open(bunnyHive.bunnyHiveDomainSpec)
    await seedDomain.table('rooms').put('legacy_safe_key_1', {
      roomId: 'external:team/room.1',
      roomName: 'external-legacy',
      leadSessionId: 'lead-legacy',
      mode: 'split-work',
      seats: [
        {
          seatId: 's1',
          childSessionId: 'child-legacy-1',
          subagentName: 'hleg-s1',
          prompt: 'Done',
          writeScopes: [],
          approvalRequiredTools: [],
          allowUnsandboxedShell: false,
          status: 'completed',
        },
      ],
      pendingApprovals: [
        {
          ticketId: 'tkt:legacy/1',
          roomId: 'external:team/room.1',
          seatId: 's1',
          childSessionId: 'child-legacy-1',
          toolName: 'bash',
          argumentsPreview: '{}',
          status: 'pending',
          createdAt: 1000,
        },
      ],
      createdAt: 1000,
      updatedAt: 1000,
    })
    await seedDomain.close()
    await baseCtx.dispose()

    const { harness, lead, observedRoomOps } = await setupStrictHarness()
    // Re-apply onto the pre-seeded strict facility? Instead seed directly through baseStorage!
    await harness.ctx.dispose()

    const harness2 = createFullMockHarness()
    const observedOps2 = []
    const strictStorage2 = {
      async open(spec) {
        const domain = await sharedStorage.open(spec)
        if (spec.layout !== 'per-record' || spec.name !== 'bunny_hive_rooms') return domain
        const assertSafe = (op, key) => {
          observedOps2.push({ op, key })
          assert.match(key, SAFE_KEY_RE, `unsafe key "${key}" passed to ${op}`)
        }
        return {
          name: domain.name,
          close: () => domain.close(),
          table(tableName) {
            const inner = domain.table(tableName)
            return {
              get size() { return inner.size },
              get(key) { assertSafe('get', key); return inner.get(key) },
              entries() { return inner.entries() },
              keys() { return inner.keys() },
              put(key, value) { assertSafe('put', key); return inner.put(key, value) },
              delete(key) { assertSafe('delete', key); return inner.delete(key) },
              deleteMany(keys) { keys.forEach(k => assertSafe('deleteMany', k)); return inner.deleteMany(keys) },
              update(key, fn) { assertSafe('update', key); return inner.update(key, fn) },
            }
          },
        }
      },
    }
    harness2.ctx.provide('storageDomain', strictStorage2)
    harness2.tools.register(makeTool('read'))
    harness2.tools.register(makeTool('write'))
    harness2.tools.register(makeTool('bash'))
    await bunnyGuard.apply(harness2.ctx, {})
    await bunnyHive.apply(harness2.ctx, { maxRetainedRooms: 10 })

    const lead2 = (await harness2.agents.create({
      sessionId: 'lead-safe-2',
      meta: { cwd: '/workspace', origin: 'user', delegationDepth: 0 },
    })).agent

    const hive = harness2.ctx.bunnyHive
    // Lookup & status for non-existent and legacy colon/slash/traversal roomIds NEVER pass unsafe keys to roomsTable
    assert.equal(hive.getRoom('../etc/passwd:1'), undefined)
    assert.deepEqual(hive.listPendingApprovals('../etc/passwd:1'), [])
    assert.equal(hive.getRoom('external:team/room.1')?.roomName, 'external-legacy')
    assert.equal(hive.listPendingApprovals('external:team/room.1').length, 1)

    const statusLegacy = await harness2.tools.executeTool({
      callId: 'status-legacy-unsafe-id',
      name: 'hive_room_status',
      agent: lead2,
      signal: new AbortController().signal,
      arguments: { room_id: 'external:team/room.1' },
    })
    assert.equal(statusLegacy.isError, false)
    assert.equal(statusLegacy.value.roomCount, 1)
    assert.equal(statusLegacy.value.pendingApprovalCount, 1)

    // Resolving legacy approval ticket on unsafe logical roomId updates safely via storageKeyByRoomId
    const resolvedLegacy = await hive.resolveApproval({
      ticket_id: 'tkt:legacy/1',
      decision: 'allow-once',
    })
    assert.equal(resolvedLegacy.status, 'approved')

    // Generated split-work & think-independently roomIds match /^[a-zA-Z0-9_-]+$/
    const splitRes = await hive.splitWork(
      lead2,
      {
        room_name: 'safe-split',
        seats: [{ seat_id: 's1', prompt: 'work', write_scopes: ['packages/a'] }],
      },
      new AbortController().signal,
    )
    assert.match(splitRes.roomId, SAFE_KEY_RE)

    const thinkRes = await hive.thinkIndependently(
      lead2,
      {
        room_name: 'safe-think',
        topic: 'Check keys',
        perspectives: [{ seat_id: 'p1', angle: 'safety' }],
      },
      new AbortController().signal,
    )
    assert.match(thinkRes.roomId, SAFE_KEY_RE)

    assert.ok(observedOps2.length > 0)
    for (const op of observedOps2) {
      assert.match(op.key, SAFE_KEY_RE)
    }

    assert.equal(observedRoomOps.length, 0)
    await harness2.ctx.dispose()
  })

  it('P1.3: maxRetainedRooms auto-GC evicts oldest completed rooms while strictly preserving active and pending-approval rooms', async () => {
    const maxRetainedRooms = volatile(2)
    const { harness, lead, observedRoomOps } = await setupStrictHarness({
      maxRetainedRooms,
      approvalRelayTimeoutMs: 10_000,
    })
    const hive = harness.ctx.bunnyHive
    const ac = new AbortController()

    // Track per-seat resolvers so we can keep an active room AND a pending-approval room open
    const releaseSeat = new Map()
    harness.subagents.setRunner(async (_spec, childAgent) => {
      const binding = hive.getSeatBySession(childAgent.session.id)
      if (binding.seat.seatId === 'hold-active') {
        await new Promise((resolve) => {
          releaseSeat.set(binding.roomId, resolve)
        })
        return { output: [{ type: 'text', text: 'released active' }], stopReason: 'completed' }
      }
      if (binding.seat.seatId === 'hold-approval') {
        const res = await harness.tools.executeTool({
          callId: `child-bash-${binding.roomId}`,
          name: 'bash',
          agent: childAgent,
          signal: ac.signal,
          arguments: { command: 'echo approve-me' },
        })
        return {
          output: [{ type: 'text', text: res.isError ? 'denied' : 'approved' }],
          stopReason: 'completed',
        }
      }
      return { output: [{ type: 'text', text: `done:${binding.seat.seatId}` }], stopReason: 'completed' }
    })

    // 1. Create active room R_active (running, wait: false) — oldest created room!
    const rActive = await hive.splitWork(
      lead,
      {
        room_name: 'active-room',
        wait: false,
        seats: [{ seat_id: 'hold-active', prompt: 'Stay running', write_scopes: ['packages/active'] }],
      },
      ac.signal,
    )
    const activeChildSessionId = rActive.seats[0].childSessionId
    await new Promise(resolve => setTimeout(resolve, 5))

    // 2. Create room R_pending_approval (suspended awaiting approval, wait: false)
    const rPendingApproval = await hive.splitWork(
      lead,
      {
        room_name: 'pending-approval-room',
        wait: false,
        seats: [{
          seat_id: 'hold-approval',
          prompt: 'Needs approval',
          allowed_tools: ['bash'],
          approval_required_tools: ['bash'],
        }],
      },
      ac.signal,
    )
    const pendingTicket = await waitFor(() => hive.listPendingApprovals(rPendingApproval.roomId)[0])
    await new Promise(resolve => setTimeout(resolve, 5))

    // 3. Create 3 completed rooms (R_done_1, R_done_2 via splitWork; R_done_3 via thinkIndependently)
    const rDone1 = await hive.splitWork(
      lead,
      {
        room_name: 'done-1',
        seats: [{ seat_id: 'worker-1', prompt: 'work 1', write_scopes: ['packages/d1'] }],
      },
      ac.signal,
    )
    await new Promise(resolve => setTimeout(resolve, 5))

    const rDone2 = await hive.splitWork(
      lead,
      {
        room_name: 'done-2',
        seats: [{ seat_id: 'worker-2', prompt: 'work 2', write_scopes: ['packages/d2'] }],
      },
      ac.signal,
    )
    await new Promise(resolve => setTimeout(resolve, 5))

    const rDone3 = await hive.thinkIndependently(
      lead,
      {
        room_name: 'done-3',
        topic: 'Final completed room',
        perspectives: [{ seat_id: 'p1', angle: 'ops' }],
      },
      ac.signal,
    )

    // With maxRetainedRooms = 2:
    // Total rooms created = 5 (2 protected active/pending + 3 completed).
    // R_active and R_pending_approval MUST NEVER be evicted!
    // Oldest completed rooms (R_done_1, R_done_2, R_done_3) are eligible; excess = 5 - 2 = 3,
    // so all 3 completed rooms are evicted down to the 2 protected rooms!
    assert.ok(hive.getRoom(rActive.roomId), 'active room must never be evicted')
    assert.ok(hive.getRoom(rPendingApproval.roomId), 'room with pending approval must never be evicted')
    assert.equal(hive.getRoom(rDone1.roomId), undefined, 'oldest completed room R_done_1 must be evicted')
    assert.equal(hive.getRoom(rDone2.roomId), undefined, 'completed room R_done_2 must be evicted')
    assert.equal(hive.getRoom(rDone3.roomId), undefined, 'completed room R_done_3 must be evicted')
    assert.equal(hive.listRooms().length, 2)

    // Indexes for evicted rooms MUST be cleaned, while active seat/ticket remain intact
    assert.equal(hive.getSeatBySession(rDone1.seats[0].childSessionId), undefined)
    assert.equal(hive.getSeatBySession(rDone2.seats[0].childSessionId), undefined)
    assert.equal(hive.getSeatBySession(rDone3.perspectives[0].childSessionId), undefined)
    assert.ok(hive.getSeatBySession(activeChildSessionId))
    assert.equal(hive.getApprovalTicket(pendingTicket.ticketId)?.status, 'pending')

    // Raise maxRetainedRooms live to 3, then settle 2 more completed rooms so total = 4 (> 3):
    // oldest completed (R_done_4) is evicted while R_active, R_pending_approval, and newest R_done_5 stay!
    maxRetainedRooms.set(3)
    const rDone4 = await hive.splitWork(
      lead,
      {
        room_name: 'done-4',
        seats: [{ seat_id: 'worker-4', prompt: 'work 4', write_scopes: ['packages/d4'] }],
      },
      ac.signal,
    )
    await new Promise(resolve => setTimeout(resolve, 5))

    const rDone5 = await hive.thinkIndependently(
      lead,
      {
        room_name: 'done-5',
        topic: 'Keep newest',
        perspectives: [{ seat_id: 'p5', angle: 'quality' }],
      },
      ac.signal,
    )

    assert.equal(hive.listRooms().length, 3)
    assert.ok(hive.getRoom(rActive.roomId))
    assert.ok(hive.getRoom(rPendingApproval.roomId))
    assert.equal(hive.getRoom(rDone4.roomId), undefined, 'older completed room R_done_4 evicted')
    assert.ok(hive.getRoom(rDone5.roomId), 'newest completed room R_done_5 retained')

    // Lower live cap to 1 -> manual pruneRooms() evicts R_done_5, STILL keeping R_active & R_pending_approval (2 > 1)!
    maxRetainedRooms.set(1)
    const prunedCount = await hive.pruneRooms()
    assert.equal(prunedCount, 1)
    assert.equal(hive.listRooms().length, 2)
    assert.ok(hive.getRoom(rActive.roomId))
    assert.ok(hive.getRoom(rPendingApproval.roomId))

    // Disable GC live (maxRetainedRooms = 0): settle approval and active room, verify 0 rooms evicted when cap = 0
    maxRetainedRooms.set(0)
    await hive.resolveApproval({ ticket_id: pendingTicket.ticketId, decision: 'allow-once' })
    releaseSeat.get(rActive.roomId)?.()
    await waitFor(() =>
      hive.getRoom(rActive.roomId)?.seats[0].status === 'completed'
      && hive.getRoom(rPendingApproval.roomId)?.seats[0].status === 'completed',
    )
    assert.equal(await hive.pruneRooms(), 0)
    assert.equal(hive.listRooms().length, 2)

    // Re-enable live cap = 1 now that both rooms are settled -> pruneRooms() evicts the older settled room!
    maxRetainedRooms.set(1)
    assert.equal(await hive.pruneRooms(), 1)
    assert.equal(hive.listRooms().length, 1)

    // All storage operations stayed strictly path-safe
    for (const op of observedRoomOps) {
      assert.match(op.key, /^[a-zA-Z0-9_-]+$/)
    }

    await harness.ctx.dispose()
  })

  it('P1.3: strictly protects completed-seat rooms that still hold a persisted pending approval ticket across restart', async () => {
    const baseCtx = createMockContext()
    const storageDomain = createInMemoryDomainFacility(baseCtx)
    const seedDomain = await storageDomain.open(bunnyHive.bunnyHiveDomainSpec)
    const rooms = seedDomain.table('rooms')

    // Seed:
    // 1. Old room whose seats all completed BUT still has a persisted `pending` approval ticket -> MUST BE PROTECTED!
    await rooms.put('hive-stuck-pending', {
      roomId: 'hive-stuck-pending',
      roomName: 'pending-after-restart',
      leadSessionId: 'lead-r',
      mode: 'split-work',
      seats: [
        {
          seatId: 's1',
          childSessionId: 'c-stuck',
          subagentName: 'hs-1',
          prompt: 'p',
          writeScopes: [],
          approvalRequiredTools: ['bash'],
          allowUnsandboxedShell: false,
          status: 'completed',
        },
      ],
      pendingApprovals: [
        {
          ticketId: 'hive-apr-stuck-1',
          roomId: 'hive-stuck-pending',
          seatId: 's1',
          childSessionId: 'c-stuck',
          toolName: 'bash',
          argumentsPreview: '{}',
          status: 'pending',
          createdAt: 100,
        },
      ],
      createdAt: 100,
      updatedAt: 100,
    })

    // 2. Newer completed room with resolved approval -> ELIGIBLE for eviction
    await rooms.put('hive-settled-old', {
      roomId: 'hive-settled-old',
      roomName: 'settled-old',
      leadSessionId: 'lead-r',
      mode: 'split-work',
      seats: [
        {
          seatId: 's2',
          childSessionId: 'c-old',
          subagentName: 'ho-2',
          prompt: 'p',
          writeScopes: [],
          approvalRequiredTools: [],
          allowUnsandboxedShell: false,
          status: 'completed',
        },
      ],
      pendingApprovals: [
        {
          ticketId: 'hive-apr-old-1',
          roomId: 'hive-settled-old',
          seatId: 's2',
          childSessionId: 'c-old',
          toolName: 'bash',
          argumentsPreview: '{}',
          status: 'approved',
          createdAt: 200,
          resolvedAt: 250,
        },
      ],
      createdAt: 200,
      updatedAt: 250,
    })

    // 3. Newest completed room -> retained
    await rooms.put('hive-settled-new', {
      roomId: 'hive-settled-new',
      roomName: 'settled-new',
      leadSessionId: 'lead-r',
      mode: 'think-independently',
      topic: 't',
      seats: [
        {
          seatId: 's3',
          childSessionId: 'c-new',
          subagentName: 'hn-3',
          prompt: 'p',
          writeScopes: [],
          approvalRequiredTools: [],
          allowUnsandboxedShell: false,
          status: 'completed',
        },
      ],
      pendingApprovals: [],
      createdAt: 300,
      updatedAt: 300,
    })
    await seedDomain.close()

    const harness = createFullMockHarness()
    harness.ctx.provide('storageDomain', storageDomain)
    await bunnyGuard.apply(harness.ctx, {})
    await bunnyHive.apply(harness.ctx, { maxRetainedRooms: 2 })

    const hive = harness.ctx.bunnyHive
    // Prune with maxRetainedRooms = 2 across 3 rooms -> evicts hive-settled-old, keeps hive-stuck-pending and hive-settled-new
    assert.equal(await hive.pruneRooms(), 1)
    assert.ok(hive.getRoom('hive-stuck-pending'), 'room with persisted pending approval must be protected')
    assert.equal(hive.getRoom('hive-settled-old'), undefined, 'oldest fully settled room must be evicted')
    assert.ok(hive.getRoom('hive-settled-new'))
    assert.equal(hive.getApprovalTicket('hive-apr-old-1'), undefined)
    assert.equal(hive.getApprovalTicket('hive-apr-stuck-1')?.status, 'pending')

    // Now set cap = 1 and resolve the persisted pending ticket -> resolving settles & lazily prunes the room!
    await harness.ctx.dispose()
    const harness2 = createFullMockHarness()
    harness2.ctx.provide('storageDomain', storageDomain)
    await bunnyGuard.apply(harness2.ctx, {})
    await bunnyHive.apply(harness2.ctx, { maxRetainedRooms: 1 })
    const hive2 = harness2.ctx.bunnyHive

    // Before resolving: only hive-settled-new (updatedAt 300) is eligible, so hive-settled-new gets evicted first while hive-stuck-pending stays!
    // Wait: check explicitly when both are settled after resolving!
    await hive2.resolveApproval({ ticket_id: 'hive-apr-stuck-1', decision: 'deny', reason: 'stale' })
    // Resolving set updatedAt = Date.now() (> 300), so hive-settled-new (updatedAt 300) is older and evicted, leaving 1 room!
    assert.equal(hive2.listRooms().length, 1)
    assert.ok(hive2.getRoom('hive-stuck-pending'))
    assert.equal(hive2.getRoom('hive-settled-new'), undefined)

    await harness2.ctx.dispose()
    await baseCtx.dispose()
  })
})
