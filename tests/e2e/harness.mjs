/**
 * Shared Layer 2 E2E runner helper for invoking real `dsh --profile headless --patch ...`
 * against `/home/antigravity/deepseek-harness` with isolated `DSH_HOME` / `DSH_AGENTS_HOME`
 * and zero API keys.
 */

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))

export const DEFAULT_HARNESS_ROOT = process.env.DSH_HARNESS_ROOT
  ? resolve(process.env.DSH_HARNESS_ROOT)
  : '/home/antigravity/deepseek-harness'

export const BASELINE_PATCH = resolve(__dirname, 'baseline.patch.yml')

/**
 * Resolve the runnable Node + CLI invocation for `deepseek-harness`.
 * Uses built `apps/cli/lib/bin.js` when present; otherwise runs source `apps/cli/src/bin.ts`
 * via `node --import tsx/esm` using the harness's installed `tsx`.
 * @param {string} [harnessRoot]
 * @returns {{ command: string, prefixArgs: string[], mode: 'built' | 'source', harnessRoot: string }}
 */
export function resolveDshCommand(harnessRoot = DEFAULT_HARNESS_ROOT) {
  const builtBin = join(harnessRoot, 'apps/cli/lib/bin.js')
  if (existsSync(builtBin) && process.env.DSH_BUNNY_E2E_FORCE_SOURCE !== '1') {
    return {
      command: process.execPath,
      prefixArgs: [builtBin],
      mode: 'built',
      harnessRoot,
    }
  }
  const sourceBin = join(harnessRoot, 'apps/cli/src/bin.ts')
  if (!existsSync(sourceBin)) {
    throw new Error(`dsh CLI entry not found under ${harnessRoot} (checked ${builtBin} and ${sourceBin})`)
  }
  // Resolve tsx/esm from the harness workspace so the child process works from any cwd.
  const tsxEsm = join(harnessRoot, 'node_modules/tsx/dist/esm/index.mjs')
  const importArg = existsSync(tsxEsm) ? tsxEsm : 'tsx/esm'
  return {
    command: process.execPath,
    prefixArgs: ['--import', importArg, sourceBin],
    mode: 'source',
    harnessRoot,
    tsconfigPath: join(harnessRoot, 'tsconfig.json'),
  }
}

/**
 * Create isolated temp directories (`root`, `workspace`, `home`, `agents`) for one E2E run.
 * @param {string} [prefix]
 */
export async function createTempRunDirs(prefix = 'dsh-bunny-e2e-') {
  const root = await mkdtemp(join(tmpdir(), prefix))
  const workspace = join(root, 'workspace')
  const home = join(root, 'home')
  const agents = join(root, 'agents')
  await Promise.all([
    mkdir(workspace, { recursive: true }),
    mkdir(home, { recursive: true }),
    mkdir(agents, { recursive: true }),
  ])
  return {
    root,
    workspace,
    home,
    agents,
    /**
     * Write a script JSON object to a file inside this temp run directory.
     * @param {Record<string, unknown>} script
     * @param {string} [filename]
     */
    async writeScript(script, filename = 'script.json') {
      const target = join(root, filename)
      await writeFile(target, JSON.stringify(script, null, 2), 'utf8')
      return target
    },
    async cleanup() {
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    },
  }
}

/**
 * Build a sanitized, keyless child environment for `dsh`.
 * @param {{ home: string, agents: string, tsconfigPath?: string, scriptPath?: string, requestLogPath?: string, contextWindow?: number, extraEnv?: Record<string, string | undefined> }} opts
 */
export function buildKeylessEnv(opts) {
  /** @type {Record<string, string | undefined>} */
  const env = { ...process.env }
  // Strip live API credentials and proxy env vars so runs stay 100% keyless and offline.
  for (const key of [
    'DEEPSEEK_API_KEY',
    'DEEPSEEK_BASE_URL',
    'OPENAI_API_KEY',
    'ANTHROPIC_API_KEY',
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'ALL_PROXY',
    'http_proxy',
    'https_proxy',
    'all_proxy',
    'DSH_BUNNY_E2E_APPROVAL_DECISION',
    'DSH_BUNNY_E2E_APPROVAL_LOG',
    'DSH_BUNNY_E2E_MCP_INITIAL_DESC',
    'DSH_BUNNY_E2E_MCP_INITIAL_EXTRA_PARAM',
    'DSH_BUNNY_E2E_MCP_MUTATE_AFTER_CALLS',
  ]) {
    delete env[key]
  }
  env.DSH_HOME = opts.home
  env.DSH_AGENTS_HOME = opts.agents
  env.DSH_TELEMETRY_DISABLED = '1'
  if (opts.tsconfigPath) env.TSX_TSCONFIG_PATH = opts.tsconfigPath
  else delete env.TSX_TSCONFIG_PATH
  if (opts.scriptPath) env.DSH_BUNNY_E2E_SCRIPT = opts.scriptPath
  else delete env.DSH_BUNNY_E2E_SCRIPT
  if (opts.requestLogPath) env.DSH_BUNNY_E2E_REQUEST_LOG = opts.requestLogPath
  else delete env.DSH_BUNNY_E2E_REQUEST_LOG
  if (opts.contextWindow !== undefined) env.DSH_BUNNY_E2E_CONTEXT_WINDOW = String(opts.contextWindow)
  else delete env.DSH_BUNNY_E2E_CONTEXT_WINDOW
  if (opts.extraEnv) {
    for (const [k, v] of Object.entries(opts.extraEnv)) {
      if (v === undefined) delete env[k]
      else env[k] = v
    }
  }
  return env
}

/**
 * Spawn a child process and collect stdout/stderr with a hard timeout.
 * @param {string} command
 * @param {string[]} args
 * @param {{ cwd: string, env: Record<string, string | undefined>, timeoutMs?: number, input?: string }} opts
 * @returns {Promise<{ exitCode: number | null, signal: NodeJS.Signals | null, timedOut: boolean, stdout: string, stderr: string }>}
 */
function execProcess(command, args, opts) {
  const timeoutMs = opts.timeoutMs ?? 60_000
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, {
      cwd: opts.cwd,
      env: opts.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    let timedOut = false
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.on('data', (chunk) => { stderr += chunk })

    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGKILL')
    }, timeoutMs)

    child.once('error', (err) => {
      clearTimeout(timer)
      reject(err)
    })
    child.once('close', (exitCode, signal) => {
      clearTimeout(timer)
      resolvePromise({ exitCode, signal, timedOut, stdout, stderr })
    })

    if (opts.input !== undefined) child.stdin.end(opts.input)
    else child.stdin.end()
  })
}

/**
 * Run `dsh --profile <profile> [--from-default-profile <template>] [--patch ...] --dump-config`.
 * @param {{
 *   patches?: string[],
 *   dirs: Awaited<ReturnType<typeof createTempRunDirs>>,
 *   profile?: string,
 *   fromDefaultProfile?: string,
 *   harnessRoot?: string,
 *   timeoutMs?: number,
 *   extraEnv?: Record<string, string | undefined>,
 * }} opts
 */
export async function runDshDumpConfig(opts) {
  const cli = resolveDshCommand(opts.harnessRoot)
  const profile = opts.profile ?? 'headless'
  const fromDefaultArgs = opts.fromDefaultProfile
    ? ['--from-default-profile', opts.fromDefaultProfile]
    : []
  const patchArgs = (opts.patches ?? []).flatMap((p) => ['--patch', resolve(p)])
  const args = [...cli.prefixArgs, '--profile', profile, ...fromDefaultArgs, ...patchArgs, '--dump-config']
  const env = buildKeylessEnv({
    home: opts.dirs.home,
    agents: opts.dirs.agents,
    tsconfigPath: cli.tsconfigPath,
    extraEnv: opts.extraEnv,
  })
  return execProcess(cli.command, args, {
    cwd: opts.dirs.workspace,
    env,
    timeoutMs: opts.timeoutMs ?? 30_000,
  })
}

/**
 * Run `dsh plugin --profile <profile> <args...>`.
 * @param {{
 *   profile: string,
 *   args: string[],
 *   dirs: Awaited<ReturnType<typeof createTempRunDirs>>,
 *   cwd?: string,
 *   harnessRoot?: string,
 *   timeoutMs?: number,
 *   extraEnv?: Record<string, string | undefined>,
 * }} opts
 */
export async function runDshPlugin(opts) {
  const cli = resolveDshCommand(opts.harnessRoot)
  const args = [...cli.prefixArgs, 'plugin', '--profile', opts.profile, ...opts.args]
  const env = buildKeylessEnv({
    home: opts.dirs.home,
    agents: opts.dirs.agents,
    tsconfigPath: cli.tsconfigPath,
    extraEnv: opts.extraEnv,
  })
  return execProcess(cli.command, args, {
    cwd: opts.cwd ?? opts.dirs.workspace,
    env,
    timeoutMs: opts.timeoutMs ?? 120_000,
  })
}

/**
 * Run `dsh --profile <profile> [--patch ...] --json <prompt>` and parse NDJSON output.
 * @param {{
 *   patches?: string[],
 *   prompt: string,
 *   dirs: Awaited<ReturnType<typeof createTempRunDirs>>,
 *   profile?: string,
 *   fromDefaultProfile?: string,
 *   script?: Record<string, unknown>,
 *   scriptPath?: string,
 *   requestLogPath?: string,
 *   contextWindow?: number,
 *   permissionMode?: string,
 *   approvalPolicy?: string,
 *   sessionId?: string,
 *   extraArgs?: string[],
 *   extraEnv?: Record<string, string | undefined>,
 *   harnessRoot?: string,
 *   timeoutMs?: number,
 * }} opts
 */
export async function runDshHeadless(opts) {
  const cli = resolveDshCommand(opts.harnessRoot)
  const profile = opts.profile ?? 'headless'
  const fromDefaultArgs = opts.fromDefaultProfile
    ? ['--from-default-profile', opts.fromDefaultProfile]
    : []
  const scriptPath = opts.scriptPath ?? (opts.script ? await opts.dirs.writeScript(opts.script) : undefined)
  const patchArgs = (opts.patches ?? []).flatMap((p) => ['--patch', resolve(p)])
  const args = [
    ...cli.prefixArgs,
    '--profile', profile,
    ...fromDefaultArgs,
    ...patchArgs,
    ...(opts.permissionMode ? ['--permission-mode', opts.permissionMode] : ['--permission-mode', 'workspace-write']),
    ...(opts.approvalPolicy ? ['--approval-policy', opts.approvalPolicy] : []),
    ...(opts.sessionId ? ['--session-id', opts.sessionId] : []),
    '--json',
    ...(opts.extraArgs ?? []),
    opts.prompt,
  ]
  const env = buildKeylessEnv({
    home: opts.dirs.home,
    agents: opts.dirs.agents,
    tsconfigPath: cli.tsconfigPath,
    scriptPath,
    requestLogPath: opts.requestLogPath,
    contextWindow: opts.contextWindow,
    extraEnv: opts.extraEnv,
  })
  const res = await execProcess(cli.command, args, {
    cwd: opts.dirs.workspace,
    env,
    timeoutMs: opts.timeoutMs ?? 60_000,
  })
  const events = parseNdjson(res.stdout)
  let requestLog = []
  if (opts.requestLogPath && existsSync(opts.requestLogPath)) {
    const raw = await readFile(opts.requestLogPath, 'utf8')
    requestLog = parseNdjson(raw)
  }
  return { ...res, events, requestLog, cliMode: cli.mode }
}

/**
 * Parse newline-delimited JSON lines, ignoring blank lines.
 * @param {string} text
 * @returns {Array<Record<string, any>>}
 */
export function parseNdjson(text) {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line))
}
