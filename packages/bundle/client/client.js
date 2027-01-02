// @dsh-bunny/bundle — browser half (client plugin bundle).
//
// Loaded by dsh-client-modules at /plugins/@dsh-bunny/bundle/client.js and
// executed through the vendored cordis Loader's lazy-CJS module table
// (window.__ModuleLoader__.load). The factory body is plain CJS; require() is
// resolved against the shell's module table, requiring only 'react'.
//
// Registers three DSH UI surfaces (verified on both DSH 0.3 and DSH 0.4):
// 1. `conversation.session.panel.section` (id: 'bunny-dashboard', order: 150)
//    Live per-session operator dashboard backed by Host slash commands via
//    `remote.commands.execute` and a shared visibility-aware per-session store,
//    mounted with an idempotent dual-key guard for both `remote:commands`
//    (DSH 0.4) and `remote.commands` (DSH 0.3).
// 2. `plugins.bundle.config` (key: '@dsh-bunny/bundle')
//    Bundle overview card on the Plugins page summarizing the 6 core plugins,
//    the `bunny-dashboard` Host bridge, and all 9 operator slash commands.
// 3. Optional `sessionPanelActivities` (`id: 'bunny-alerts'`, `order: 155`) +
//    `conversation.session.panel.activity.icon` (`key: 'bunny-alerts'`) for
//    native DSH Session Island live attention/running badges.
window.__ModuleLoader__.load({
	id: '@dsh-bunny/bundle',
	factory: (require) => {
		var module = { exports: {} }
		var exports = module.exports
		Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

		const react = require('react')
		const h = react.createElement
		const useState = react.useState
		const useEffect = react.useEffect
		const useCallback = typeof react.useCallback === 'function' ? react.useCallback : (fn) => fn
		const useRef = typeof react.useRef === 'function' ? react.useRef : (initial) => ({ current: initial })

		/** Locale namespace shared by the dictionaries and slot registrations. */
		const NS = 'bunny-dashboard'
		const BUNDLE_ID = '@dsh-bunny/bundle'
		const DEFAULT_POLL_INTERVAL_MS = 10000
		const DEFAULT_IDLE_POLL_INTERVAL_MS = 30000
		const VALID_RECONCILE_RESOLUTIONS = new Set(['committed', 'failed', 'reset'])
		const VALID_APPROVAL_DECISIONS = new Set(['approve', 'reject'])
		const NORMALIZED_SNAPSHOT_SYM = Symbol('bunny.normalizedSnapshot')
		const EMPTY_ISLAND_ITEMS = Object.freeze([])

		/** Bilingual dictionaries kept inline so views render without a locale round trip. */
		const zh = {
			panelTitle: 'Bunny 控制台',
			islandTitle: 'Bunny 告警与蜂巢',
			islandMcpChanged: 'MCP 指纹变更',
			islandMcpSuspect: 'MCP 可疑工具',
			islandOutbound: '待对账外发回执',
			islandMemory: '待审隔离记忆',
			islandHiveTicket: '蜂巢席位待审批',
			islandHiveRoom: '蜂巢房间运行中',
			bundleTitle: 'Bunny 智能体套件',
			bundleSummary: '包含 6 个核心插件与实时会话控制台桥接，兼容 DSH 0.3 与 0.4。',
			bundleSubtitle: '统一管理工作账本、安全防线、个人记忆、多席蜂巢与主动心跳。',
			compatBadge: 'DSH 0.3 + 0.4 兼容',
			pluginsHeading: '内置模块（6 核心插件 + 控制台桥接）',
			commandsHeading: '操作员斜杠命令速查',
			commandCol: '命令',
			usageCol: '用途',
			howToOpenTitle: '如何打开实时会话控制台',
			howToOpenBody: '在任意对话右上角打开「会话面板（Session Panel）」，即可在「Bunny 控制台」分区查看当前会话实时状态并执行一键审批、对账、记忆清理与心跳检查。',
			pluginStateDesc: '工作账本、上下文软压缩、产物外置与个人记忆库',
			pluginGuardDesc: 'Lethal Trifecta 污点追踪、MCP 防篡改与外发幂等回执',
			pluginStewardDesc: '收件箱/发件箱分级治理与会话级工具授权',
			pluginVerifierDesc: '独立代码校验门禁与静默返工闭环',
			pluginHiveDesc: '多席协作蜂巢房间、模型路由与写域隔离',
			pluginHeartbeatDesc: '静默时段感知、打扰预算与待办摘要巡检',
			pluginDashboardDesc: 'Host 命令桥接与桌面/Web 实时控制台',
			cmdStatusDesc: '查看当前会话完整快照（加 --json 输出结构化数据）',
			cmdApproveMcpDesc: '批准已变更或可疑的 MCP 工具指纹变更',
			cmdApproveMemoryDesc: '批准或拒绝隔离区中的待审记忆记录',
			cmdReconcileDesc: '手动对账未知/挂起的外发操作回执（committed/failed/reset）',
			cmdHeartbeatDesc: '立即触发心跳巡检（check，支持 --force）或刷新待发摘要（flush，支持 --peek）',
			cmdApproveSeatDesc: '批准或拒绝蜂巢子席位挂起的工具调用审批单',
			cmdMemoryPruneDesc: '清理已过期或超出容量上限的个人记忆（支持 --dry-run 预览）',
			cmdVerifyDesc: '手动触发会话验证或查看验证诊断详情与证据路径',
			cmdHiveCancelDesc: '取消活跃蜂巢房间及其运行中的子席位',
			refresh: '刷新状态',
			loading: '正在读取 Bunny 状态…',
			emptySnapshot: '暂无会话状态快照，可点击刷新重试。',
			retry: '重新读取',
			dismiss: '关闭提示',
			tabOverview: '概览',
			tabSecurity: '安全',
			tabMemory: '记忆',
			tabHive: '蜂巢/心跳',
			badgeVerifiedPassed: '已验证',
			badgeVerifiedFailed: '验证失败',
			badgeVerifiedUnverified: '未验证',
			badgeClean: '安全',
			badgeTainted: '污点',
			badgeTrifecta: '致命三角',
			badgeRev: '修订',
			badgeBudget: '预算',
			sectionLedger: '工作账本',
			sectionSteward: '管家策略',
			sectionPlugins: '活跃插件',
			sectionTaint: '污点状态',
			sectionMcp: 'MCP 工具信任',
			sectionOutbound: '外发回执对账',
			sectionMemoryCounts: '活跃记忆统计',
			sectionQuarantined: '隔离区待审记忆',
			sectionMemoryMaint: '记忆维护',
			memoryMaintHint: '按过期时间与容量上限预览或清理历史记忆记录。',
			sectionHive: '蜂巢协作房间',
			sectionHiveApprovals: '待审批席位请求',
			sectionHeartbeat: '主动心跳巡检',
			noGoal: '尚未设定当前目标',
			stepsProgress: '步骤进度',
			blockersLabel: '阻塞项',
			evidenceLabel: '证据',
			artifactsLabel: '外置产物',
			verifiedAtLabel: '已验修订',
			verificationDetailsLabel: '验证详情',
			evidencePathsLabel: '证据路径',
			verifyNowBtn: '立即验证',
			cancelRoomBtn: '取消房间',
			lastCheckLabel: '上次巡检',
			lastCheckNever: '尚未巡检',
			warningsLabel: '诊断告警',
			inboxPolicyLabel: '收件箱策略',
			outboxLevelLabel: '发件箱级别',
			alwaysOnLabel: '常驻守护',
			approvedToolsLabel: '会话授权工具',
			enabledYes: '已启用',
			enabledNo: '已停用',
			yesLabel: '是',
			noLabel: '否',
			untrustedInputLabel: '外部不可信输入',
			privateDataLabel: '私有敏感数据',
			taintSourcesLabel: '污点来源',
			noTaintSources: '无污点来源',
			pinnedCountLabel: '已固定工具',
			changedState: '已变更',
			suspectState: '可疑',
			approveBtn: '批准',
			rejectBtn: '拒绝',
			approvingBtn: '处理中…',
			noMcpAlerts: '所有 MCP 工具指纹均正常。',
			pendingCountLabel: '待处理',
			unknownCountLabel: '状态未知',
			committedBtn: '标记已提交',
			failedBtn: '失败',
			resetBtn: '重置',
			noOutboundAlerts: '无待对账的外发回执。',
			factsLabel: '事实档案',
			episodesLabel: '情景记忆',
			proceduresLabel: '过程经验',
			noQuarantined: '隔离区为空，无待审批记忆。',
			prunePreviewBtn: '预览清理',
			cleanExpiredBtn: '清理过期',
			roomsCountLabel: '活跃/总房间',
			pendingApprovalsLabel: '待审批',
			noHiveRooms: '当前会话无活跃蜂巢房间。',
			quietHoursActive: '静默时段中',
			quietHoursInactive: '非静默时段',
			checkBtn: '立即巡检',
			flushBtn: '刷新摘要',
			noPendingDigests: '暂无待推送的心跳摘要。',
			pluginUnavailable: '该模块未在当前会话启用。',
			actionSuccess: '操作已完成。',
			commandFailed: '命令执行失败',
			commandUnavailable: 'Host 未注册对应的 Bunny 命令',
			malformedSnapshot: '状态快照 JSON 格式无效',
		}

		const en = {
			panelTitle: 'Bunny Dashboard',
			islandTitle: 'Bunny Alerts & Hive',
			islandMcpChanged: 'MCP fingerprint changed',
			islandMcpSuspect: 'Suspect MCP tool',
			islandOutbound: 'Outbound receipt needs reconciliation',
			islandMemory: 'Quarantined memory awaiting review',
			islandHiveTicket: 'Hive seat awaiting approval',
			islandHiveRoom: 'Hive room active',
			bundleTitle: 'Bunny Agent Suite',
			bundleSummary: '6 core plugins + live session dashboard bridge, compatible with DSH 0.3 & 0.4.',
			bundleSubtitle: 'Unified workspace ledger, security guard, personal memory, multi-seat hive, and proactive heartbeat.',
			compatBadge: 'DSH 0.3 + 0.4 Compatible',
			pluginsHeading: 'Included Modules (6 Core Plugins + Dashboard Bridge)',
			commandsHeading: 'Operator Slash Commands',
			commandCol: 'Command',
			usageCol: 'Purpose',
			howToOpenTitle: 'Open the Live Session Dashboard',
			howToOpenBody: 'Open the Session Panel in any conversation to inspect live per-session state under Bunny Dashboard and trigger one-click approvals, reconciliation, memory pruning, and heartbeat checks.',
			pluginStateDesc: 'Work ledger, soft context compaction, artifact offloading, and personal memory',
			pluginGuardDesc: 'Lethal Trifecta taint tracking, MCP rug-pull defense, and outbound idempotency',
			pluginStewardDesc: 'Inbox/outbox trust tiers and session-scoped tool approvals',
			pluginVerifierDesc: 'Independent verification gate and silent rework loop',
			pluginHiveDesc: 'Multi-seat collaboration rooms, model routing, and write-scope isolation',
			pluginHeartbeatDesc: 'Quiet-hours awareness, interruption budget, and digest checks',
			pluginDashboardDesc: 'Host command bridge and Desktop/Web live dashboard',
			cmdStatusDesc: 'Inspect full session snapshot (add --json for structured output)',
			cmdApproveMcpDesc: 'Approve a changed or suspect MCP tool fingerprint',
			cmdApproveMemoryDesc: 'Approve or reject a quarantined personal memory record',
			cmdReconcileDesc: 'Reconcile an unknown/pending outbound receipt (committed/failed/reset)',
			cmdHeartbeatDesc: 'Run an immediate heartbeat check (--force) or flush/peek pending digests (--peek)',
			cmdApproveSeatDesc: 'Approve or reject a pending Hive child-seat tool approval ticket',
			cmdMemoryPruneDesc: 'Prune expired or over-capacity personal memories (supports --dry-run)',
			cmdVerifyDesc: 'Trigger manual session verification or inspect verification diagnostics',
			cmdHiveCancelDesc: 'Cancel an active Hive room and its running child seats',
			refresh: 'Refresh status',
			loading: 'Loading Bunny status…',
			emptySnapshot: 'No session snapshot yet. Click refresh to retry.',
			retry: 'Retry',
			dismiss: 'Dismiss',
			tabOverview: 'Overview',
			tabSecurity: 'Security',
			tabMemory: 'Memory',
			tabHive: 'Hive & Heartbeat',
			badgeVerifiedPassed: 'Passed',
			badgeVerifiedFailed: 'Failed',
			badgeVerifiedUnverified: 'Unverified',
			badgeClean: 'CLEAN',
			badgeTainted: 'TAINTED',
			badgeTrifecta: 'TRIFECTA',
			badgeRev: 'rev',
			badgeBudget: 'budget',
			sectionLedger: 'Work Ledger',
			sectionSteward: 'Steward Policy',
			sectionPlugins: 'Active Plugins',
			sectionTaint: 'Taint State',
			sectionMcp: 'MCP Tool Trust',
			sectionOutbound: 'Outbound Receipts',
			sectionMemoryCounts: 'Active Memory',
			sectionQuarantined: 'Quarantined Memories',
			sectionMemoryMaint: 'Memory Maintenance',
			memoryMaintHint: 'Preview or clean expired and over-capacity personal memory records.',
			sectionHive: 'Hive Rooms',
			sectionHiveApprovals: 'Pending Seat Approvals',
			sectionHeartbeat: 'Heartbeat',
			noGoal: 'No active goal recorded',
			stepsProgress: 'Steps',
			blockersLabel: 'Blockers',
			evidenceLabel: 'Evidence',
			artifactsLabel: 'Offloaded',
			verifiedAtLabel: 'Verified rev',
			verificationDetailsLabel: 'Verification details',
			evidencePathsLabel: 'Evidence paths',
			verifyNowBtn: 'Verify Now',
			cancelRoomBtn: 'Cancel Room',
			lastCheckLabel: 'Last check',
			lastCheckNever: 'Never',
			warningsLabel: 'Diagnostics warnings',
			inboxPolicyLabel: 'Inbox policy',
			outboxLevelLabel: 'Outbox default',
			alwaysOnLabel: 'Always on',
			approvedToolsLabel: 'Approved tools',
			enabledYes: 'Enabled',
			enabledNo: 'Disabled',
			yesLabel: 'Yes',
			noLabel: 'No',
			untrustedInputLabel: 'Untrusted input',
			privateDataLabel: 'Private data',
			taintSourcesLabel: 'Taint sources',
			noTaintSources: 'No taint sources',
			pinnedCountLabel: 'Pinned tools',
			changedState: 'changed',
			suspectState: 'suspect',
			approveBtn: 'Approve',
			rejectBtn: 'Reject',
			approvingBtn: 'Working…',
			noMcpAlerts: 'All MCP tool fingerprints are clean.',
			pendingCountLabel: 'Pending',
			unknownCountLabel: 'Unknown',
			committedBtn: 'Committed',
			failedBtn: 'Failed',
			resetBtn: 'Reset',
			noOutboundAlerts: 'No outbound receipts need reconciliation.',
			factsLabel: 'Facts',
			episodesLabel: 'Episodes',
			proceduresLabel: 'Procedures',
			noQuarantined: 'No quarantined memories awaiting review.',
			prunePreviewBtn: 'Prune Preview',
			cleanExpiredBtn: 'Clean Expired',
			roomsCountLabel: 'Active / Total',
			pendingApprovalsLabel: 'Pending approvals',
			noHiveRooms: 'No active Hive rooms in this session.',
			quietHoursActive: 'Quiet hours',
			quietHoursInactive: 'Active hours',
			checkBtn: 'Check',
			flushBtn: 'Flush',
			noPendingDigests: 'No pending heartbeat digests.',
			pluginUnavailable: 'Module not mounted in this session.',
			actionSuccess: 'Action completed.',
			commandFailed: 'Command failed',
			commandUnavailable: 'Host has not registered this Bunny command',
			malformedSnapshot: 'Malformed dashboard snapshot JSON',
		}

		function sanitizeToken(value) {
			return String(value ?? '').replace(/[\r\n\t]+/g, ' ').trim()
		}

		/**
		 * Build a canonical Host slash command string for the operator bridge.
		 * Throws if a required argument is missing or invalid.
		 */
		function buildCommandLine(action, params) {
			const opts = params && typeof params === 'object' ? params : {}
			switch (action) {
				case 'status':
					return opts.json === false ? '/bunny-status' : '/bunny-status --json'
				case 'approve-mcp': {
					const toolName = sanitizeToken(opts.toolName)
					if (!toolName) throw new Error('toolName is required for /bunny-approve-mcp')
					const note = sanitizeToken(opts.note)
					return note ? `/bunny-approve-mcp ${toolName} ${note}` : `/bunny-approve-mcp ${toolName}`
				}
				case 'approve-memory': {
					const memoryId = sanitizeToken(opts.memoryId)
					if (!memoryId) throw new Error('memoryId is required for /bunny-approve-memory')
					if (opts.decision !== undefined && opts.decision !== null && opts.decision !== '') {
						const decision = sanitizeToken(opts.decision)
						if (!VALID_APPROVAL_DECISIONS.has(decision)) {
							throw new Error(`invalid memory decision: ${decision || '(empty)'}`)
						}
						return `/bunny-approve-memory ${memoryId} ${decision}`
					}
					return `/bunny-approve-memory ${memoryId}`
				}
				case 'reconcile': {
					const opKey = sanitizeToken(opts.opKey)
					if (!opKey) throw new Error('opKey is required for /bunny-reconcile')
					const resolution = sanitizeToken(opts.resolution)
					if (!VALID_RECONCILE_RESOLUTIONS.has(resolution)) {
						throw new Error(`invalid reconcile resolution: ${resolution || '(empty)'}`)
					}
					const note = sanitizeToken(opts.note)
					return note
						? `/bunny-reconcile ${opKey} ${resolution} ${note}`
						: `/bunny-reconcile ${opKey} ${resolution}`
				}
				case 'heartbeat-check':
					return opts.json === false ? '/bunny-heartbeat check' : '/bunny-heartbeat check --json'
				case 'heartbeat-flush':
					return opts.json === false ? '/bunny-heartbeat flush' : '/bunny-heartbeat flush --json'
				case 'approve-seat': {
					const ticketId = sanitizeToken(opts.ticketId)
					if (!ticketId) throw new Error('ticketId is required for /bunny-approve-seat')
					const reason = sanitizeToken(opts.reason)
					if (opts.decision !== undefined && opts.decision !== null && opts.decision !== '') {
						const decision = sanitizeToken(opts.decision)
						if (!VALID_APPROVAL_DECISIONS.has(decision)) {
							throw new Error(`invalid seat approval decision: ${decision || '(empty)'}`)
						}
						return reason
							? `/bunny-approve-seat ${ticketId} ${decision} ${reason}`
							: `/bunny-approve-seat ${ticketId} ${decision}`
					}
					return reason
						? `/bunny-approve-seat ${ticketId} approve ${reason}`
						: `/bunny-approve-seat ${ticketId}`
				}
				case 'memory-prune': {
					const parts = ['/bunny-memory-prune']
					if (opts.dryRun) parts.push('--dry-run')
					if (opts.scope !== undefined && opts.scope !== null && opts.scope !== '') {
						const scope = sanitizeToken(opts.scope)
						if (!scope || /\s/.test(scope)) {
							throw new Error('invalid scope for /bunny-memory-prune')
						}
						parts.push('--scope', scope)
					}
					if (opts.json === true) parts.push('--json')
					return parts.join(' ')
				}
				case 'verify': {
					const parts = ['/bunny-verify']
					const sid = sanitizeToken(opts.sessionId)
					if (sid) parts.push(sid)
					if (opts.json === true) parts.push('--json')
					return parts.join(' ')
				}
				case 'hive-cancel': {
					const roomId = sanitizeToken(opts.roomId)
					if (!roomId) throw new Error('roomId is required for /bunny-hive-cancel')
					const parts = ['/bunny-hive-cancel', roomId]
					const reason = sanitizeToken(opts.reason)
					if (reason) parts.push(reason)
					if (opts.json === true) parts.push('--json')
					return parts.join(' ')
				}
				default:
					throw new Error(`unknown bunny dashboard command action: ${String(action)}`)
			}
		}

		function asNumber(value, fallback) {
			return typeof value === 'number' && Number.isFinite(value) ? value : fallback
		}

		function asString(value, fallback) {
			return typeof value === 'string' ? value : fallback
		}

		function asStringArray(value) {
			if (!Array.isArray(value)) return []
			return value.map((item) => (typeof item === 'string' ? item : String(item ?? ''))).filter(Boolean)
		}

		function normalizePlugins(raw) {
			if (Array.isArray(raw)) {
				const map = {}
				for (const entry of raw) {
					if (typeof entry === 'string') map[entry] = true
					else if (entry && typeof entry === 'object' && typeof entry.id === 'string') {
						map[entry.id] = entry.active !== false && entry.mounted !== false
					}
				}
				return map
			}
			if (raw && typeof raw === 'object') {
				const out = {}
				for (const [k, v] of Object.entries(raw)) out[k] = Boolean(v)
				return out
			}
			return {}
		}

		function normalizeLedger(raw) {
			if (!raw || typeof raw !== 'object') return null
			const planSteps = Array.isArray(raw.planSteps) ? raw.planSteps : []
			const completed = Array.isArray(raw.completed) ? raw.completed : []
			const blockers = asStringArray(raw.blockers)
			const evidencePaths = asStringArray(raw.evidencePaths).slice(0, 10)
			const evidenceCount = typeof raw.evidenceCount === 'number'
				? raw.evidenceCount
				: typeof raw.evidencePathsCount === 'number'
					? raw.evidencePathsCount
					: typeof raw.evidencePaths === 'number'
						? raw.evidencePaths
						: Array.isArray(raw.evidencePaths)
							? raw.evidencePaths.length
							: 0
			const rawVerifiedRev = typeof raw.verifiedAtRevision === 'number' ? raw.verifiedAtRevision : -1
			return {
				hasLedger: raw.hasLedger !== false,
				goal: typeof raw.goal === 'string' && raw.goal.trim() !== '' ? raw.goal : null,
				planSteps: planSteps.map((step, index) => {
					if (typeof step === 'string') return { id: String(index + 1), text: step, done: false }
					if (step && typeof step === 'object') {
						const text = asString(step.title || step.text || step.description || step.id, `Step ${index + 1}`)
						const done = step.status === 'done' || step.status === 'completed' || step.done === true
						return { id: asString(step.id, String(index + 1)), text, done }
					}
					return { id: String(index + 1), text: String(step), done: false }
				}),
				completed: asStringArray(completed),
				blockers,
				evidenceCount: asNumber(evidenceCount, 0),
				evidencePaths,
				verificationStatus: asString(raw.verificationStatus, 'unverified'),
				verificationDetails: typeof raw.verificationDetails === 'string' && raw.verificationDetails.trim() !== ''
					? raw.verificationDetails.trim()
					: null,
				mutationRevision: asNumber(raw.mutationRevision, 0),
				verifiedAtRevision: rawVerifiedRev >= 0 ? rawVerifiedRev : null,
				isVerificationCurrent: Boolean(raw.isVerificationCurrent),
				offloadedArtifactCount: asNumber(raw.offloadedArtifactCount, 0),
			}
		}

		function normalizeMemory(raw) {
			if (!raw || typeof raw !== 'object') return null
			const counts = raw.activeCounts && typeof raw.activeCounts === 'object'
				? raw.activeCounts
				: raw.active && typeof raw.active === 'object'
					? raw.active
					: raw
			const quarantinedRaw = Array.isArray(raw.quarantined)
				? raw.quarantined
				: Array.isArray(raw.quarantinedMemories)
					? raw.quarantinedMemories
					: []
			const quarantined = quarantinedRaw
				.filter((item) => item && typeof item === 'object')
				.map((item) => ({
					id: asString(item.id, ''),
					kind: asString(item.kind, 'episode'),
					scope: asString(item.scope, 'session'),
					summaryText: asString(item.summaryText || item.summary || item.content, ''),
					taintSources: asStringArray(item.taintSources),
					updatedAt: item.updatedAt ?? null,
				}))
				.filter((item) => item.id !== '')
			return {
				facts: asNumber(counts.facts ?? counts.profile, 0),
				episodes: asNumber(counts.episodes, 0),
				procedures: asNumber(counts.procedures, 0),
				quarantinedCount: asNumber(raw.quarantinedCount, quarantined.length),
				quarantined,
			}
		}

		function normalizeToolList(list, fallbackState) {
			if (!Array.isArray(list)) return []
			return list
				.map((entry) => {
					if (typeof entry === 'string') {
						return { toolName: entry, state: fallbackState, changedFields: [], poisoningIndicators: [] }
					}
					if (entry && typeof entry === 'object') {
						const toolName = asString(entry.toolName || entry.name || entry.id, '')
						if (!toolName) return null
						return {
							toolName,
							state: asString(entry.trustState || entry.state, fallbackState),
							changedFields: asStringArray(entry.changedFields),
							poisoningIndicators: asStringArray(entry.poisoningIndicators),
						}
					}
					return null
				})
				.filter(Boolean)
		}

		function normalizeGuard(raw) {
			if (!raw || typeof raw !== 'object') return null
			const taintRaw = raw.taint && typeof raw.taint === 'object' ? raw.taint : raw
			const mcpRaw = raw.mcpTrust && typeof raw.mcpTrust === 'object'
				? raw.mcpTrust
				: raw.mcp && typeof raw.mcp === 'object'
					? raw.mcp
					: {}
			const outRaw = raw.outbound && typeof raw.outbound === 'object'
				? raw.outbound
				: raw.outboundReceipts && typeof raw.outboundReceipts === 'object'
					? raw.outboundReceipts
					: {}
			const needsReconcileRaw = Array.isArray(outRaw.needsReconcile) ? outRaw.needsReconcile : []
			return {
				taint: {
					hasUntrustedInput: Boolean(taintRaw.hasUntrustedInput),
					hasPrivateData: Boolean(taintRaw.hasPrivateData),
					isLethalTrifectaActive: Boolean(taintRaw.isLethalTrifectaActive),
					taintSources: asStringArray(taintRaw.taintSources),
				},
				mcp: {
					pinnedCount: asNumber(mcpRaw.pinnedCount, 0),
					changedTools: normalizeToolList(mcpRaw.changedTools, 'changed'),
					suspectTools: normalizeToolList(mcpRaw.suspectTools, 'suspect'),
				},
				outbound: {
					pendingCount: asNumber(outRaw.pendingCount, 0),
					unknownCount: asNumber(outRaw.unknownCount, 0),
					needsReconcile: needsReconcileRaw
						.filter((item) => item && typeof item === 'object')
						.map((item) => ({
							opKey: asString(item.key || item.opKey || item.id, ''),
							toolName: asString(item.toolName || item.tool, ''),
							status: asString(item.status, 'unknown'),
							summary: asString(item.errorMessage || item.errorCode || item.summary || item.note, ''),
							updatedAt: item.updatedAt ?? null,
						}))
						.filter((item) => item.opKey !== ''),
				},
			}
		}

		function normalizeSteward(raw) {
			if (!raw || typeof raw !== 'object') return null
			return {
				inboxPolicy: asString(raw.inboxPolicy, 'guarded'),
				outboxDefaultLevel: asString(raw.outboxDefaultLevel, 'L1'),
				sessionApprovedTools: asStringArray(raw.sessionApprovedTools),
				alwaysOn: raw.alwaysOn !== false,
				strictLocked: Boolean(raw.strictLocked),
			}
		}

		function normalizeHive(raw) {
			if (!raw || typeof raw !== 'object') return null
			const roomsRaw = Array.isArray(raw.rooms) ? raw.rooms : []
			const rooms = roomsRaw
				.filter((room) => room && typeof room === 'object')
				.map((room, index) => {
					const seatsRaw = Array.isArray(room.seats) ? room.seats : []
					const active = typeof room.active === 'boolean'
						? room.active
						: room.status === 'active'
					const hasSeatStatuses = seatsRaw.some(
						(s) => s && typeof s === 'object' && typeof s.status === 'string',
					)
					const runningSeats = typeof room.runningSeats === 'number' && Number.isFinite(room.runningSeats)
						? room.runningSeats
						: hasSeatStatuses
							? seatsRaw.filter((s) => s && typeof s === 'object' && (s.status === 'running' || s.status === 'pending')).length
							: (active ? 1 : 0)
					return {
						id: asString(room.roomId || room.id, `room-${index + 1}`),
						name: asString(room.roomName || room.name || room.title || room.roomId || room.id, `Room ${index + 1}`),
						mode: asString(room.mode, 'split-work'),
						status: asString(room.status, active ? 'active' : 'idle'),
						active,
						runningSeats,
						pendingApprovals: asNumber(room.pendingApprovalCount ?? room.pendingApprovals, 0),
						seats: seatsRaw
							.map((seat, seatIdx) => {
								if (typeof seat === 'string') return { id: seat, role: seat, model: '' }
								if (seat && typeof seat === 'object') {
									const modelRaw = asString(seat.model || seat.modelId || seat.providerModel, '')
									const provider = asString(seat.provider, '')
									const model = modelRaw && provider && !modelRaw.includes('/')
										? `${provider}/${modelRaw}`
										: modelRaw
									return {
										id: asString(seat.seatId || seat.id || seat.name, `seat-${seatIdx + 1}`),
										role: asString(seat.subagentName || seat.role || seat.name || seat.seatId || seat.id, `seat-${seatIdx + 1}`),
										model,
									}
								}
								return null
							})
							.filter(Boolean),
					}
				})
			const pendingListRaw = Array.isArray(raw.pendingApprovalsList) ? raw.pendingApprovalsList : []
			const pendingApprovalsList = pendingListRaw
				.filter((item) => item && typeof item === 'object')
				.map((item) => ({
					ticketId: asString(item.ticketId || item.ticket_id || item.id, ''),
					roomId: asString(item.roomId || item.room_id, ''),
					roomName: asString(item.roomName || item.room_name || item.roomId || item.room_id, ''),
					seatId: asString(item.seatId || item.seat_id, ''),
					toolName: asString(item.toolName || item.tool_name || item.tool, ''),
					reason: asString(item.reason || item.requestReason || item.argumentsPreview, ''),
					requestedAt: typeof item.requestedAt === 'number' && Number.isFinite(item.requestedAt)
						? item.requestedAt
						: typeof item.createdAt === 'number' && Number.isFinite(item.createdAt)
							? item.createdAt
							: 0,
				}))
				.filter((item) => item.ticketId !== '')
			const activeCount = asNumber(
				raw.activeRooms ?? raw.activeCount ?? raw.activeRoomsCount,
				rooms.filter((r) => r.active).length,
			)
			const totalCount = asNumber(
				raw.totalRooms ?? raw.totalCount ?? raw.totalRoomsCount,
				rooms.length,
			)
			const pendingApprovals = asNumber(
				raw.pendingApprovalsCount ?? raw.pendingApprovals,
				pendingApprovalsList.length > 0
					? pendingApprovalsList.length
					: rooms.reduce((sum, r) => sum + r.pendingApprovals, 0),
			)
			return { activeCount, totalCount, pendingApprovals, pendingApprovalsList, rooms }
		}

		function normalizeHeartbeat(raw) {
			if (!raw || typeof raw !== 'object') return null
			const pendingRaw = Array.isArray(raw.pendingDigests) ? raw.pendingDigests : []
			const pendingDigests = pendingRaw
				.filter((item) => item && typeof item === 'object')
				.map((item, index) => ({
					id: asString(item.id || item.key, `digest-${index + 1}`),
					category: asString(item.category, 'general'),
					severity: asString(item.severity, 'normal'),
					title: asString(item.title || item.summary || item.message, ''),
					summary: asString(item.summary || item.detail || '', ''),
					occurrences: asNumber(item.occurrences, 1),
					createdAt: item.lastSeenAt ?? item.firstSeenAt ?? item.createdAt ?? null,
				}))
			return {
				enabled: raw.enabled !== false,
				quietHours: asString(raw.quietHours, ''),
				quietHoursActive: Boolean(raw.quietHoursActive),
				budgetRemaining: asNumber(raw.budgetRemaining, 0),
				maxInterruptionsPerHour: asNumber(raw.maxInterruptionsPerHour, 0),
				lastCheckAt: typeof raw.lastCheckAt === 'number' && Number.isFinite(raw.lastCheckAt) && raw.lastCheckAt > 0
					? raw.lastCheckAt
					: null,
				pendingDigestCount: asNumber(raw.pendingDigestCount, pendingDigests.length),
				pendingDigests,
			}
		}

		/**
		 * Parse and normalize a `BunnyDashboardSnapshot` from either a JSON string
		 * (returned by `/bunny-status --json`) or an already-parsed object.
		 * Returns `null` for invalid JSON or non-object payloads.
		 */
		function parseDashboardSnapshot(input) {
			if (input && typeof input === 'object' && input[NORMALIZED_SNAPSHOT_SYM] === true) {
				return input
			}
			let raw = input
			if (typeof input === 'string') {
				const trimmed = input.trim()
				if (!trimmed) return null
				try {
					raw = JSON.parse(trimmed)
				} catch {
					return null
				}
			}
			if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
			// Require at least version === 1 or one recognized top-level section so
			// arbitrary JSON objects (like `{}`) are not mistaken for a valid snapshot
			// unless they actually declare snapshot structure.
			const hasKnownField = raw.version !== undefined
				|| raw.sessionId !== undefined
				|| raw.ledger !== undefined
				|| raw.memory !== undefined
				|| raw.guard !== undefined
				|| raw.steward !== undefined
				|| raw.hive !== undefined
				|| raw.heartbeat !== undefined
				|| raw.plugins !== undefined
			if (!hasKnownField) return null

			const normalized = {
				version: asNumber(raw.version, 1),
				sessionId: asString(raw.sessionId, ''),
				generatedAt: raw.generatedAt ?? null,
				plugins: normalizePlugins(raw.plugins),
				ledger: normalizeLedger(raw.ledger),
				memory: normalizeMemory(raw.memory),
				guard: normalizeGuard(raw.guard),
				steward: normalizeSteward(raw.steward),
				hive: normalizeHive(raw.hive),
				heartbeat: normalizeHeartbeat(raw.heartbeat),
				warnings: asStringArray(raw.warnings),
			}
			Object.defineProperty(normalized, NORMALIZED_SNAPSHOT_SYM, {
				value: true,
				enumerable: false,
			})
			return normalized
		}

		/**
		 * Pure helper deriving DSH `SessionPanelActivityItem[]` for the native Session
		 * Island (`sessionPanelActivities`, id: `'bunny-alerts'`) from a raw or
		 * normalized `BunnyDashboardSnapshot`.
		 */
		function deriveSessionIslandItems(snapshotInput, translate) {
			const snap = parseDashboardSnapshot(snapshotInput)
			if (!snap) return EMPTY_ISLAND_ITEMS
			const tr = makeTranslate(translate)
			const items = []

			if (snap.guard && snap.guard.mcp) {
				const seenMcp = new Set()
				for (const tool of snap.guard.mcp.changedTools) {
					if (!tool || !tool.toolName || seenMcp.has(tool.toolName)) continue
					seenMcp.add(tool.toolName)
					items.push({
						id: `mcp:${tool.toolName}`,
						status: 'attention',
						text: `${tr('islandMcpChanged')}: ${tool.toolName}`,
					})
				}
				for (const tool of snap.guard.mcp.suspectTools) {
					if (!tool || !tool.toolName || seenMcp.has(tool.toolName)) continue
					seenMcp.add(tool.toolName)
					items.push({
						id: `mcp:${tool.toolName}`,
						status: 'attention',
						text: `${tr('islandMcpSuspect')}: ${tool.toolName}`,
					})
				}
			}

			if (snap.guard && snap.guard.outbound && Array.isArray(snap.guard.outbound.needsReconcile)) {
				for (const rcpt of snap.guard.outbound.needsReconcile) {
					if (!rcpt || !rcpt.opKey) continue
					const label = rcpt.toolName ? `${rcpt.toolName} (${rcpt.opKey})` : rcpt.opKey
					items.push({
						id: `rcpt:${rcpt.opKey}`,
						status: 'attention',
						text: `${tr('islandOutbound')}: ${label}`,
					})
				}
			}

			if (snap.memory && Array.isArray(snap.memory.quarantined)) {
				for (const mem of snap.memory.quarantined) {
					if (!mem || !mem.id) continue
					const summary = mem.summaryText
						? (mem.summaryText.length > 48 ? `${mem.summaryText.slice(0, 47)}…` : mem.summaryText)
						: mem.id
					items.push({
						id: `mem:${mem.id}`,
						status: 'attention',
						text: `${tr('islandMemory')}: ${summary}`,
					})
				}
			}

			if (snap.hive && Array.isArray(snap.hive.pendingApprovalsList)) {
				for (const ticket of snap.hive.pendingApprovalsList) {
					if (!ticket || !ticket.ticketId) continue
					const target = [ticket.roomName || ticket.roomId, ticket.seatId, ticket.toolName]
						.filter(Boolean)
						.join(' / ') || ticket.ticketId
					items.push({
						id: `hive-ticket:${ticket.ticketId}`,
						status: 'attention',
						text: `${tr('islandHiveTicket')}: ${target}`,
					})
				}
			}

			if (snap.hive && Array.isArray(snap.hive.rooms)) {
				for (const room of snap.hive.rooms) {
					if (!room || !room.id) continue
					if (room.active && room.runningSeats > 0) {
						items.push({
							id: `hive-room:${room.id}`,
							status: 'running',
							text: `${tr('islandHiveRoom')}: ${room.name || room.id}`,
						})
					}
				}
			}

			return items.length === 0 ? EMPTY_ISLAND_ITEMS : items
		}

		function sameIslandItems(left, right) {
			if (left === right) return true
			if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false
			for (let i = 0; i < left.length; i += 1) {
				if (
					left[i].id !== right[i].id
					|| left[i].status !== right[i].status
					|| left[i].text !== right[i].text
				) {
					return false
				}
			}
			return true
		}

		/**
		 * Unwrap the DSH `remote.commands.execute(sessionId, cmd, [])` Result shape.
		 */
		function unwrapCommandResult(result, t) {
			if (!result || typeof result !== 'object') {
				return { ok: false, text: '', error: t('commandFailed') }
			}
			if (result.ok === false) {
				const msg = result.error && typeof result.error === 'object' && typeof result.error.message === 'string'
					? result.error.message
					: String(result.error || t('commandFailed'))
				return { ok: false, text: '', error: msg }
			}
			if (result.value === undefined || result.value === null) {
				return { ok: false, text: '', error: t('commandUnavailable') }
			}
			const inner = result.value && typeof result.value === 'object' && result.value.result
				? result.value.result
				: result.value
			if (!inner || typeof inner !== 'object') {
				return { ok: true, text: typeof inner === 'string' ? inner : '', error: null }
			}
			if (inner.kind === 'error') {
				return { ok: false, text: asString(inner.text, ''), error: asString(inner.text, t('commandFailed')) }
			}
			return { ok: true, text: asString(inner.text, ''), error: null }
		}

		function tryParseJson(text) {
			if (typeof text !== 'string' || !text.trim()) return null
			try {
				return JSON.parse(text)
			} catch {
				return null
			}
		}

		/** Compact styles using authentic DSH `--dsw-alias-*` design tokens. */
		const styles = {
			panelRoot: {
				display: 'flex',
				flexDirection: 'column',
				gap: 8,
				fontSize: 12,
				lineHeight: '16px',
				color: 'var(--dsw-alias-label-primary, inherit)',
			},
			headerBar: {
				display: 'flex',
				alignItems: 'center',
				justifyContent: 'space-between',
				gap: 6,
				flexWrap: 'wrap',
			},
			pillRow: {
				display: 'flex',
				alignItems: 'center',
				gap: 4,
				flexWrap: 'wrap',
				flex: 1,
				minWidth: 0,
			},
			pill: {
				display: 'inline-flex',
				alignItems: 'center',
				gap: 3,
				padding: '1px 6px',
				borderRadius: 999,
				fontSize: 11,
				lineHeight: '16px',
				fontWeight: 500,
				border: '0.5px solid var(--dsw-alias-border-l2)',
				background: 'var(--dsw-alias-bg-layer-2, transparent)',
				whiteSpace: 'nowrap',
			},
			pillSuccess: {
				color: 'var(--dsw-alias-state-success-primary, #1f8f4e)',
				borderColor: 'var(--dsw-alias-state-success-primary, #1f8f4e)',
			},
			pillWarn: {
				color: 'var(--dsw-alias-state-warn-primary, #c27803)',
				borderColor: 'var(--dsw-alias-state-warn-primary, #c27803)',
			},
			pillError: {
				color: 'var(--dsw-alias-state-error-primary, #d93f3f)',
				borderColor: 'var(--dsw-alias-state-error-primary, #d93f3f)',
			},
			pillInfo: {
				color: 'var(--dsw-alias-state-business-primary, var(--dsw-alias-brand-primary, #2f6bff))',
				borderColor: 'var(--dsw-alias-state-business-primary, var(--dsw-alias-brand-primary, #2f6bff))',
			},
			iconBtn: {
				height: 22,
				minWidth: 22,
				padding: '0 6px',
				borderRadius: 6,
				border: '0.5px solid var(--dsw-alias-border-l2)',
				background: 'var(--dsw-alias-bg-layer-2, transparent)',
				color: 'inherit',
				cursor: 'pointer',
				fontSize: 12,
				lineHeight: '20px',
				fontFamily: 'inherit',
			},
			tabBar: {
				display: 'grid',
				gridTemplateColumns: 'repeat(4, minmax(0, 1fr))',
				gap: 4,
				padding: 2,
				borderRadius: 8,
				background: 'var(--dsw-alias-bg-layer-2, transparent)',
				border: '0.5px solid var(--dsw-alias-border-l2)',
			},
			tabBtn: {
				padding: '4px 4px',
				borderRadius: 6,
				border: 'none',
				background: 'transparent',
				color: 'var(--dsw-alias-label-secondary, inherit)',
				cursor: 'pointer',
				fontSize: 11,
				lineHeight: '14px',
				fontFamily: 'inherit',
				whiteSpace: 'nowrap',
				overflow: 'hidden',
				textOverflow: 'ellipsis',
			},
			tabBtnActive: {
				background: 'var(--dsw-alias-interactive-bg-active, var(--dsw-alias-bg-layer-1, rgba(127,127,127,0.16)))',
				color: 'var(--dsw-alias-label-primary, inherit)',
				fontWeight: 600,
			},
			card: {
				border: '0.5px solid var(--dsw-alias-border-l2)',
				borderRadius: 10,
				padding: '8px 10px',
				background: 'var(--dsw-alias-bg-layer-1, transparent)',
				display: 'flex',
				flexDirection: 'column',
				gap: 6,
			},
			cardTitle: {
				fontSize: 11,
				fontWeight: 600,
				letterSpacing: '0.02em',
				color: 'var(--dsw-alias-label-secondary, inherit)',
				display: 'flex',
				alignItems: 'center',
				justifyContent: 'space-between',
				gap: 6,
			},
			muted: {
				fontSize: 11,
				color: 'var(--dsw-alias-label-secondary, inherit)',
				opacity: 0.78,
			},
			alert: {
				display: 'flex',
				alignItems: 'flex-start',
				justifyContent: 'space-between',
				gap: 6,
				padding: '6px 8px',
				borderRadius: 8,
				border: '0.5px solid var(--dsw-alias-state-error-primary, #d93f3f)',
				color: 'var(--dsw-alias-state-error-primary, #d93f3f)',
				fontSize: 11,
				lineHeight: '15px',
			},
			notice: {
				padding: '5px 8px',
				borderRadius: 8,
				border: '0.5px solid var(--dsw-alias-border-l2)',
				background: 'var(--dsw-alias-bg-layer-2, transparent)',
				fontSize: 11,
				lineHeight: '15px',
			},
			rowItem: {
				display: 'flex',
				alignItems: 'center',
				justifyContent: 'space-between',
				gap: 6,
				padding: '5px 0',
				borderTop: '0.5px solid var(--dsw-alias-border-l2)',
			},
			actionBtn: {
				height: 22,
				padding: '0 8px',
				borderRadius: 6,
				border: '0.5px solid var(--dsw-alias-border-l2)',
				background: 'var(--dsw-alias-bg-layer-2, transparent)',
				color: 'inherit',
				cursor: 'pointer',
				fontSize: 11,
				lineHeight: '20px',
				fontFamily: 'inherit',
				whiteSpace: 'nowrap',
			},
			actionBtnPrimary: {
				height: 22,
				padding: '0 8px',
				borderRadius: 6,
				border: 'none',
				background: 'var(--dsw-alias-brand-primary, var(--dsw-alias-state-business-primary, #2f6bff))',
				color: '#fff',
				cursor: 'pointer',
				fontSize: 11,
				lineHeight: '20px',
				fontFamily: 'inherit',
				whiteSpace: 'nowrap',
			},
			actionBtnDanger: {
				height: 22,
				padding: '0 8px',
				borderRadius: 6,
				border: '0.5px solid var(--dsw-alias-state-error-primary, #d93f3f)',
				background: 'var(--dsw-alias-bg-layer-2, transparent)',
				color: 'var(--dsw-alias-state-error-primary, #d93f3f)',
				cursor: 'pointer',
				fontSize: 11,
				lineHeight: '20px',
				fontFamily: 'inherit',
				whiteSpace: 'nowrap',
			},
			code: {
				fontFamily: 'var(--ds-font-family-code, monospace)',
				fontSize: 11,
				wordBreak: 'break-all',
			},
			statGrid: {
				display: 'grid',
				gridTemplateColumns: 'repeat(3, minmax(0, 1fr))',
				gap: 6,
			},
			statBox: {
				border: '0.5px solid var(--dsw-alias-border-l2)',
				borderRadius: 8,
				padding: '6px 4px',
				textAlign: 'center',
				background: 'var(--dsw-alias-bg-layer-2, transparent)',
			},
			progressTrack: {
				height: 4,
				borderRadius: 999,
				background: 'var(--dsw-alias-border-l2)',
				overflow: 'hidden',
			},
			progressFill: {
				height: '100%',
				background: 'var(--dsw-alias-brand-primary, var(--dsw-alias-state-business-primary, #2f6bff))',
				borderRadius: 999,
			},
			overviewWrap: {
				display: 'flex',
				flexDirection: 'column',
				gap: 16,
				padding: '4px 0 16px',
			},
			overviewCard: {
				border: '0.5px solid var(--dsw-alias-border-l2)',
				borderRadius: 12,
				padding: '12px 14px',
				background: 'var(--dsw-alias-bg-layer-1, transparent)',
				display: 'flex',
				flexDirection: 'column',
				gap: 8,
			},
			table: {
				width: '100%',
				borderCollapse: 'collapse',
				fontSize: 12,
			},
			th: {
				textAlign: 'left',
				padding: '6px 8px',
				borderBottom: '0.5px solid var(--dsw-alias-border-l2)',
				fontWeight: 600,
				fontSize: 11,
				opacity: 0.75,
			},
			td: {
				padding: '6px 8px',
				borderBottom: '0.5px solid var(--dsw-alias-border-l2)',
				verticalAlign: 'top',
			},
		}

		function makeTranslate(t) {
			if (typeof t === 'function') return t
			return (key) => en[key] || key
		}

		function verificationBadgeInfo(ledger, translate) {
			const status = ledger ? ledger.verificationStatus : 'unverified'
			const rev = ledger ? ledger.mutationRevision : 0
			if (status === 'passed') {
				return {
					label: `${translate('badgeVerifiedPassed')} · ${translate('badgeRev')} ${rev}`,
					style: { ...styles.pill, ...styles.pillSuccess },
				}
			}
			if (status === 'failed') {
				return {
					label: `${translate('badgeVerifiedFailed')} · ${translate('badgeRev')} ${rev}`,
					style: { ...styles.pill, ...styles.pillError },
				}
			}
			return {
				label: `${translate('badgeVerifiedUnverified')} · ${translate('badgeRev')} ${rev}`,
				style: { ...styles.pill, ...styles.pillWarn },
			}
		}

		function taintBadgeInfo(guard, translate) {
			if (!guard) {
				return { label: translate('badgeClean'), style: styles.pill }
			}
			if (guard.taint.isLethalTrifectaActive) {
				return { label: translate('badgeTrifecta'), style: { ...styles.pill, ...styles.pillError } }
			}
			if (guard.taint.hasUntrustedInput || guard.taint.hasPrivateData) {
				return { label: translate('badgeTainted'), style: { ...styles.pill, ...styles.pillWarn } }
			}
			return { label: translate('badgeClean'), style: { ...styles.pill, ...styles.pillSuccess } }
		}

		function budgetBadgeInfo(heartbeat, translate) {
			if (!heartbeat) {
				return { label: `${translate('badgeBudget')} —`, style: styles.pill }
			}
			const rem = heartbeat.budgetRemaining
			const max = heartbeat.maxInterruptionsPerHour
			const extraStyle = rem <= 0 && max > 0 ? styles.pillWarn : styles.pillInfo
			return {
				label: `${translate('badgeBudget')} ${rem}/${max}`,
				style: { ...styles.pill, ...extraStyle },
			}
		}

		/**
		 * Decorative 16px shield/bunny glyph rendered in `conversation.session.panel.activity.icon`
		 * for `key: 'bunny-alerts'`.
		 */
		function BunnyActivityIcon() {
			return h('svg', {
				width: 16,
				height: 16,
				viewBox: '0 0 16 16',
				fill: 'none',
				'aria-hidden': 'true',
				focusable: 'false',
			}, [
				h('path', {
					key: 'shield',
					d: 'M8 1.5L2.75 3.75V7.6C2.75 10.95 5 13.85 8 14.75C11 13.85 13.25 10.95 13.25 7.6V3.75L8 1.5Z',
					stroke: 'currentColor',
					strokeWidth: '1.3',
					strokeLinejoin: 'round',
				}),
				h('path', {
					key: 'ears',
					d: 'M6.4 8.2V5.3C6.4 4.85 6.95 4.85 6.95 5.3V7.6M9.6 8.2V5.3C9.6 4.85 9.05 4.85 9.05 5.3V7.6',
					stroke: 'currentColor',
					strokeWidth: '1.15',
					strokeLinecap: 'round',
				}),
				h('circle', {
					key: 'face',
					cx: '8',
					cy: '9.5',
					r: '1.85',
					stroke: 'currentColor',
					strokeWidth: '1.15',
				}),
			])
		}

		/**
		 * Surface 1 — Compact per-session dashboard mounted in `conversation.session.panel.section`.
		 */
		function SessionDashboard(props) {
			const translate = makeTranslate(props && props.t)
			const sessionId = props && props.sessionId
			const sessionStore = props && props.sessionStore
			const fetchStatus = props && props.fetchStatus
			const approveMcp = props && props.approveMcp
			const approveMemory = props && props.approveMemory
			const pruneMemories = props && props.pruneMemories
			const reconcileOutbound = props && props.reconcileOutbound
			const approveSeat = props && props.approveSeat
			const runHeartbeatCheck = props && props.runHeartbeatCheck
			const flushHeartbeatDigest = props && props.flushHeartbeatDigest
			const verifySession = props && props.verifySession
			const cancelHiveRoom = props && props.cancelHiveRoom
			const initialSnapshot = props && props.initialSnapshot !== undefined
				? parseDashboardSnapshot(props.initialSnapshot)
				: null

			const storeInitial = initialSnapshot === null && sessionStore && sessionId
				? sessionStore.getState(sessionId)
				: null

			const [activeTab, setActiveTab] = useState((props && props.initialTab) || 'overview')
			const [snapshot, setSnapshot] = useState(
				initialSnapshot !== null ? initialSnapshot : (storeInitial ? storeInitial.snapshot : null),
			)
			const [loading, setLoading] = useState(
				initialSnapshot === null && (
					storeInitial
						? (storeInitial.loading || storeInitial.snapshot === null)
						: typeof fetchStatus === 'function'
				),
			)
			const [error, setError] = useState(
				(props && props.initialError) || (storeInitial ? storeInitial.error : null),
			)
			const [notice, setNotice] = useState(null)
			const [busyKey, setBusyKey] = useState(null)
			const mountedRef = useRef(true)
			const prevSessionIdRef = useRef(sessionId)

			const refresh = useCallback(async () => {
				if (sessionStore && sessionId) {
					setError(null)
					await sessionStore.refresh(sessionId, { force: true })
					return
				}
				if (typeof fetchStatus !== 'function') return
				setLoading(true)
				setError(null)
				try {
					const res = await fetchStatus()
					if (!mountedRef.current) return
					if (res && res.ok && res.snapshot) {
						setSnapshot(res.snapshot)
					} else {
						setError((res && res.error) || translate('commandFailed'))
					}
				} catch (err) {
					if (!mountedRef.current) return
					setError(err instanceof Error ? err.message : String(err))
				} finally {
					if (mountedRef.current) setLoading(false)
				}
			}, [sessionStore, sessionId, fetchStatus])

			useEffect(() => {
				mountedRef.current = true
				if (prevSessionIdRef.current !== sessionId) {
					prevSessionIdRef.current = sessionId
					setNotice(null)
					setError(null)
				}
				if (sessionStore && sessionId) {
					const syncFromStore = () => {
						if (!mountedRef.current) return
						const st = sessionStore.getState(sessionId)
						setSnapshot(st.snapshot)
						setLoading(st.loading)
						setError(st.error)
					}
					const unsubscribe = sessionStore.subscribe(sessionId, syncFromStore, { mode: 'active' })
					syncFromStore()
					return () => {
						mountedRef.current = false
						unsubscribe()
					}
				}
				if (initialSnapshot === null && typeof fetchStatus === 'function') {
					void refresh()
				}
				return () => {
					mountedRef.current = false
				}
			}, [sessionId, sessionStore, refresh])

			const runAction = useCallback(async (key, executor) => {
				if (busyKey !== null || typeof executor !== 'function') return
				setBusyKey(key)
				setError(null)
				setNotice(null)
				const revBefore = sessionStore && sessionId ? sessionStore.getRevision(sessionId) : -1
				try {
					const res = await executor()
					if (!mountedRef.current) return
					if (res && res.ok === false) {
						setError(res.error || translate('commandFailed'))
					} else {
						setNotice((res && res.text) || translate('actionSuccess'))
						if (sessionStore && sessionId) {
							if (sessionStore.getRevision(sessionId) === revBefore) {
								await sessionStore.refresh(sessionId, { force: true })
							}
						} else if (typeof fetchStatus === 'function') {
							const refreshed = await fetchStatus()
							if (mountedRef.current && refreshed && refreshed.ok && refreshed.snapshot) {
								setSnapshot(refreshed.snapshot)
							}
						}
					}
				} catch (err) {
					if (!mountedRef.current) return
					setError(err instanceof Error ? err.message : String(err))
				} finally {
					if (mountedRef.current) setBusyKey(null)
				}
			}, [busyKey, sessionStore, sessionId, fetchStatus])

			const isBusy = loading || busyKey !== null
			const verifyBadge = verificationBadgeInfo(snapshot && snapshot.ledger, translate)
			const taintBadge = taintBadgeInfo(snapshot && snapshot.guard, translate)
			const budgetBadge = budgetBadgeInfo(snapshot && snapshot.heartbeat, translate)

			const securityAlerts = snapshot && snapshot.guard
				? snapshot.guard.mcp.changedTools.length
					+ snapshot.guard.mcp.suspectTools.length
					+ snapshot.guard.outbound.needsReconcile.length
				: 0
			const memoryAlerts = snapshot && snapshot.memory ? snapshot.memory.quarantined.length : 0
			const hiveTicketCount = snapshot && snapshot.hive
				? Math.max(
					snapshot.hive.pendingApprovals,
					Array.isArray(snapshot.hive.pendingApprovalsList) ? snapshot.hive.pendingApprovalsList.length : 0,
				)
				: 0
			const hiveAlerts = hiveTicketCount
				+ (snapshot && snapshot.heartbeat ? snapshot.heartbeat.pendingDigests.length : 0)

			const tabs = [
				{ id: 'overview', label: translate('tabOverview'), count: 0 },
				{ id: 'security', label: translate('tabSecurity'), count: securityAlerts },
				{ id: 'memory', label: translate('tabMemory'), count: memoryAlerts },
				{ id: 'hive', label: translate('tabHive'), count: hiveAlerts },
			]

			function renderOverview() {
				const ledger = snapshot.ledger
				const steward = snapshot.steward
				const pluginEntries = Object.entries(snapshot.plugins || {})
				const totalSteps = ledger ? ledger.planSteps.length : 0
				const completedSteps = ledger
					? Math.max(ledger.completed.length, ledger.planSteps.filter((s) => s.done).length)
					: 0
				const pct = totalSteps > 0 ? Math.min(100, Math.round((completedSteps / totalSteps) * 100)) : 0
				const canVerify = !isBusy && typeof verifySession === 'function'
				const shownEvidence = ledger && Array.isArray(ledger.evidencePaths)
					? ledger.evidencePaths.slice(0, 5)
					: []

				return h('div', { key: 'overview-body', style: { display: 'flex', flexDirection: 'column', gap: 8 } }, [
					h('div', { key: 'ledger', style: styles.card }, [
						h('div', { key: 'title', style: styles.cardTitle }, [
							h('span', { key: 'l' }, translate('sectionLedger')),
							h('div', { key: 'right', style: { display: 'flex', alignItems: 'center', gap: 6 } }, [
								ledger
									? h('span', { key: 'r', style: styles.muted }, `${translate('badgeRev')} ${ledger.mutationRevision}`)
									: null,
								typeof verifySession === 'function'
									? h('button', {
										key: 'verify-btn',
										type: 'button',
										disabled: !canVerify,
										style: { ...styles.actionBtn, opacity: !canVerify ? 0.6 : 1 },
										onClick: () => runAction('ledger:verify', () => verifySession(sessionId)),
									}, busyKey === 'ledger:verify' ? translate('approvingBtn') : translate('verifyNowBtn'))
									: null,
							]),
						]),
						ledger
							? h('div', { key: 'content', style: { display: 'flex', flexDirection: 'column', gap: 6 } }, [
								h('div', { key: 'goal', style: { fontWeight: 500, wordBreak: 'break-word' } }, ledger.goal || translate('noGoal')),
								h('div', { key: 'steps' }, [
									h('div', { key: 'sh', style: { display: 'flex', justifyContent: 'space-between', marginBottom: 3 } }, [
										h('span', { key: 'l', style: styles.muted }, translate('stepsProgress')),
										h('span', { key: 'c', style: styles.muted }, `${completedSteps}/${totalSteps}`),
									]),
									h('div', { key: 'bar', style: styles.progressTrack },
										h('div', { style: { ...styles.progressFill, width: `${pct}%` } }),
									),
								]),
								ledger.planSteps.length > 0
									? h('div', { key: 'step-list', style: { display: 'flex', flexDirection: 'column', gap: 2 } },
										ledger.planSteps.slice(0, 5).map((step, i) =>
											h('div', { key: `${step.id}-${i}`, style: { fontSize: 11, opacity: step.done ? 0.6 : 0.95 } },
												`${step.done ? '✓' : '○'} ${step.text}`,
											),
										),
									)
									: null,
								ledger.blockers.length > 0
									? h('div', { key: 'blockers', style: { display: 'flex', flexDirection: 'column', gap: 2 } }, [
										h('span', { key: 'bh', style: { fontSize: 11, fontWeight: 600, color: 'var(--dsw-alias-state-warn-primary, #c27803)' } },
											`${translate('blockersLabel')} (${ledger.blockers.length})`,
										),
										...ledger.blockers.map((blocker, i) =>
											h('div', { key: `b-${i}`, style: { fontSize: 11, color: 'var(--dsw-alias-state-error-primary, #d93f3f)' } }, `• ${blocker}`),
										),
									])
									: null,
								ledger.verificationDetails
									? h('div', { key: 'vdetails', style: { fontSize: 11, wordBreak: 'break-word', ...styles.muted } },
										`${translate('verificationDetailsLabel')}: ${ledger.verificationDetails}`,
									)
									: null,
								shownEvidence.length > 0
									? h('div', { key: 'evpaths', style: { display: 'flex', flexWrap: 'wrap', gap: 4, alignItems: 'center' } }, [
										h('span', { key: 'lbl', style: styles.muted }, `${translate('evidencePathsLabel')}:`),
										...shownEvidence.map((p, i) =>
											h('span', { key: `ep-${i}`, style: { ...styles.pill, ...styles.code } }, p),
										),
									])
									: null,
								h('div', { key: 'meta', style: { display: 'flex', flexWrap: 'wrap', gap: 8, paddingTop: 2 } }, [
									h('span', { key: 'ev', style: styles.muted }, `${translate('evidenceLabel')}: ${ledger.evidenceCount}`),
									h('span', { key: 'art', style: styles.muted }, `${translate('artifactsLabel')}: ${ledger.offloadedArtifactCount}`),
									ledger.verifiedAtRevision !== null
										? h('span', { key: 'vr', style: styles.muted }, `${translate('verifiedAtLabel')}: ${ledger.verifiedAtRevision}`)
										: null,
								]),
							])
							: h('div', { key: 'na', style: styles.muted }, translate('pluginUnavailable')),
					]),
					steward
						? h('div', { key: 'steward', style: styles.card }, [
							h('div', { key: 'title', style: styles.cardTitle }, translate('sectionSteward')),
							h('div', { key: 'rows', style: { display: 'flex', flexWrap: 'wrap', gap: 6 } }, [
								h('span', { key: 'in', style: styles.pill }, `${translate('inboxPolicyLabel')}: ${steward.inboxPolicy}`),
								h('span', { key: 'out', style: styles.pill }, `${translate('outboxLevelLabel')}: ${steward.outboxDefaultLevel}`),
								h('span', { key: 'on', style: styles.pill }, `${translate('alwaysOnLabel')}: ${steward.alwaysOn ? translate('enabledYes') : translate('enabledNo')}`),
								h('span', { key: 'ap', style: styles.pill }, `${translate('approvedToolsLabel')}: ${steward.sessionApprovedTools.length}`),
							]),
						])
						: null,
					pluginEntries.length > 0
						? h('div', { key: 'plugins', style: styles.card }, [
							h('div', { key: 'title', style: styles.cardTitle }, translate('sectionPlugins')),
							h('div', { key: 'list', style: { display: 'flex', flexWrap: 'wrap', gap: 4 } },
								pluginEntries.map(([name, active]) =>
									h('span', {
										key: name,
										style: active ? { ...styles.pill, ...styles.pillSuccess } : { ...styles.pill, opacity: 0.55 },
									}, name),
								),
							),
						])
						: null,
				])
			}

			function renderSecurity() {
				const guard = snapshot.guard
				if (!guard) {
					return h('div', { key: 'guard-na', style: styles.card },
						h('span', { style: styles.muted }, translate('pluginUnavailable')),
					)
				}
				const mcpAlerts = [
					...guard.mcp.changedTools.map((tItem) => ({ ...tItem, state: 'changed' })),
					...guard.mcp.suspectTools.map((tItem) => ({ ...tItem, state: 'suspect' })),
				]

				return h('div', { key: 'security-body', style: { display: 'flex', flexDirection: 'column', gap: 8 } }, [
					h('div', { key: 'taint', style: styles.card }, [
						h('div', { key: 'title', style: styles.cardTitle }, [
							h('span', { key: 'l' }, translate('sectionTaint')),
							h('span', { key: 'b', style: taintBadge.style }, taintBadge.label),
						]),
						h('div', { key: 'flags', style: { display: 'flex', flexWrap: 'wrap', gap: 6 } }, [
							h('span', {
								key: 'untrusted',
								style: guard.taint.hasUntrustedInput ? { ...styles.pill, ...styles.pillWarn } : styles.pill,
							}, `${translate('untrustedInputLabel')}: ${guard.taint.hasUntrustedInput ? translate('yesLabel') : translate('noLabel')}`),
							h('span', {
								key: 'private',
								style: guard.taint.hasPrivateData ? { ...styles.pill, ...styles.pillWarn } : styles.pill,
							}, `${translate('privateDataLabel')}: ${guard.taint.hasPrivateData ? translate('yesLabel') : translate('noLabel')}`),
						]),
						guard.taint.taintSources.length > 0
							? h('div', { key: 'sources', style: { display: 'flex', flexWrap: 'wrap', gap: 4 } },
								guard.taint.taintSources.map((src, i) =>
									h('span', { key: `ts-${i}`, style: { ...styles.pill, ...styles.code } }, src),
								),
							)
							: h('div', { key: 'no-src', style: styles.muted }, translate('noTaintSources')),
					]),
					h('div', { key: 'mcp', style: styles.card }, [
						h('div', { key: 'title', style: styles.cardTitle }, [
							h('span', { key: 'l' }, translate('sectionMcp')),
							h('span', { key: 'p', style: styles.muted }, `${translate('pinnedCountLabel')}: ${guard.mcp.pinnedCount}`),
						]),
						mcpAlerts.length === 0
							? h('div', { key: 'ok', style: styles.muted }, translate('noMcpAlerts'))
							: mcpAlerts.map((item, i) => {
								const actionKey = `mcp:${item.toolName}`
								const working = busyKey === actionKey
								return h('div', { key: `${item.toolName}-${i}`, style: styles.rowItem }, [
									h('div', { key: 'info', style: { minWidth: 0, flex: 1 } }, [
										h('div', { key: 'name', style: styles.code }, item.toolName),
										h('div', { key: 'meta', style: { display: 'flex', flexWrap: 'wrap', gap: 4, marginTop: 2 } }, [
											h('span', {
												key: 'st',
												style: item.state === 'suspect'
													? { ...styles.pill, ...styles.pillError }
													: { ...styles.pill, ...styles.pillWarn },
											}, translate(item.state === 'suspect' ? 'suspectState' : 'changedState')),
											item.changedFields && item.changedFields.length > 0
												? h('span', { key: 'cf', style: styles.muted }, item.changedFields.join(', '))
												: null,
										]),
									]),
									h('button', {
										key: 'approve',
										type: 'button',
										disabled: isBusy || typeof approveMcp !== 'function',
										style: { ...styles.actionBtnPrimary, opacity: isBusy ? 0.6 : 1 },
										onClick: () => runAction(actionKey, () => approveMcp(item.toolName)),
									}, working ? translate('approvingBtn') : translate('approveBtn')),
								])
							}),
					]),
					h('div', { key: 'outbound', style: styles.card }, [
						h('div', { key: 'title', style: styles.cardTitle }, [
							h('span', { key: 'l' }, translate('sectionOutbound')),
							h('span', { key: 'c', style: styles.muted },
								`${translate('pendingCountLabel')}: ${guard.outbound.pendingCount} · ${translate('unknownCountLabel')}: ${guard.outbound.unknownCount}`,
							),
						]),
						guard.outbound.needsReconcile.length === 0
							? h('div', { key: 'ok', style: styles.muted }, translate('noOutboundAlerts'))
							: guard.outbound.needsReconcile.map((receipt, i) => {
								const commitKey = `reconcile:${receipt.opKey}:committed`
								const failedKey = `reconcile:${receipt.opKey}:failed`
								const resetKey = `reconcile:${receipt.opKey}:reset`
								const canReconcile = !isBusy && typeof reconcileOutbound === 'function'
								return h('div', { key: `${receipt.opKey}-${i}`, style: { ...styles.rowItem, flexDirection: 'column', alignItems: 'stretch' } }, [
									h('div', { key: 'top', style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6 } }, [
										h('span', { key: 'op', style: styles.code }, receipt.opKey),
										h('span', { key: 'st', style: { ...styles.pill, ...styles.pillWarn } }, receipt.status),
									]),
									receipt.toolName || receipt.summary
										? h('div', { key: 'sub', style: styles.muted }, [receipt.toolName, receipt.summary].filter(Boolean).join(' · '))
										: null,
									h('div', { key: 'btns', style: { display: 'flex', gap: 6, marginTop: 2, flexWrap: 'wrap' } }, [
										h('button', {
											key: 'commit',
											type: 'button',
											disabled: !canReconcile,
											style: { ...styles.actionBtnPrimary, opacity: !canReconcile ? 0.6 : 1 },
											onClick: () => runAction(commitKey, () => reconcileOutbound(receipt.opKey, 'committed')),
										}, busyKey === commitKey ? translate('approvingBtn') : translate('committedBtn')),
										h('button', {
											key: 'failed',
											type: 'button',
											disabled: !canReconcile,
											style: { ...styles.actionBtnDanger, opacity: !canReconcile ? 0.6 : 1 },
											onClick: () => runAction(failedKey, () => reconcileOutbound(receipt.opKey, 'failed')),
										}, busyKey === failedKey ? translate('approvingBtn') : translate('failedBtn')),
										h('button', {
											key: 'reset',
											type: 'button',
											disabled: !canReconcile,
											style: { ...styles.actionBtn, opacity: !canReconcile ? 0.6 : 1 },
											onClick: () => runAction(resetKey, () => reconcileOutbound(receipt.opKey, 'reset')),
										}, busyKey === resetKey ? translate('approvingBtn') : translate('resetBtn')),
									]),
								])
							}),
					]),
				])
			}

			function renderMemory() {
				const memory = snapshot.memory
				if (!memory) {
					return h('div', { key: 'memory-na', style: styles.card },
						h('span', { style: styles.muted }, translate('pluginUnavailable')),
					)
				}
				const canPrune = !isBusy && typeof pruneMemories === 'function'
				return h('div', { key: 'memory-body', style: { display: 'flex', flexDirection: 'column', gap: 8 } }, [
					h('div', { key: 'counts', style: styles.card }, [
						h('div', { key: 'title', style: styles.cardTitle }, translate('sectionMemoryCounts')),
						h('div', { key: 'grid', style: styles.statGrid }, [
							h('div', { key: 'facts', style: styles.statBox }, [
								h('div', { key: 'v', style: { fontSize: 15, fontWeight: 600 } }, String(memory.facts)),
								h('div', { key: 'l', style: styles.muted }, translate('factsLabel')),
							]),
							h('div', { key: 'episodes', style: styles.statBox }, [
								h('div', { key: 'v', style: { fontSize: 15, fontWeight: 600 } }, String(memory.episodes)),
								h('div', { key: 'l', style: styles.muted }, translate('episodesLabel')),
							]),
							h('div', { key: 'procedures', style: styles.statBox }, [
								h('div', { key: 'v', style: { fontSize: 15, fontWeight: 600 } }, String(memory.procedures)),
								h('div', { key: 'l', style: styles.muted }, translate('proceduresLabel')),
							]),
						]),
					]),
					h('div', { key: 'quarantine', style: styles.card }, [
						h('div', { key: 'title', style: styles.cardTitle }, [
							h('span', { key: 'l' }, translate('sectionQuarantined')),
							h('span', { key: 'c', style: styles.muted }, String(memory.quarantined.length)),
						]),
						memory.quarantined.length === 0
							? h('div', { key: 'empty', style: styles.muted }, translate('noQuarantined'))
							: memory.quarantined.map((item) => {
								const approveKey = `mem:${item.id}:approve`
								const rejectKey = `mem:${item.id}:reject`
								const canReview = !isBusy && typeof approveMemory === 'function'
								return h('div', { key: item.id, style: { ...styles.rowItem, flexDirection: 'column', alignItems: 'stretch' } }, [
									h('div', { key: 'top', style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6, flexWrap: 'wrap' } }, [
										h('div', { key: 'tags', style: { display: 'flex', gap: 4, flexWrap: 'wrap' } }, [
											h('span', { key: 'k', style: styles.pill }, item.kind),
											h('span', { key: 's', style: styles.pill }, item.scope),
										]),
										h('div', { key: 'btns', style: { display: 'flex', gap: 6 } }, [
											h('button', {
												key: 'approve',
												type: 'button',
												disabled: !canReview,
												style: { ...styles.actionBtnPrimary, opacity: !canReview ? 0.6 : 1 },
												onClick: () => runAction(approveKey, () => approveMemory(item.id, 'approve')),
											}, busyKey === approveKey ? translate('approvingBtn') : translate('approveBtn')),
											h('button', {
												key: 'reject',
												type: 'button',
												disabled: !canReview,
												style: { ...styles.actionBtnDanger, opacity: !canReview ? 0.6 : 1 },
												onClick: () => runAction(rejectKey, () => approveMemory(item.id, 'reject')),
											}, busyKey === rejectKey ? translate('approvingBtn') : translate('rejectBtn')),
										]),
									]),
									h('div', { key: 'text', style: { fontSize: 11, wordBreak: 'break-word' } }, item.summaryText || item.id),
									item.taintSources.length > 0
										? h('div', { key: 'src', style: { display: 'flex', flexWrap: 'wrap', gap: 4 } },
											item.taintSources.map((src, i) =>
												h('span', { key: `qts-${i}`, style: { ...styles.pill, ...styles.pillWarn } }, src),
											),
										)
										: null,
								])
							}),
					]),
					h('div', { key: 'maintenance', style: styles.card }, [
						h('div', { key: 'title', style: styles.cardTitle }, translate('sectionMemoryMaint')),
						h('div', { key: 'hint', style: styles.muted }, translate('memoryMaintHint')),
						h('div', { key: 'btns', style: { display: 'flex', gap: 6, flexWrap: 'wrap' } }, [
							h('button', {
								key: 'prune-preview',
								type: 'button',
								disabled: !canPrune,
								style: { ...styles.actionBtn, opacity: !canPrune ? 0.6 : 1 },
								onClick: () => runAction('mem:prune:dry', () => pruneMemories({ dryRun: true })),
							}, busyKey === 'mem:prune:dry' ? translate('approvingBtn') : translate('prunePreviewBtn')),
							h('button', {
								key: 'prune-clean',
								type: 'button',
								disabled: !canPrune,
								style: { ...styles.actionBtnPrimary, opacity: !canPrune ? 0.6 : 1 },
								onClick: () => runAction('mem:prune:clean', () => pruneMemories({ dryRun: false })),
							}, busyKey === 'mem:prune:clean' ? translate('approvingBtn') : translate('cleanExpiredBtn')),
						]),
					]),
				])
			}

			function renderHiveAndHeartbeat() {
				const hive = snapshot.hive
				const heartbeat = snapshot.heartbeat
				const pendingTickets = hive && Array.isArray(hive.pendingApprovalsList)
					? hive.pendingApprovalsList
					: []
				const pendingBadgeCount = hive
					? Math.max(hive.pendingApprovals, pendingTickets.length)
					: 0
				const canApproveSeat = !isBusy && typeof approveSeat === 'function'

				return h('div', { key: 'hive-body', style: { display: 'flex', flexDirection: 'column', gap: 8 } }, [
					h('div', { key: 'hive', style: styles.card }, [
						h('div', { key: 'title', style: styles.cardTitle }, [
							h('span', { key: 'l' }, translate('sectionHive')),
							hive
								? h('span', { key: 'c', style: styles.muted },
									`${translate('roomsCountLabel')}: ${hive.activeCount}/${hive.totalCount}`,
								)
								: null,
						]),
						!hive
							? h('div', { key: 'na', style: styles.muted }, translate('pluginUnavailable'))
							: h('div', { key: 'content', style: { display: 'flex', flexDirection: 'column', gap: 6 } }, [
								pendingBadgeCount > 0
									? h('span', { key: 'pa', style: { ...styles.pill, ...styles.pillWarn, alignSelf: 'flex-start' } },
										`${translate('pendingApprovalsLabel')}: ${pendingBadgeCount}`,
									)
									: null,
								pendingTickets.length > 0
									? h('div', { key: 'tickets', style: { display: 'flex', flexDirection: 'column', gap: 4 } }, [
										h('div', { key: 'th', style: { fontSize: 11, fontWeight: 600, opacity: 0.82 } },
											translate('sectionHiveApprovals'),
										),
										...pendingTickets.map((ticket) => {
											const approveKey = `seat:${ticket.ticketId}:approve`
											const rejectKey = `seat:${ticket.ticketId}:reject`
											return h('div', {
												key: ticket.ticketId,
												style: { ...styles.rowItem, flexDirection: 'column', alignItems: 'stretch' },
											}, [
												h('div', { key: 'top', style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6, flexWrap: 'wrap' } }, [
													h('div', { key: 'meta', style: { display: 'flex', gap: 4, flexWrap: 'wrap', alignItems: 'center' } }, [
														h('span', { key: 'rn', style: { fontWeight: 500 } }, ticket.roomName || ticket.roomId),
														ticket.seatId
															? h('span', { key: 's', style: styles.pill }, ticket.seatId)
															: null,
														ticket.toolName
															? h('span', { key: 't', style: { ...styles.pill, ...styles.code } }, ticket.toolName)
															: null,
													]),
													h('div', { key: 'btns', style: { display: 'flex', gap: 6 } }, [
														h('button', {
															key: 'approve',
															type: 'button',
															disabled: !canApproveSeat,
															style: { ...styles.actionBtnPrimary, opacity: !canApproveSeat ? 0.6 : 1 },
															onClick: () => runAction(approveKey, () => approveSeat(ticket.ticketId, 'approve')),
														}, busyKey === approveKey ? translate('approvingBtn') : translate('approveBtn')),
														h('button', {
															key: 'reject',
															type: 'button',
															disabled: !canApproveSeat,
															style: { ...styles.actionBtnDanger, opacity: !canApproveSeat ? 0.6 : 1 },
															onClick: () => runAction(rejectKey, () => approveSeat(ticket.ticketId, 'reject')),
														}, busyKey === rejectKey ? translate('approvingBtn') : translate('rejectBtn')),
													]),
												]),
												h('div', { key: 'id', style: { ...styles.muted, ...styles.code } }, ticket.ticketId),
												ticket.reason
													? h('div', { key: 'reason', style: { fontSize: 11, wordBreak: 'break-word' } }, ticket.reason)
													: null,
											])
										}),
									])
									: null,
								hive.rooms.length === 0
									? h('div', { key: 'empty', style: styles.muted }, translate('noHiveRooms'))
									: hive.rooms.map((room) => {
										const cancelKey = `hive:cancel:${room.id}`
										const canCancelRoom = !isBusy && typeof cancelHiveRoom === 'function'
										return h('div', { key: room.id, style: { ...styles.rowItem, flexDirection: 'column', alignItems: 'stretch' } }, [
											h('div', { key: 'rh', style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6, flexWrap: 'wrap' } }, [
												h('span', { key: 'n', style: { fontWeight: 500 } }, room.name),
												h('div', { key: 'right', style: { display: 'flex', alignItems: 'center', gap: 6 } }, [
													h('span', { key: 'm', style: styles.pill }, `${room.mode} · ${room.status}`),
													room.active && typeof cancelHiveRoom === 'function'
														? h('button', {
															key: 'cancel',
															type: 'button',
															disabled: !canCancelRoom,
															style: { ...styles.actionBtnDanger, opacity: !canCancelRoom ? 0.6 : 1 },
															onClick: () => runAction(cancelKey, () => cancelHiveRoom(room.id)),
														}, busyKey === cancelKey ? translate('approvingBtn') : translate('cancelRoomBtn'))
														: null,
												]),
											]),
											room.seats.length > 0
												? h('div', { key: 'seats', style: { display: 'flex', flexWrap: 'wrap', gap: 4 } },
													room.seats.map((seat) =>
														h('span', { key: seat.id, style: { ...styles.pill, ...styles.pillInfo } },
															seat.model ? `${seat.role} (${seat.model})` : seat.role,
														),
													),
												)
												: null,
										])
									}),
							]),
					]),
					h('div', { key: 'heartbeat', style: styles.card }, [
						h('div', { key: 'title', style: styles.cardTitle }, [
							h('span', { key: 'l' }, translate('sectionHeartbeat')),
							heartbeat
								? h('span', {
									key: 'qh',
									style: heartbeat.quietHoursActive ? { ...styles.pill, ...styles.pillWarn } : styles.pill,
								}, translate(heartbeat.quietHoursActive ? 'quietHoursActive' : 'quietHoursInactive'))
								: null,
						]),
						!heartbeat
							? h('div', { key: 'na', style: styles.muted }, translate('pluginUnavailable'))
							: h('div', { key: 'content', style: { display: 'flex', flexDirection: 'column', gap: 6 } }, [
								h('div', { key: 'actions', style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, flexWrap: 'wrap' } }, [
									h('span', { key: 'st', style: styles.muted },
										`${heartbeat.enabled ? translate('enabledYes') : translate('enabledNo')} · ${heartbeat.budgetRemaining}/${heartbeat.maxInterruptionsPerHour}`,
									),
									h('div', { key: 'btns', style: { display: 'flex', gap: 6 } }, [
										h('button', {
											key: 'check',
											type: 'button',
											disabled: isBusy || typeof runHeartbeatCheck !== 'function',
											style: { ...styles.actionBtn, opacity: isBusy ? 0.6 : 1 },
											onClick: () => runAction('hb:check', () => runHeartbeatCheck()),
										}, busyKey === 'hb:check' ? translate('approvingBtn') : translate('checkBtn')),
										h('button', {
											key: 'flush',
											type: 'button',
											disabled: isBusy || typeof flushHeartbeatDigest !== 'function',
											style: { ...styles.actionBtnPrimary, opacity: isBusy ? 0.6 : 1 },
											onClick: () => runAction('hb:flush', () => flushHeartbeatDigest()),
										}, busyKey === 'hb:flush' ? translate('approvingBtn') : translate('flushBtn')),
									]),
								]),
								h('div', { key: 'last-check', style: styles.muted },
									`${translate('lastCheckLabel')}: ${heartbeat.lastCheckAt ? new Date(heartbeat.lastCheckAt).toISOString() : translate('lastCheckNever')}`,
								),
								heartbeat.pendingDigests.length === 0
									? h('div', { key: 'empty', style: styles.muted }, translate('noPendingDigests'))
									: heartbeat.pendingDigests.map((item) =>
										h('div', { key: item.id, style: { ...styles.rowItem, flexDirection: 'column', alignItems: 'stretch' } }, [
											h('div', { key: 'dh', style: { display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'wrap' } }, [
												h('span', {
													key: 'sev',
													style: item.severity === 'critical' || item.severity === 'high'
														? { ...styles.pill, ...styles.pillError }
														: styles.pill,
												}, item.severity),
												h('span', { key: 'cat', style: styles.pill }, item.category),
											]),
											h('div', { key: 'title', style: { fontSize: 11, wordBreak: 'break-word' } }, item.title || item.summary || item.id),
										]),
									),
							]),
					]),
				])
			}

			let bodyNode
			if (loading && !snapshot) {
				bodyNode = h('div', { key: 'loading', style: { ...styles.card, ...styles.muted } }, translate('loading'))
			} else if (!snapshot) {
				bodyNode = h('div', { key: 'empty', style: styles.card }, [
					h('div', { key: 'msg', style: styles.muted }, translate('emptySnapshot')),
					h('button', {
						key: 'retry',
						type: 'button',
						disabled: isBusy,
						style: { ...styles.actionBtn, alignSelf: 'flex-start' },
						onClick: () => { void refresh() },
					}, translate('retry')),
				])
			} else if (activeTab === 'security') {
				bodyNode = renderSecurity()
			} else if (activeTab === 'memory') {
				bodyNode = renderMemory()
			} else if (activeTab === 'hive') {
				bodyNode = renderHiveAndHeartbeat()
			} else {
				bodyNode = renderOverview()
			}

			const warnings = snapshot && Array.isArray(snapshot.warnings) ? snapshot.warnings : []

			const onTabKeyDown = (event, index) => {
				if (!event || typeof event.key !== 'string') return
				let nextIdx = -1
				if (event.key === 'ArrowRight') {
					nextIdx = (index + 1) % tabs.length
				} else if (event.key === 'ArrowLeft') {
					nextIdx = (index - 1 + tabs.length) % tabs.length
				} else if (event.key === 'Home') {
					nextIdx = 0
				} else if (event.key === 'End') {
					nextIdx = tabs.length - 1
				}
				if (nextIdx >= 0) {
					if (typeof event.preventDefault === 'function') event.preventDefault()
					setActiveTab(tabs[nextIdx].id)
				}
			}

			return h('div', { style: styles.panelRoot, 'data-bunny-dashboard': 'session-panel' }, [
				h('div', { key: 'header', style: styles.headerBar }, [
					h('div', { key: 'pills', style: styles.pillRow }, [
						h('span', { key: 'verify', style: verifyBadge.style }, verifyBadge.label),
						h('span', { key: 'taint', style: taintBadge.style }, taintBadge.label),
						h('span', { key: 'budget', style: budgetBadge.style }, budgetBadge.label),
					]),
					h('button', {
						key: 'refresh',
						type: 'button',
						disabled: isBusy,
						title: translate('refresh'),
						'aria-label': translate('refresh'),
						'aria-busy': loading,
						style: { ...styles.iconBtn, opacity: isBusy ? 0.6 : 1 },
						onClick: () => { void refresh() },
					}, '↻'),
				]),
				error !== null
					? h('div', { key: 'error', role: 'alert', style: styles.alert }, [
						h('span', { key: 'msg', style: { flex: 1, wordBreak: 'break-word' } }, error),
						h('button', {
							key: 'close',
							type: 'button',
							'aria-label': translate('dismiss'),
							style: { border: 'none', background: 'transparent', color: 'inherit', cursor: 'pointer', padding: '0 2px', fontSize: 12 },
							onClick: () => setError(null),
						}, '×'),
					])
					: null,
				warnings.length > 0
					? h('div', {
						key: 'warnings',
						role: 'status',
						'aria-live': 'polite',
						'data-bunny-warnings': 'true',
						style: {
							...styles.notice,
							borderColor: 'var(--dsw-alias-state-warn-primary, #c27803)',
							color: 'var(--dsw-alias-state-warn-primary, #c27803)',
						},
					}, [
						h('div', { key: 'wh', style: { fontWeight: 600, marginBottom: 2 } }, `${translate('warningsLabel')} (${warnings.length})`),
						...warnings.slice(0, 5).map((w, i) =>
							h('div', { key: `w-${i}`, style: { wordBreak: 'break-word' } }, `• ${w}`),
						),
					])
					: null,
				notice !== null
					? h('div', { key: 'notice', role: 'status', 'aria-live': 'polite', style: styles.notice }, notice)
					: null,
				h('div', { key: 'tabs', role: 'tablist', style: styles.tabBar },
					tabs.map((tab, index) => {
						const selected = activeTab === tab.id
						const label = tab.count > 0 ? `${tab.label} (${tab.count})` : tab.label
						return h('button', {
							key: tab.id,
							id: `bunny-tab-${tab.id}`,
							type: 'button',
							role: 'tab',
							tabIndex: selected ? 0 : -1,
							'aria-selected': selected,
							'aria-controls': `bunny-tabpanel-${tab.id}`,
							style: selected ? { ...styles.tabBtn, ...styles.tabBtnActive } : styles.tabBtn,
							onClick: () => setActiveTab(tab.id),
							onKeyDown: (e) => onTabKeyDown(e, index),
						}, label)
					}),
				),
				h('div', {
					key: 'tabpanel',
					id: `bunny-tabpanel-${activeTab}`,
					role: 'tabpanel',
					'aria-labelledby': `bunny-tab-${activeTab}`,
				}, bodyNode),
			])
		}

		const BUNDLE_MODULES = [
			['bunny-state', '@dsh-bunny/state', 'pluginStateDesc'],
			['bunny-guard', '@dsh-bunny/guard', 'pluginGuardDesc'],
			['bunny-steward', '@dsh-bunny/steward', 'pluginStewardDesc'],
			['bunny-verifier', '@dsh-bunny/verifier', 'pluginVerifierDesc'],
			['bunny-hive', '@dsh-bunny/hive', 'pluginHiveDesc'],
			['bunny-heartbeat', '@dsh-bunny/heartbeat', 'pluginHeartbeatDesc'],
			['bunny-dashboard', '@dsh-bunny/bundle', 'pluginDashboardDesc'],
		]

		const OPERATOR_COMMANDS = [
			['/bunny-status [--json]', 'cmdStatusDesc'],
			['/bunny-approve-mcp <toolName> [note]', 'cmdApproveMcpDesc'],
			['/bunny-approve-memory <memoryId> [approve|reject]', 'cmdApproveMemoryDesc'],
			['/bunny-reconcile <opKey> <committed|failed|reset> [note]', 'cmdReconcileDesc'],
			['/bunny-heartbeat [check|flush] [--force] [--peek] [--json]', 'cmdHeartbeatDesc'],
			['/bunny-approve-seat <ticketId> [approve|reject] [reason]', 'cmdApproveSeatDesc'],
			['/bunny-memory-prune [--dry-run] [--scope <scope>] [--json]', 'cmdMemoryPruneDesc'],
			['/bunny-verify [sessionId] [--json]', 'cmdVerifyDesc'],
			['/bunny-hive-cancel <roomId> [reason] [--json]', 'cmdHiveCancelDesc'],
		]

		/**
		 * Surface 2 — Bundle overview card mounted in `plugins.bundle.config` for `@dsh-bunny/bundle`.
		 */
		function BundleOverviewCard(props) {
			const translate = makeTranslate(props && props.t)
			const view = props && props.view

			if (view === 'summary') {
				return h('span', null, translate('bundleSummary'))
			}

			return h('div', { style: styles.overviewWrap, 'data-bunny-dashboard': 'bundle-overview' }, [
				h('div', { key: 'hero', style: styles.overviewCard }, [
					h('div', { key: 'top', style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' } }, [
						h('h3', { key: 't', style: { margin: 0, fontSize: 16, fontWeight: 600 } }, translate('bundleTitle')),
						h('span', { key: 'compat', style: { ...styles.pill, ...styles.pillInfo } }, translate('compatBadge')),
					]),
					h('p', { key: 'sub', style: { margin: 0, fontSize: 12, opacity: 0.78 } }, translate('bundleSubtitle')),
				]),
				h('div', { key: 'howto', style: styles.overviewCard }, [
					h('div', { key: 'h', style: { fontSize: 13, fontWeight: 600 } }, translate('howToOpenTitle')),
					h('p', { key: 'b', style: { margin: 0, fontSize: 12, lineHeight: '18px', opacity: 0.82 } }, translate('howToOpenBody')),
				]),
				h('div', { key: 'modules', style: styles.overviewCard }, [
					h('div', { key: 'h', style: { fontSize: 13, fontWeight: 600 } }, translate('pluginsHeading')),
					h('div', { key: 'list', style: { display: 'flex', flexDirection: 'column', gap: 6 } },
						BUNDLE_MODULES.map(([id, pkg, descKey]) =>
							h('div', { key: id, style: { display: 'flex', flexDirection: 'column', gap: 2, paddingTop: 4, borderTop: '0.5px solid var(--dsw-alias-border-l2)' } }, [
								h('div', { key: 'n', style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' } }, [
									h('strong', { key: 'id', style: { fontSize: 12 } }, id),
									h('span', { key: 'pkg', style: { ...styles.pill, ...styles.code } }, pkg),
								]),
								h('div', { key: 'd', style: styles.muted }, translate(descKey)),
							]),
						),
					),
				]),
				h('div', { key: 'commands', style: styles.overviewCard }, [
					h('div', { key: 'h', style: { fontSize: 13, fontWeight: 600 } }, translate('commandsHeading')),
					h('table', { key: 'tbl', style: styles.table }, [
						h('thead', { key: 'thead' },
							h('tr', null, [
								h('th', { key: 'c', style: styles.th }, translate('commandCol')),
								h('th', { key: 'u', style: styles.th }, translate('usageCol')),
							]),
						),
						h('tbody', { key: 'tbody' },
							OPERATOR_COMMANDS.map(([cmd, descKey]) =>
								h('tr', { key: cmd }, [
									h('td', { key: 'c', style: { ...styles.td, ...styles.code } }, cmd),
									h('td', { key: 'u', style: styles.td }, translate(descKey)),
								]),
							),
						),
					]),
				]),
			])
		}

		function disposeHandle(handle) {
			if (typeof handle === 'function') return handle()
			if (handle && typeof handle.dispose === 'function') return handle.dispose()
		}

		function resolvePollIntervalMs(config) {
			const raw = config && typeof config === 'object'
				? (config.pollIntervalMs && typeof config.pollIntervalMs.get === 'function'
					? config.pollIntervalMs.get()
					: config.pollIntervalMs)
				: undefined
			if (typeof raw === 'number' && Number.isFinite(raw)) {
				if (raw <= 0) return 0
				return Math.max(10, Math.floor(raw))
			}
			return DEFAULT_POLL_INTERVAL_MS
		}

		function resolveIdlePollIntervalMs(config, pollIntervalMs) {
			if (pollIntervalMs <= 0) return 0
			const raw = config && typeof config === 'object'
				? (config.idlePollIntervalMs && typeof config.idlePollIntervalMs.get === 'function'
					? config.idlePollIntervalMs.get()
					: config.idlePollIntervalMs)
				: undefined
			if (typeof raw === 'number' && Number.isFinite(raw)) {
				if (raw <= 0) return 0
				return Math.max(10, Math.floor(raw))
			}
			return pollIntervalMs === DEFAULT_POLL_INTERVAL_MS
				? DEFAULT_IDLE_POLL_INTERVAL_MS
				: Math.max(pollIntervalMs * 3, 30)
		}

		function getActiveDocument() {
			if (typeof window !== 'undefined' && window && typeof window === 'object' && window.document && typeof window.document === 'object') {
				return window.document
			}
			if (typeof document !== 'undefined' && document && typeof document === 'object') {
				return document
			}
			return null
		}

		function isDocumentHidden() {
			const doc = getActiveDocument()
			return Boolean(doc && doc.visibilityState === 'hidden')
		}

		/**
		 * Create a reference-counted per-`sessionId` reactive snapshot store shared by
		 * `SessionDashboard` (active 10s poll) and `sessionPanelActivities` (passive 30s poll).
		 */
		function createSessionStore({ fetchSessionStatus, pollIntervalMs, idlePollIntervalMs, t }) {
			const entries = new Map()
			const MAX_IDLE_ENTRIES = 32
			const effectiveIdleMs = typeof idlePollIntervalMs === 'number'
				? idlePollIntervalMs
				: (pollIntervalMs === DEFAULT_POLL_INTERVAL_MS ? DEFAULT_IDLE_POLL_INTERVAL_MS : pollIntervalMs * 3)
			let storeDisposed = false

			function getEffectivePollMs(entry) {
				if (entry.listeners.size === 0) return 0
				for (const mode of entry.listeners.values()) {
					if (mode === 'active') return pollIntervalMs
				}
				return effectiveIdleMs
			}

			function syncEntryTimer(entry) {
				const nextMs = getEffectivePollMs(entry)
				if (nextMs === entry.currentPollMs) return
				if (entry.timer !== null) {
					clearInterval(entry.timer)
					entry.timer = null
				}
				entry.currentPollMs = nextMs
				if (nextMs > 0) {
					entry.timer = setInterval(() => {
						if (storeDisposed || entry.listeners.size === 0) return
						if (isDocumentHidden()) return
						void refresh(entry.sessionId)
					}, nextMs)
					if (entry.timer && typeof entry.timer.unref === 'function') {
						entry.timer.unref()
					}
				}
			}

			function stopEntryRuntime(entry) {
				if (entry.timer !== null) {
					clearInterval(entry.timer)
					entry.timer = null
				}
				entry.currentPollMs = 0
				if (typeof entry.removeVisibilityListener === 'function') {
					try {
						entry.removeVisibilityListener()
					} catch {
						// Ignore DOM listener teardown errors
					}
					entry.removeVisibilityListener = null
				}
			}

			function evictExcessIdleEntries() {
				if (entries.size <= MAX_IDLE_ENTRIES) return
				for (const [k, entry] of entries) {
					if (entries.size <= MAX_IDLE_ENTRIES) break
					if (entry.listeners.size === 0 && entry.inFlight === null) {
						stopEntryRuntime(entry)
						entries.delete(k)
					}
				}
			}

			function ensureEntry(sessionId) {
				const key = String(sessionId)
				let entry = entries.get(key)
				if (!entry) {
					entry = {
						sessionId: key,
						snapshot: null,
						error: null,
						loading: false,
						hasFetched: false,
						revision: 0,
						requestSeq: 0,
						appliedSeq: 0,
						inFlight: null,
						listeners: new Map(),
						currentPollMs: 0,
						timer: null,
						removeVisibilityListener: null,
					}
					entries.set(key, entry)
					evictExcessIdleEntries()
				}
				return entry
			}

			function notifyEntry(entry) {
				if (storeDisposed || entry.listeners.size === 0) return
				for (const listener of [...entry.listeners.keys()]) {
					try {
						listener()
					} catch {
						// Isolate listener exceptions
					}
				}
			}

			function refresh(sessionId, options) {
				if (storeDisposed) {
					return Promise.resolve({ ok: false, snapshot: null, error: t('commandFailed') })
				}
				const key = String(sessionId)
				const entry = ensureEntry(key)
				const force = Boolean(options && options.force)
				if (!force && entry.inFlight !== null) {
					return entry.inFlight
				}

				const seq = ++entry.requestSeq
				if (!entry.loading) {
					entry.loading = true
					notifyEntry(entry)
				}

				let currentPromise
				currentPromise = (async () => {
					try {
						const res = await fetchSessionStatus(key)
						if (storeDisposed) return res
						if (seq >= entry.appliedSeq) {
							entry.appliedSeq = seq
							entry.revision += 1
							entry.hasFetched = true
							if (res && res.ok && res.snapshot) {
								entry.snapshot = res.snapshot
								entry.error = null
							} else {
								entry.error = (res && res.error) || t('commandFailed')
							}
						}
						return res
					} catch (err) {
						const msg = err instanceof Error ? err.message : String(err)
						if (!storeDisposed && seq >= entry.appliedSeq) {
							entry.appliedSeq = seq
							entry.revision += 1
							entry.hasFetched = true
							entry.error = msg
						}
						return { ok: false, snapshot: null, error: msg }
					} finally {
						if (entry.inFlight === currentPromise) {
							entry.inFlight = null
						}
						if (!storeDisposed && entry.requestSeq === seq) {
							entry.loading = false
						}
						if (!storeDisposed) {
							notifyEntry(entry)
						}
					}
				})()

				entry.inFlight = currentPromise
				return currentPromise
			}

			function startEntryRuntime(entry) {
				stopEntryRuntime(entry)
				syncEntryTimer(entry)
				const doc = getActiveDocument()
				if (doc && typeof doc.addEventListener === 'function') {
					const onVisibilityChange = () => {
						if (storeDisposed || entry.listeners.size === 0) return
						if (!isDocumentHidden()) {
							void refresh(entry.sessionId)
						}
					}
					doc.addEventListener('visibilitychange', onVisibilityChange)
					entry.removeVisibilityListener = () => {
						if (typeof doc.removeEventListener === 'function') {
							doc.removeEventListener('visibilitychange', onVisibilityChange)
						}
					}
				}
			}

			return {
				getState(sessionId) {
					const entry = entries.get(String(sessionId))
					if (!entry) {
						return { snapshot: null, error: null, loading: false }
					}
					return {
						snapshot: entry.snapshot,
						error: entry.error,
						loading: entry.loading,
					}
				},
				getRevision(sessionId) {
					const entry = entries.get(String(sessionId))
					return entry ? entry.revision : 0
				},
				getPollInterval(sessionId) {
					const entry = entries.get(String(sessionId))
					return entry ? entry.currentPollMs : 0
				},
				hasSubscribers(sessionId) {
					const entry = entries.get(String(sessionId))
					return Boolean(entry && entry.listeners.size > 0)
				},
				invalidate(sessionId) {
					const entry = entries.get(String(sessionId))
					if (entry) entry.hasFetched = false
				},
				refresh,
				subscribe(sessionId, listener, options) {
					if (storeDisposed || typeof listener !== 'function') return () => {}
					const key = String(sessionId)
					const mode = options && options.mode === 'passive' ? 'passive' : 'active'
					const entry = ensureEntry(key)
					const wasEmpty = entry.listeners.size === 0
					entry.listeners.set(listener, mode)

					if (wasEmpty) {
						startEntryRuntime(entry)
						if (!isDocumentHidden() && entry.inFlight === null) {
							void refresh(key)
						}
					} else {
						syncEntryTimer(entry)
					}

					let active = true
					return () => {
						if (!active) return
						active = false
						entry.listeners.delete(listener)
						if (entry.listeners.size === 0) {
							stopEntryRuntime(entry)
						} else {
							syncEntryTimer(entry)
						}
					}
				},
				dispose() {
					if (storeDisposed) return
					storeDisposed = true
					for (const entry of entries.values()) {
						stopEntryRuntime(entry)
						entry.listeners.clear()
					}
					entries.clear()
				},
			}
		}

		/** Required services (cordis fiber inject). */
		const inject = ['slots', 'locale']

		/**
		 * Register dictionaries, `plugins.bundle.config` overview card, the
		 * per-session `conversation.session.panel.section` dashboard, and optional
		 * `sessionPanelActivities` (`bunny-alerts`) Session Island integration.
		 * @param ctx - client root context.
		 * @param config - optional client plugin configuration (`{ pollIntervalMs, idlePollIntervalMs }`).
		 */
		function apply(ctx, config) {
			const pollIntervalMs = resolvePollIntervalMs(config)
			const idlePollIntervalMs = resolveIdlePollIntervalMs(config, pollIntervalMs)

			ctx.inject(['slots', 'locale'], (scope) => {
				const t = scope.locale.bind(NS)
				scope.effect(() => scope.locale.register(NS, { zh, en }), 'dsh-bunny-bundle: dictionaries')

				// Surface 2: Bundle overview on DSH's Plugins page.
				scope.slots.inject('plugins.bundle.config', () => scope.slots.register({
					name: 'plugins.bundle.config',
					key: BUNDLE_ID,
					id: 'bunny-bundle-overview',
					order: 10,
					label: () => t('bundleTitle'),
					locale: NS,
					inject: () => ({ t }),
				}, BundleOverviewCard))

				// Surface 1 + Surface 3: Live per-session dashboard & Session Island activity.
				let mounted = false
				function mountCommands(commandsScope) {
					if (mounted) return
					mounted = true

					const exec = async (sessionId, cmd) => {
						const raw = await commandsScope.remote.commands.execute(sessionId, cmd, [])
						return unwrapCommandResult(raw, t)
					}

					const fetchSessionStatus = async (sessionId) => {
						const cmd = buildCommandLine('status', { json: true })
						const res = await exec(sessionId, cmd)
						if (!res.ok) return { ok: false, snapshot: null, error: res.error }
						const parsed = parseDashboardSnapshot(res.text)
						if (!parsed) {
							return { ok: false, snapshot: null, error: t('malformedSnapshot') }
						}
						return { ok: true, snapshot: parsed, error: null }
					}

					const sessionStore = createSessionStore({
						fetchSessionStatus,
						pollIntervalMs,
						idlePollIntervalMs,
						t,
					})

					const refreshAfterAction = async (sessionId, res) => {
						if (res && res.ok) {
							if (sessionStore.hasSubscribers(sessionId)) {
								await sessionStore.refresh(sessionId, { force: true })
							} else {
								sessionStore.invalidate(sessionId)
							}
						}
						return res
					}

					let handle
					let activityInjectHandle
					try {
						handle = scope.slots.inject('conversation.session.panel.section', () => scope.slots.register({
							name: 'conversation.session.panel.section',
							id: 'bunny-dashboard',
							order: 150,
							label: () => t('panelTitle'),
							locale: NS,
							inject: (sessionId) => ({
								t,
								sessionId,
								sessionStore,
								async fetchStatus() {
									return sessionStore.refresh(sessionId, { force: true })
								},
								async approveMcp(toolName, note) {
									const cmd = buildCommandLine('approve-mcp', { toolName, note })
									return refreshAfterAction(sessionId, await exec(sessionId, cmd))
								},
								async approveMemory(memoryId, decision) {
									const cmd = buildCommandLine('approve-memory', { memoryId, decision })
									return refreshAfterAction(sessionId, await exec(sessionId, cmd))
								},
								async pruneMemories(options) {
									const cmd = buildCommandLine('memory-prune', options)
									const res = await exec(sessionId, cmd)
									const enriched = options && options.json === true
										? { ...res, data: res.ok ? tryParseJson(res.text) : null }
										: res
									return refreshAfterAction(sessionId, enriched)
								},
								async reconcileOutbound(opKey, resolution, note) {
									const cmd = buildCommandLine('reconcile', { opKey, resolution, note })
									return refreshAfterAction(sessionId, await exec(sessionId, cmd))
								},
								async approveSeat(ticketId, decision, reason) {
									const cmd = buildCommandLine('approve-seat', { ticketId, decision, reason })
									return refreshAfterAction(sessionId, await exec(sessionId, cmd))
								},
								async runHeartbeatCheck() {
									const cmd = buildCommandLine('heartbeat-check', { json: true })
									const res = await exec(sessionId, cmd)
									return refreshAfterAction(sessionId, {
										...res,
										data: res.ok ? tryParseJson(res.text) : null,
									})
								},
								async flushHeartbeatDigest() {
									const cmd = buildCommandLine('heartbeat-flush', { json: true })
									const res = await exec(sessionId, cmd)
									return refreshAfterAction(sessionId, {
										...res,
										data: res.ok ? tryParseJson(res.text) : null,
									})
								},
								async verifySession(targetSessionId) {
									const cmd = buildCommandLine('verify', {
										sessionId: targetSessionId || sessionId,
										json: true,
									})
									const res = await exec(sessionId, cmd)
									return refreshAfterAction(sessionId, {
										...res,
										data: res.ok ? tryParseJson(res.text) : null,
									})
								},
								async cancelHiveRoom(roomId, reason) {
									const cmd = buildCommandLine('hive-cancel', { roomId, reason })
									return refreshAfterAction(sessionId, await exec(sessionId, cmd))
								},
							}),
						}, SessionDashboard))

						// Surface 3: Optional native DSH Session Island integration (`sessionPanelActivities`).
						activityInjectHandle = scope.inject(['sessionPanelActivities'], (actScope) => {
							const activities = actScope && actScope.sessionPanelActivities
							if (!activities || typeof activities.register !== 'function') return

							const iconHandle = scope.slots.inject(
								'conversation.session.panel.activity.icon',
								() => scope.slots.register({
									name: 'conversation.session.panel.activity.icon',
									key: 'bunny-alerts',
								}, BunnyActivityIcon),
							)

							const unregisterActivity = activities.register({
								id: 'bunny-alerts',
								order: 155,
								showOnIsland: true,
								title: () => t('islandTitle'),
								observe: (sessionId) => {
									const key = String(sessionId)
									let cachedItems = EMPTY_ISLAND_ITEMS

									const readItems = () => {
										const st = sessionStore.getState(key)
										const derived = st && st.snapshot
											? deriveSessionIslandItems(st.snapshot, t)
											: EMPTY_ISLAND_ITEMS
										const frozen = derived.length === 0 ? EMPTY_ISLAND_ITEMS : Object.freeze(derived)
										if (sameIslandItems(cachedItems, frozen)) {
											return cachedItems
										}
										cachedItems = frozen
										return cachedItems
									}

									return {
										getSnapshot: () => readItems(),
										subscribe: (listener) => {
											let active = true
											const onChange = () => {
												if (!active) return
												const prev = cachedItems
												const next = readItems()
												if (next !== prev) {
													listener()
												}
											}
											const unsubStore = sessionStore.subscribe(key, onChange, { mode: 'passive' })
											const unsubLocale = scope.locale && typeof scope.locale.subscribe === 'function'
												? scope.locale.subscribe(onChange)
												: null
											return () => {
												if (!active) return
												active = false
												unsubStore()
												if (typeof unsubLocale === 'function') unsubLocale()
											}
										},
									}
								},
							})

							let actDisposed = false
							const disposeActivity = () => {
								if (actDisposed) return
								actDisposed = true
								if (typeof unregisterActivity === 'function') unregisterActivity()
								disposeHandle(iconHandle)
							}

							if (typeof actScope.effect === 'function') {
								actScope.effect(() => disposeActivity, 'dsh-bunny-bundle: session island activity')
							} else if (typeof commandsScope?.effect === 'function') {
								commandsScope.effect(() => disposeActivity, 'dsh-bunny-bundle: session island activity')
							} else if (typeof scope.effect === 'function') {
								scope.effect(() => disposeActivity, 'dsh-bunny-bundle: session island activity')
							}
						})
					} catch (error) {
						mounted = false
						sessionStore.dispose()
						disposeHandle(activityInjectHandle)
						disposeHandle(handle)
						throw error
					}

					let disposed = false
					const cleanup = () => {
						if (disposed) return
						disposed = true
						mounted = false
						sessionStore.dispose()
						disposeHandle(activityInjectHandle)
						return disposeHandle(handle)
					}
					if (typeof commandsScope?.effect === 'function') {
						commandsScope.effect(() => cleanup, 'dsh-bunny-bundle: session dashboard slot')
					} else if (typeof scope.effect === 'function') {
						scope.effect(() => cleanup, 'dsh-bunny-bundle: session dashboard slot')
					}
				}

				// Support both DSH 0.4 (`remote:commands`) and DSH 0.3 (`remote.commands`).
				// Guarded by `mounted` so DSH 0.4 P19 normalizing runtimes that fire both
				// callbacks still mount `bunny-dashboard` and `bunny-alerts` exactly once.
				scope.inject(['remote', 'remote:commands'], mountCommands)
				scope.inject(['remote', 'remote.commands'], mountCommands)
			})
		}

		exports.NS = NS
		exports.locales = { zh, en }
		exports.inject = inject
		exports.apply = apply
		exports.SessionDashboard = SessionDashboard
		exports.BundleOverviewCard = BundleOverviewCard
		exports.BunnyActivityIcon = BunnyActivityIcon
		exports.parseDashboardSnapshot = parseDashboardSnapshot
		exports.buildCommandLine = buildCommandLine
		exports.deriveSessionIslandItems = deriveSessionIslandItems
		return module.exports
	},
})
