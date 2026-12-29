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

import { formatSeatModelId } from './synthesis.js'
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
  ThinkIndependentlyResponse,
  ThinkPerspectiveInput,
  ToolDefinitionLike,
} from './types.js'

function renderJson(_args: unknown, value: JsonValue): ContentBlock[] {
  return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
}

function renderThinkIndependently(_args: unknown, value: JsonValue): ContentBlock[] {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return renderJson(_args, value)
  }
  const res = value as unknown as Partial<ThinkIndependentlyResponse>
  const meta = res.synthesisMeta
  const matrix = res.synthesisMatrix
  const perspectives = Array.isArray(res.perspectives) ? res.perspectives : []
  const lines: string[] = []

  lines.push(`[Hive think-independently] Room "${res.roomName ?? ''}" (${res.roomId ?? ''})`)
  if (typeof res.topic === 'string' && res.topic.length > 0) {
    lines.push(`Topic: ${res.topic}`)
  }

  const totalSeats = meta?.totalSeats ?? perspectives.length
  const completedSeats = meta?.completedSeats ?? 0
  const taintedSeats = meta?.taintedSeats ?? 0
  const distinctModels = Array.isArray(meta?.distinctModels)
    ? meta.distinctModels
    : Array.isArray(matrix?.modelDiversity)
      ? matrix.modelDiversity
      : []

  const statusParts = [
    `Seats: ${completedSeats}/${totalSeats} completed`,
    ...(res.waited === false ? ['async (wait: false)'] : []),
    ...(taintedSeats > 0 ? [`${taintedSeats} tainted`] : []),
    ...(distinctModels.length > 0 ? [`Models (${distinctModels.length}): ${distinctModels.join(', ')}`] : []),
  ]
  lines.push(statusParts.join(' | '))

  if (matrix) {
    lines.push('')
    lines.push('## Synthesis Matrix')
    if (matrix.hasDivergentStances) {
      lines.push('Status: DIVERGENT STANCES DETECTED — weigh all positions before deciding.')
    } else if (matrix.consensusPoints.length > 0) {
      lines.push('Status: CONSENSUS — seats are aligned.')
    } else {
      lines.push('Status: NO MULTI-SEAT CONSENSUS OR DIVERGENCE YET.')
    }

    if (matrix.consensusPoints.length > 0) {
      lines.push('Consensus:')
      for (const point of matrix.consensusPoints) {
        lines.push(`  - ${point}`)
      }
    }

    if (matrix.disagreementPoints.length > 0) {
      lines.push('Disagreements:')
      for (const disagreement of matrix.disagreementPoints) {
        lines.push(`  - [${disagreement.dimension}]`)
        for (const pos of disagreement.positions) {
          const conf = pos.confidence === undefined ? '' : ` (confidence: ${String(pos.confidence)})`
          lines.push(`      • ${pos.seatId}: ${pos.stance}${conf}`)
        }
      }
    }

    if (matrix.highConfidenceFindings.length > 0) {
      lines.push('High-Confidence Findings:')
      for (const finding of matrix.highConfidenceFindings) {
        const evidenceSuffix = finding.keyEvidence.length > 0
          ? ` | Evidence: ${finding.keyEvidence.join('; ')}`
          : ''
        lines.push(`  - ${finding.seatId} (confidence: ${String(finding.confidence)}): ${finding.stance}${evidenceSuffix}`)
      }
    }

    if (matrix.combinedRisks.length > 0) {
      lines.push('Combined Risks:')
      for (const risk of matrix.combinedRisks) {
        lines.push(`  - ${risk}`)
      }
    }
  }

  if (perspectives.length > 0) {
    lines.push('')
    lines.push('## Perspectives')
    for (const p of perspectives) {
      const modelLabel = formatSeatModelId(p.provider, p.model)
      const tags = [
        p.status,
        ...(modelLabel ? [`model=${modelLabel}`] : []),
        ...(p.tainted ? ['TAINTED'] : []),
      ].join(', ')
      const body = p.conclusion && p.conclusion.length > 0
        ? p.conclusion
        : p.diagnostic && p.diagnostic.length > 0
          ? `[diagnostic] ${p.diagnostic}`
          : '(no output)'
      lines.push(`- ${p.seatId} [angle: ${p.angle}] (${tags}): ${body}`)
    }
  }

  return [{ type: 'text', text: lines.join('\n') }]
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
    ...(seat.provider === undefined ? {} : { provider: seat.provider }),
    ...(seat.model === undefined ? {} : { model: seat.model }),
    status: seat.status,
    writeScopes: [...seat.writeScopes],
    approvalRequiredTools: [...seat.approvalRequiredTools],
    ...(seat.allowUnsandboxedShell === undefined ? {} : { allowUnsandboxedShell: seat.allowUnsandboxedShell }),
    ...(seat.angle === undefined ? {} : { angle: seat.angle }),
    ...(seat.allowedTools === undefined ? {} : { allowedTools: [...seat.allowedTools] }),
    ...(seat.teamTaskId === undefined ? {} : { teamTaskId: seat.teamTaskId }),
    ...(seat.stopReason === undefined ? {} : { stopReason: seat.stopReason }),
    ...(seat.outputText === undefined ? {} : { outputText: seat.outputText }),
    ...(seat.diagnostic === undefined ? {} : { diagnostic: seat.diagnostic }),
    ...(seat.tainted === undefined ? {} : { tainted: seat.tainted }),
    ...(seat.taintSources === undefined ? {} : { taintSources: [...seat.taintSources] }),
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

function readOptionalRouteField(raw: unknown, fieldName: string): string | undefined {
  if (raw === undefined) return undefined
  if (typeof raw !== 'string') {
    throw new Error(`"${fieldName}" must be a string when provided`)
  }
  const trimmed = raw.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

export function createHiveSplitWorkTool(service: BunnyHiveService): ToolDefinitionLike {
  return {
    name: 'hive_split_work',
    description: 'Create a split-work Agent Hive room that spawns parallel child seats with disjoint write scopes, per-seat tool restrictions, optional per-seat provider/model routing, sandbox writable roots, optional Agent Teams task tracking, and unified child approval relay.',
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
              provider: {
                type: 'string',
                description: 'Optional LLM provider route override for this seat. Inherits the Lead agent provider when omitted.',
              },
              model: {
                type: 'string',
                description: 'Optional LLM model identifier override for this seat. Inherits the Lead agent model when omitted.',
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
              allow_unsandboxed_shell: {
                type: 'boolean',
                description: 'When true on a seat with write_scopes, permits shell tools (e.g. bash) and automatically routes them through the unified approval relay (default: false; shell tools are blocked on write-scoped seats).',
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
                provider: { type: 'string' },
                model: { type: 'string' },
                status: { type: 'string' },
                writeScopes: { type: 'array', items: { type: 'string' } },
                allowedTools: { type: 'array', items: { type: 'string' } },
                allowUnsandboxedShell: { type: 'boolean' },
                teamTaskId: { type: 'string' },
                stopReason: { type: 'string' },
                outputText: { type: 'string' },
                diagnostic: { type: 'string' },
                tainted: { type: 'boolean' },
                taintSources: { type: 'array', items: { type: 'string' } },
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
        if (rec.allow_unsandboxed_shell !== undefined && typeof rec.allow_unsandboxed_shell !== 'boolean') {
          throw new Error(`seats[${idx}].allow_unsandboxed_shell must be a boolean when provided`)
        }
        const provider = readOptionalRouteField(rec.provider, `seats[${idx}].provider`)
        const model = readOptionalRouteField(rec.model, `seats[${idx}].model`)
        const allowed_tools = readStringArrayField(rec.allowed_tools, `seats[${idx}].allowed_tools`)
        const write_scopes = readStringArrayField(rec.write_scopes, `seats[${idx}].write_scopes`)
        const approval_required_tools = readStringArrayField(
          rec.approval_required_tools,
          `seats[${idx}].approval_required_tools`,
        )
        return {
          seat_id: rec.seat_id.trim(),
          prompt: rec.prompt,
          ...(provider === undefined ? {} : { provider }),
          ...(model === undefined ? {} : { model }),
          ...(allowed_tools === undefined ? {} : { allowed_tools }),
          ...(write_scopes === undefined ? {} : { write_scopes }),
          ...(approval_required_tools === undefined ? {} : { approval_required_tools }),
          ...(rec.allow_unsandboxed_shell === undefined ? {} : { allow_unsandboxed_shell: rec.allow_unsandboxed_shell }),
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
          ...(seat.provider === undefined ? {} : { provider: seat.provider }),
          ...(seat.model === undefined ? {} : { model: seat.model }),
          status: seat.status,
          writeScopes: [...seat.writeScopes],
          ...(seat.allowedTools === undefined ? {} : { allowedTools: [...seat.allowedTools] }),
          ...(seat.allowUnsandboxedShell === undefined ? {} : { allowUnsandboxedShell: seat.allowUnsandboxedShell }),
          ...(seat.teamTaskId === undefined ? {} : { teamTaskId: seat.teamTaskId }),
          ...(seat.stopReason === undefined ? {} : { stopReason: seat.stopReason }),
          ...(seat.outputText === undefined ? {} : { outputText: seat.outputText }),
          ...(seat.diagnostic === undefined ? {} : { diagnostic: seat.diagnostic }),
          ...(seat.tainted === undefined ? {} : { tainted: seat.tainted }),
          ...(seat.taintSources === undefined ? {} : { taintSources: [...seat.taintSources] }),
        })),
      }
    },
  }
}

export function createHiveThinkIndependentlyTool(service: BunnyHiveService): ToolDefinitionLike {
  return {
    name: 'hive_think_independently',
    description: 'Create a think-independently Agent Hive room that spawns isolated read-only seats with zero shared history, strict read-only tools, optional heterogeneous provider/model routing, and a structured consensus/disagreement synthesis matrix for Lead decision-making.',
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
              provider: {
                type: 'string',
                description: 'Optional LLM provider route override for heterogeneous blind review. Inherits the Lead agent provider when omitted.',
              },
              model: {
                type: 'string',
                description: 'Optional LLM model identifier override for heterogeneous blind review. Inherits the Lead agent model when omitted.',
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
                provider: { type: 'string' },
                model: { type: 'string' },
                status: { type: 'string' },
                stopReason: { type: 'string' },
                conclusion: { type: 'string' },
                structured: {
                  type: 'object',
                  properties: {
                    stance: { type: 'string' },
                    confidence: { oneOf: [{ type: 'number' }, { type: 'string' }] },
                    keyEvidence: { type: 'array', items: { type: 'string' } },
                    risks: { type: 'array', items: { type: 'string' } },
                  },
                },
                diagnostic: { type: 'string' },
                tainted: { type: 'boolean' },
                taintSources: { type: 'array', items: { type: 'string' } },
              },
              required: ['seatId', 'angle', 'childSessionId', 'subagentName', 'status'],
            },
          },
          synthesisMeta: {
            type: 'object',
            properties: {
              totalSeats: { type: 'integer' },
              completedSeats: { type: 'integer' },
              taintedSeats: { type: 'integer' },
              distinctModels: { type: 'array', items: { type: 'string' } },
            },
            required: ['totalSeats', 'completedSeats', 'taintedSeats', 'distinctModels'],
          },
          synthesisMatrix: {
            type: 'object',
            properties: {
              consensusPoints: { type: 'array', items: { type: 'string' } },
              disagreementPoints: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    dimension: { type: 'string' },
                    positions: {
                      type: 'array',
                      items: {
                        type: 'object',
                        properties: {
                          seatId: { type: 'string' },
                          stance: { type: 'string' },
                          confidence: { oneOf: [{ type: 'number' }, { type: 'string' }] },
                        },
                        required: ['seatId', 'stance'],
                      },
                    },
                  },
                  required: ['dimension', 'positions'],
                },
              },
              highConfidenceFindings: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    seatId: { type: 'string' },
                    stance: { type: 'string' },
                    keyEvidence: { type: 'array', items: { type: 'string' } },
                    confidence: { oneOf: [{ type: 'number' }, { type: 'string' }] },
                  },
                  required: ['seatId', 'stance', 'keyEvidence', 'confidence'],
                },
              },
              combinedRisks: { type: 'array', items: { type: 'string' } },
              modelDiversity: { type: 'array', items: { type: 'string' } },
              hasDivergentStances: { type: 'boolean' },
            },
            required: [
              'consensusPoints',
              'disagreementPoints',
              'highConfidenceFindings',
              'combinedRisks',
              'modelDiversity',
              'hasDivergentStances',
            ],
          },
        },
        required: [
          'roomId',
          'roomName',
          'topic',
          'mode',
          'waited',
          'toolAllowlist',
          'perspectives',
          'synthesisMeta',
          'synthesisMatrix',
        ],
      },
      render: renderThinkIndependently,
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
        const provider = readOptionalRouteField(rec.provider, `perspectives[${idx}].provider`)
        const model = readOptionalRouteField(rec.model, `perspectives[${idx}].model`)
        return {
          seat_id: rec.seat_id.trim(),
          angle: rec.angle.trim(),
          ...(rec.prompt === undefined ? {} : { prompt: rec.prompt }),
          ...(provider === undefined ? {} : { provider }),
          ...(model === undefined ? {} : { model }),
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
          ...(p.provider === undefined ? {} : { provider: p.provider }),
          ...(p.model === undefined ? {} : { model: p.model }),
          status: p.status,
          ...(p.stopReason === undefined ? {} : { stopReason: p.stopReason }),
          ...(p.conclusion === undefined ? {} : { conclusion: p.conclusion }),
          ...(p.structured === undefined
            ? {}
            : {
              structured: {
                ...(p.structured.stance === undefined ? {} : { stance: p.structured.stance }),
                ...(p.structured.confidence === undefined ? {} : { confidence: p.structured.confidence }),
                ...(p.structured.keyEvidence === undefined ? {} : { keyEvidence: [...p.structured.keyEvidence] }),
                ...(p.structured.risks === undefined ? {} : { risks: [...p.structured.risks] }),
              },
            }),
          ...(p.diagnostic === undefined ? {} : { diagnostic: p.diagnostic }),
          ...(p.tainted === undefined ? {} : { tainted: p.tainted }),
          ...(p.taintSources === undefined ? {} : { taintSources: [...p.taintSources] }),
        })),
        synthesisMeta: {
          totalSeats: res.synthesisMeta.totalSeats,
          completedSeats: res.synthesisMeta.completedSeats,
          taintedSeats: res.synthesisMeta.taintedSeats,
          distinctModels: [...res.synthesisMeta.distinctModels],
        },
        synthesisMatrix: {
          consensusPoints: [...res.synthesisMatrix.consensusPoints],
          disagreementPoints: res.synthesisMatrix.disagreementPoints.map(point => ({
            dimension: point.dimension,
            positions: point.positions.map(pos => ({
              seatId: pos.seatId,
              stance: pos.stance,
              ...(pos.confidence === undefined ? {} : { confidence: pos.confidence }),
            })),
          })),
          highConfidenceFindings: res.synthesisMatrix.highConfidenceFindings.map(finding => ({
            seatId: finding.seatId,
            stance: finding.stance,
            keyEvidence: [...finding.keyEvidence],
            confidence: finding.confidence,
          })),
          combinedRisks: [...res.synthesisMatrix.combinedRisks],
          modelDiversity: [...res.synthesisMatrix.modelDiversity],
          hasDivergentStances: res.synthesisMatrix.hasDivergentStances,
        },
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
