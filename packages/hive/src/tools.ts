/**
 * DSH 0.4 compliant tools registered on `ctx.tools` by `@dsh-bunny/hive`:
 * - `hive_split_work`: spawn parallel seats with disjoint write scopes and per-seat permissions
 * - `hive_think_independently`: spawn isolated read-only seats with zero shared history
 * - `hive_seat_approve`: resolve a suspended child seat approval ticket (`allow-once` | `deny`)
 * - `hive_room_status`: inspect active/persisted Hive rooms, seat bindings, and pending approval tickets
 *
 * Every tool declares `host: 'independent'` and strict DSH JSON Schema subset for both
 * `parameters` and `output: { schema, render }` (compliant with `assertToolDefinition`).
 *
 * @module @dsh-bunny/hive/tools
 */

import type {
  ApprovalDecision,
  ApprovalTicket,
  BunnyHiveService,
  ContentBlock,
  HiveRoomRecord,
  JsonObject,
  JsonValue,
  SeatSpec,
  SplitWorkSeatInput,
  ThinkPerspectiveInput,
  ToolDefinitionLike,
} from './types.js'

function renderJson(_args: unknown, value: JsonValue): ContentBlock[] {
  return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
}

function serializeTicket(ticket: ApprovalTicket): JsonObject {
  return {
    ticketId: ticket.ticketId,
    roomId: ticket.roomId,
    seatId: ticket.seatId,
    childSessionId: ticket.childSessionId,
    toolName: ticket.toolName,
    argumentsPreview: ticket.argumentsPreview,
    status: ticket.status,
    createdAt: ticket.createdAt,
    ...(ticket.resolvedAt === undefined ? {} : { resolvedAt: ticket.resolvedAt }),
    ...(ticket.requestReason === undefined ? {} : { requestReason: ticket.requestReason }),
    ...(ticket.resolutionReason === undefined ? {} : { resolutionReason: ticket.resolutionReason }),
  }
}

function serializeSeat(seat: SeatSpec): JsonObject {
  return {
    seatId: seat.seatId,
    childSessionId: seat.childSessionId,
    subagentName: seat.subagentName,
    status: seat.status,
    writeScopes: [...seat.writeScopes],
    approvalRequiredTools: [...seat.approvalRequiredTools],
    ...(seat.angle === undefined ? {} : { angle: seat.angle }),
    ...(seat.allowedTools === undefined ? {} : { allowedTools: [...seat.allowedTools] }),
    ...(seat.teamTaskId === undefined ? {} : { teamTaskId: seat.teamTaskId }),
    ...(seat.stopReason === undefined ? {} : { stopReason: seat.stopReason }),
    ...(seat.outputText === undefined ? {} : { outputText: seat.outputText }),
    ...(seat.diagnostic === undefined ? {} : { diagnostic: seat.diagnostic }),
  }
}

function serializeRoom(room: HiveRoomRecord, includeResolvedApprovals: boolean): JsonObject {
  const approvals = includeResolvedApprovals
    ? room.pendingApprovals
    : room.pendingApprovals.filter(t => t.status === 'pending')
  return {
    roomId: room.roomId,
    roomName: room.roomName,
    leadSessionId: room.leadSessionId,
    mode: room.mode,
    ...(room.topic === undefined ? {} : { topic: room.topic }),
    seats: room.seats.map(serializeSeat),
    approvals: approvals.map(serializeTicket),
    createdAt: room.createdAt,
    updatedAt: room.updatedAt,
  }
}

function readStringArrayField(raw: unknown, fieldName: string): string[] | undefined {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw) || raw.some(item => typeof item !== 'string')) {
    throw new Error(`"${fieldName}" must be an array of strings`)
  }
  return raw
}

export function createHiveSplitWorkTool(service: BunnyHiveService): ToolDefinitionLike {
  return {
    name: 'hive_split_work',
    description: 'Create a split-work Agent Hive room that spawns parallel child seats with disjoint write scopes, per-seat tool restrictions, sandbox writable roots, optional Agent Teams task tracking, and unified child approval relay.',
    host: 'independent',
    parameters: {
      type: 'object',
      properties: {
        room_name: {
          type: 'string',
          description: 'Human-readable name for the Hive split-work room.',
        },
        seats: {
          type: 'array',
          description: 'List of seats to spawn in parallel. Write scopes across seats must be disjoint.',
          items: {
            type: 'object',
            properties: {
              seat_id: {
                type: 'string',
                description: 'Unique identifier for this seat within the room.',
              },
              prompt: {
                type: 'string',
                description: 'Task instructions delivered to this seat.',
              },
              allowed_tools: {
                type: 'array',
                items: { type: 'string' },
                description: 'Optional tool allowlist for this seat (delegation tools are always stripped).',
              },
              write_scopes: {
                type: 'array',
                items: { type: 'string' },
                description: 'Optional workspace-relative or absolute paths this seat is permitted to modify. Must not overlap with other seats.',
              },
              approval_required_tools: {
                type: 'array',
                items: { type: 'string' },
                description: 'Optional tool names or wildcard patterns that require unified Lead/human approval via hive_seat_approve before executing.',
              },
            },
            required: ['seat_id', 'prompt'],
            additionalProperties: false,
          },
        },
        wait: {
          type: 'boolean',
          description: 'Whether to wait for all seats to complete before returning (default: true).',
        },
      },
      required: ['room_name', 'seats'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          roomId: { type: 'string' },
          roomName: { type: 'string' },
          mode: { type: 'string', const: 'split-work' },
          waited: { type: 'boolean' },
          seats: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                seatId: { type: 'string' },
                childSessionId: { type: 'string' },
                subagentName: { type: 'string' },
                status: { type: 'string' },
                writeScopes: { type: 'array', items: { type: 'string' } },
                allowedTools: { type: 'array', items: { type: 'string' } },
                teamTaskId: { type: 'string' },
                stopReason: { type: 'string' },
                outputText: { type: 'string' },
                diagnostic: { type: 'string' },
              },
              required: ['seatId', 'childSessionId', 'subagentName', 'status', 'writeScopes'],
            },
          },
        },
        required: ['roomId', 'roomName', 'mode', 'waited', 'seats'],
      },
      render: renderJson,
    },
    async execute(args, exec): Promise<JsonObject> {
      if (!exec.agent) {
        throw new Error('hive_split_work requires a live Lead agent context')
      }
      if (args === null || typeof args !== 'object') {
        throw new Error('hive_split_work requires an arguments object')
      }
      const input = args as Record<string, unknown>
      if (typeof input.room_name !== 'string' || input.room_name.trim().length === 0) {
        throw new Error('hive_split_work requires a non-empty string "room_name"')
      }
      if (!Array.isArray(input.seats) || input.seats.length === 0) {
        throw new Error('hive_split_work requires a non-empty "seats" array')
      }

      const seats: SplitWorkSeatInput[] = input.seats.map((raw, idx) => {
        if (raw === null || typeof raw !== 'object') {
          throw new Error(`seats[${idx}] must be an object`)
        }
        const rec = raw as Record<string, unknown>
        if (typeof rec.seat_id !== 'string' || rec.seat_id.trim().length === 0) {
          throw new Error(`seats[${idx}].seat_id must be a non-empty string`)
        }
        if (typeof rec.prompt !== 'string' || rec.prompt.trim().length === 0) {
          throw new Error(`seats[${idx}].prompt must be a non-empty string`)
        }
        const allowed_tools = readStringArrayField(rec.allowed_tools, `seats[${idx}].allowed_tools`)
        const write_scopes = readStringArrayField(rec.write_scopes, `seats[${idx}].write_scopes`)
        const approval_required_tools = readStringArrayField(
          rec.approval_required_tools,
          `seats[${idx}].approval_required_tools`,
        )
        return {
          seat_id: rec.seat_id.trim(),
          prompt: rec.prompt,
          ...(allowed_tools === undefined ? {} : { allowed_tools }),
          ...(write_scopes === undefined ? {} : { write_scopes }),
          ...(approval_required_tools === undefined ? {} : { approval_required_tools }),
        }
      })

      const wait = input.wait === undefined ? true : Boolean(input.wait)
      const res = await service.splitWork(
        exec.agent,
        {
          room_name: input.room_name.trim(),
          seats,
          wait,
        },
        exec.signal,
      )

      return {
        roomId: res.roomId,
        roomName: res.roomName,
        mode: res.mode,
        waited: res.waited,
        seats: res.seats.map(seat => ({
          seatId: seat.seatId,
          childSessionId: seat.childSessionId,
          subagentName: seat.subagentName,
          status: seat.status,
          writeScopes: [...seat.writeScopes],
          ...(seat.allowedTools === undefined ? {} : { allowedTools: [...seat.allowedTools] }),
          ...(seat.teamTaskId === undefined ? {} : { teamTaskId: seat.teamTaskId }),
          ...(seat.stopReason === undefined ? {} : { stopReason: seat.stopReason }),
          ...(seat.outputText === undefined ? {} : { outputText: seat.outputText }),
          ...(seat.diagnostic === undefined ? {} : { diagnostic: seat.diagnostic }),
        })),
      }
    },
  }
}

export function createHiveThinkIndependentlyTool(service: BunnyHiveService): ToolDefinitionLike {
  return {
    name: 'hive_think_independently',
    description: 'Create a think-independently Agent Hive room that spawns isolated read-only seats with zero shared history and strict read-only tools to analyze a topic independently before Lead synthesis.',
    host: 'independent',
    parameters: {
      type: 'object',
      properties: {
        room_name: {
          type: 'string',
          description: 'Human-readable name for the independent-thinking room.',
        },
        topic: {
          type: 'string',
          description: 'Shared problem statement or question each seat analyzes independently.',
        },
        perspectives: {
          type: 'array',
          description: 'Distinct analytical perspectives/angles to run in isolated read-only seats.',
          items: {
            type: 'object',
            properties: {
              seat_id: {
                type: 'string',
                description: 'Unique identifier for this perspective seat.',
              },
              angle: {
                type: 'string',
                description: 'Lens, role, or criteria this seat should prioritize.',
              },
              prompt: {
                type: 'string',
                description: 'Optional extra instructions specific to this perspective.',
              },
            },
            required: ['seat_id', 'angle'],
            additionalProperties: false,
          },
        },
        wait: {
          type: 'boolean',
          description: 'Whether to wait for all perspective seats to finish before returning (default: true).',
        },
      },
      required: ['room_name', 'topic', 'perspectives'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          roomId: { type: 'string' },
          roomName: { type: 'string' },
          topic: { type: 'string' },
          mode: { type: 'string', const: 'think-independently' },
          waited: { type: 'boolean' },
          toolAllowlist: { type: 'array', items: { type: 'string' } },
          perspectives: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                seatId: { type: 'string' },
                angle: { type: 'string' },
                childSessionId: { type: 'string' },
                subagentName: { type: 'string' },
                status: { type: 'string' },
                stopReason: { type: 'string' },
                conclusion: { type: 'string' },
                diagnostic: { type: 'string' },
              },
              required: ['seatId', 'angle', 'childSessionId', 'subagentName', 'status'],
            },
          },
        },
        required: ['roomId', 'roomName', 'topic', 'mode', 'waited', 'toolAllowlist', 'perspectives'],
      },
      render: renderJson,
    },
    async execute(args, exec): Promise<JsonObject> {
      if (!exec.agent) {
        throw new Error('hive_think_independently requires a live Lead agent context')
      }
      if (args === null || typeof args !== 'object') {
        throw new Error('hive_think_independently requires an arguments object')
      }
      const input = args as Record<string, unknown>
      if (typeof input.room_name !== 'string' || input.room_name.trim().length === 0) {
        throw new Error('hive_think_independently requires a non-empty string "room_name"')
      }
      if (typeof input.topic !== 'string' || input.topic.trim().length === 0) {
        throw new Error('hive_think_independently requires a non-empty string "topic"')
      }
      if (!Array.isArray(input.perspectives) || input.perspectives.length === 0) {
        throw new Error('hive_think_independently requires a non-empty "perspectives" array')
      }

      const perspectives: ThinkPerspectiveInput[] = input.perspectives.map((raw, idx) => {
        if (raw === null || typeof raw !== 'object') {
          throw new Error(`perspectives[${idx}] must be an object`)
        }
        const rec = raw as Record<string, unknown>
        if (typeof rec.seat_id !== 'string' || rec.seat_id.trim().length === 0) {
          throw new Error(`perspectives[${idx}].seat_id must be a non-empty string`)
        }
        if (typeof rec.angle !== 'string' || rec.angle.trim().length === 0) {
          throw new Error(`perspectives[${idx}].angle must be a non-empty string`)
        }
        if (rec.prompt !== undefined && typeof rec.prompt !== 'string') {
          throw new Error(`perspectives[${idx}].prompt must be a string when provided`)
        }
        return {
          seat_id: rec.seat_id.trim(),
          angle: rec.angle.trim(),
          ...(rec.prompt === undefined ? {} : { prompt: rec.prompt }),
        }
      })

      const wait = input.wait === undefined ? true : Boolean(input.wait)
      const res = await service.thinkIndependently(
        exec.agent,
        {
          room_name: input.room_name.trim(),
          topic: input.topic.trim(),
          perspectives,
          wait,
        },
        exec.signal,
      )

      return {
        roomId: res.roomId,
        roomName: res.roomName,
        topic: res.topic,
        mode: res.mode,
        waited: res.waited,
        toolAllowlist: [...res.toolAllowlist],
        perspectives: res.perspectives.map(p => ({
          seatId: p.seatId,
          angle: p.angle,
          childSessionId: p.childSessionId,
          subagentName: p.subagentName,
          status: p.status,
          ...(p.stopReason === undefined ? {} : { stopReason: p.stopReason }),
          ...(p.conclusion === undefined ? {} : { conclusion: p.conclusion }),
          ...(p.diagnostic === undefined ? {} : { diagnostic: p.diagnostic }),
        })),
      }
    },
  }
}

export function createHiveSeatApproveTool(service: BunnyHiveService): ToolDefinitionLike {
  return {
    name: 'hive_seat_approve',
    description: 'Approve ("allow-once") or deny ("deny") a pending child seat approval ticket raised by the Hive unified approval relay, unblocking the suspended child tool execution.',
    host: 'independent',
    parameters: {
      type: 'object',
      properties: {
        ticket_id: {
          type: 'string',
          description: 'Identifier of the pending approval ticket (from Lead notification or hive_room_status).',
        },
        decision: {
          type: 'string',
          enum: ['allow-once', 'deny'],
          description: 'Approval decision: "allow-once" permits the suspended tool call; "deny" rejects it.',
        },
        reason: {
          type: 'string',
          description: 'Optional explanation recorded on the approval ticket and returned to the child on deny.',
        },
      },
      required: ['ticket_id', 'decision'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ticketId: { type: 'string' },
          roomId: { type: 'string' },
          seatId: { type: 'string' },
          childSessionId: { type: 'string' },
          toolName: { type: 'string' },
          decision: { type: 'string', enum: ['allow-once', 'deny'] },
          status: { type: 'string', enum: ['approved', 'denied'] },
          resolvedAt: { type: 'integer' },
          reason: { type: 'string' },
        },
        required: ['ticketId', 'roomId', 'seatId', 'childSessionId', 'toolName', 'decision', 'status', 'resolvedAt'],
      },
      render: renderJson,
    },
    async execute(args): Promise<JsonObject> {
      if (args === null || typeof args !== 'object') {
        throw new Error('hive_seat_approve requires an arguments object')
      }
      const input = args as Record<string, unknown>
      if (typeof input.ticket_id !== 'string' || input.ticket_id.trim().length === 0) {
        throw new Error('hive_seat_approve requires a non-empty string "ticket_id"')
      }
      if (input.decision !== 'allow-once' && input.decision !== 'deny') {
        throw new Error('hive_seat_approve requires "decision" to be "allow-once" or "deny"')
      }
      if (input.reason !== undefined && typeof input.reason !== 'string') {
        throw new Error('hive_seat_approve "reason" must be a string when provided')
      }

      const res = await service.resolveApproval({
        ticket_id: input.ticket_id.trim(),
        decision: input.decision as ApprovalDecision,
        ...(input.reason === undefined ? {} : { reason: input.reason }),
      })

      return {
        ticketId: res.ticketId,
        roomId: res.roomId,
        seatId: res.seatId,
        childSessionId: res.childSessionId,
        toolName: res.toolName,
        decision: res.decision,
        status: res.status,
        resolvedAt: res.resolvedAt,
        ...(res.reason === undefined ? {} : { reason: res.reason }),
      }
    },
  }
}

export function createHiveRoomStatusTool(service: BunnyHiveService): ToolDefinitionLike {
  return {
    name: 'hive_room_status',
    description: 'Inspect active and persisted Agent Hive rooms, per-seat session bindings, and pending child approval tickets.',
    host: 'independent',
    isConcurrencySafe: () => true,
    parameters: {
      type: 'object',
      properties: {
        room_id: {
          type: 'string',
          description: 'Optional Hive room ID to inspect specifically. Omit to list all rooms.',
        },
        include_resolved_approvals: {
          type: 'boolean',
          description: 'When true, include already approved/denied/timed_out/cancelled tickets in each room.',
        },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          roomCount: { type: 'integer' },
          pendingApprovalCount: { type: 'integer' },
          rooms: { type: 'array', items: { type: 'object' } },
          pendingApprovals: { type: 'array', items: { type: 'object' } },
        },
        required: ['roomCount', 'pendingApprovalCount', 'rooms', 'pendingApprovals'],
      },
      render: renderJson,
    },
    async execute(args): Promise<JsonObject> {
      const input = (args !== null && typeof args === 'object' ? args : {}) as Record<string, unknown>
      const roomId = typeof input.room_id === 'string' && input.room_id.trim().length > 0
        ? input.room_id.trim()
        : undefined
      const includeResolved = input.include_resolved_approvals === true

      const rooms = roomId !== undefined
        ? (service.getRoom(roomId) ? [service.getRoom(roomId)!] : [])
        : service.listRooms()
      const pendingApprovals = service.listPendingApprovals(roomId)

      return {
        roomCount: rooms.length,
        pendingApprovalCount: pendingApprovals.length,
        rooms: rooms.map(room => serializeRoom(room, includeResolved)),
        pendingApprovals: pendingApprovals.map(serializeTicket),
      }
    },
  }
}
