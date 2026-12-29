/**
 * 100% offline, Node-builtin-only local npm registry for real `dsh plugin add` E2E tests.
 *
 * Packs all 7 publishable `@dsh-bunny/*` workspace packages (via `pnpm --filter <pkg> pack`),
 * optionally `dsh-smart-retry` (via `npm pack`), and recursively packs their non-workspace
 * runtime dependencies from local `node_modules` into `.tgz` tarballs. Serves standard npm
 * packuments (`GET /<pkg>`) with accurate `dist.tarball`, `dist.shasum`, and `dist.integrity`
 * (sha512) plus tarball downloads (`GET /-/tarballs/<file>`) over `http://127.0.0.1:<port>`.
 */

import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, realpathSync } from 'node:fs'
import { cp, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const __dirname = dirname(fileURLToPath(import.meta.url))

export const DEFAULT_DSH_BUNNY_ROOT = resolve(__dirname, '../../..')
export const DEFAULT_SMART_RETRY_ROOT = process.env.DSH_SMART_RETRY_ROOT
  ? resolve(process.env.DSH_SMART_RETRY_ROOT)
  : resolve(DEFAULT_DSH_BUNNY_ROOT, '../dsh-smart-retry')

export const BUNNY_PUBLISHABLE_PACKAGES = [
  { dir: 'packages/state', name: '@dsh-bunny/state' },
  { dir: 'packages/guard', name: '@dsh-bunny/guard' },
  { dir: 'packages/steward', name: '@dsh-bunny/steward' },
  { dir: 'packages/verifier', name: '@dsh-bunny/verifier' },
  { dir: 'packages/hive', name: '@dsh-bunny/hive' },
  { dir: 'packages/heartbeat', name: '@dsh-bunny/heartbeat' },
  { dir: 'packages/bundle', name: '@dsh-bunny/bundle' },
]

/**
 * Run a command and return trimmed stdout, throwing with stderr on failure.
 * @param {string} cmd
 * @param {string[]} args
 * @param {{ cwd?: string, env?: Record<string, string | undefined>, maxBuffer?: number }} [opts]
 */
async function execChecked(cmd, args, opts = {}) {
  try {
    const res = await execFileAsync(cmd, args, {
      cwd: opts.cwd,
      env: opts.env,
      maxBuffer: opts.maxBuffer ?? 16 * 1024 * 1024,
      encoding: 'utf8',
    })
    return res.stdout
  } catch (error) {
    const err = /** @type {any} */ (error)
    throw new Error(
      `Command failed: ${cmd} ${args.join(' ')}\ncwd: ${opts.cwd ?? process.cwd()}\nstdout:\n${err.stdout ?? ''}\nstderr:\n${err.stderr ?? ''}\nmessage: ${err.message}`,
    )
  }
}

/**
 * Resolve a package directory from `fromDir` without requiring `./package.json` to be exported.
 * @param {string} fromDir
 * @param {string} pkgName
 * @returns {string | undefined}
 */
function resolvePackageDir(fromDir, pkgName) {
  const req = createRequire(join(fromDir, 'package.json'))
  for (const searchPath of req.resolve.paths(pkgName) ?? []) {
    const candidate = join(searchPath, pkgName)
    if (existsSync(join(candidate, 'package.json'))) {
      return realpathSync(candidate)
    }
  }
  return undefined
}

/**
 * Extract `package/package.json` directly from a `.tgz` tarball.
 * @param {string} tgzPath
 * @returns {Promise<Record<string, any>>}
 */
async function readTarballManifest(tgzPath) {
  const raw = await execChecked('tar', ['-xOf', tgzPath, 'package/package.json'])
  return JSON.parse(raw)
}

/**
 * Build a deterministic, filesystem-safe tarball filename for a package.
 * @param {string} name
 * @param {string} version
 */
function safeTarballFilename(name, version) {
  const slug = name.replace(/^@/, '').replace(/\//g, '-')
  return `${slug}-${version}.tgz`
}

/**
 * Pack a local `node_modules` package directory into a standard npm `.tgz` (root `package/`).
 * @param {string} pkgDir
 * @param {string} stagingRoot
 * @param {string} tarballDir
 * @returns {Promise<string>}
 */
async function packNodeModuleDir(pkgDir, stagingRoot, tarballDir) {
  const manifest = JSON.parse(await readFile(join(pkgDir, 'package.json'), 'utf8'))
  const filename = safeTarballFilename(manifest.name, manifest.version)
  const outPath = join(tarballDir, filename)
  if (existsSync(outPath)) return outPath

  const stageDir = await mkdtemp(join(stagingRoot, 'pkg-'))
  const targetDir = join(stageDir, 'package')
  try {
    await cp(pkgDir, targetDir, {
      recursive: true,
      dereference: true,
      filter: (src) => basename(src) !== 'node_modules',
    })
    await execChecked('tar', ['-czf', outPath, '-C', stageDir, 'package'])
  } finally {
    await rm(stageDir, { recursive: true, force: true })
  }
  return outPath
}

/**
 * Pack one workspace package with `pnpm --filter <name> pack` into `tarballDir`.
 * @param {string} workspaceRoot
 * @param {string} pkgName
 * @param {string} tarballDir
 * @returns {Promise<string>}
 */
async function packPnpmWorkspacePackage(workspaceRoot, pkgName, tarballDir) {
  const stdout = await execChecked(
    'pnpm',
    ['--filter', pkgName, 'pack', '--pack-destination', tarballDir],
    { cwd: workspaceRoot },
  )
  const lines = stdout
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
  const tgzLine = [...lines].reverse().find((line) => line.endsWith('.tgz'))
  if (!tgzLine) {
    throw new Error(`pnpm pack did not output a .tgz path for ${pkgName}:\n${stdout}`)
  }
  return tgzLine.startsWith('/') ? tgzLine : resolve(tarballDir, tgzLine)
}

/**
 * Pack a standalone npm package directory with `npm pack` into `tarballDir`.
 * @param {string} pkgDir
 * @param {string} tarballDir
 * @returns {Promise<string>}
 */
async function packNpmPackage(pkgDir, tarballDir) {
  const stdout = await execChecked(
    'npm',
    ['pack', '--pack-destination', tarballDir],
    { cwd: pkgDir },
  )
  const lines = stdout
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
  const tgzName = [...lines].reverse().find((line) => line.endsWith('.tgz'))
  if (!tgzName) {
    throw new Error(`npm pack did not output a .tgz filename for ${pkgDir}:\n${stdout}`)
  }
  return tgzName.startsWith('/') ? tgzName : join(tarballDir, tgzName)
}

/**
 * Start a local offline npm registry serving packed `@dsh-bunny/*`, optional `dsh-smart-retry`,
 * and all of their transitive runtime dependencies from local `node_modules`.
 *
 * @param {{
 *   dshBunnyRoot?: string,
 *   smartRetryRoot?: string,
 *   includeSmartRetry?: boolean,
 * }} [opts]
 */
export async function startLocalNpmRegistry(opts = {}) {
  const dshBunnyRoot = opts.dshBunnyRoot ? resolve(opts.dshBunnyRoot) : DEFAULT_DSH_BUNNY_ROOT
  const smartRetryRoot = opts.smartRetryRoot ? resolve(opts.smartRetryRoot) : DEFAULT_SMART_RETRY_ROOT
  const includeSmartRetry = opts.includeSmartRetry ?? true

  const workDir = await mkdtemp(join(tmpdir(), 'dsh-bunny-local-registry-'))
  const tarballDir = join(workDir, 'tarballs')
  const stagingRoot = join(workDir, 'staging')
  await Promise.all([
    mkdir(tarballDir, { recursive: true }),
    mkdir(stagingRoot, { recursive: true }),
  ])

  /**
   * Map from package name -> Map<version, { manifest: Record<string, any>, filename: string, bytes: Buffer, shasum: string, integrity: string }>
   * @type {Map<string, Map<string, { manifest: Record<string, any>, filename: string, bytes: Buffer, shasum: string, integrity: string }>>}
   */
  const registryPackages = new Map()
  /** @type {Map<string, Buffer>} */
  const tarballsByFilename = new Map()

  /**
   * Register a packed `.tgz` file into the in-memory registry index.
   * @param {string} tgzPath
   */
  async function registerTarball(tgzPath) {
    const manifest = await readTarballManifest(tgzPath)
    if (!manifest.name || !manifest.version) {
      throw new Error(`Invalid package manifest in ${tgzPath}: missing name or version`)
    }
    const bytes = await readFile(tgzPath)
    const shasum = createHash('sha1').update(bytes).digest('hex')
    const integrity = `sha512-${createHash('sha512').update(bytes).digest('base64')}`
    const filename = safeTarballFilename(manifest.name, manifest.version)

    let versions = registryPackages.get(manifest.name)
    if (!versions) {
      versions = new Map()
      registryPackages.set(manifest.name, versions)
    }
    versions.set(manifest.version, { manifest, filename, bytes, shasum, integrity })
    tarballsByFilename.set(filename, bytes)
    return manifest
  }

  /** @type {Array<{ anchorDir: string, manifest: Record<string, any> }>} */
  const depWalkQueue = []

  try {
    // 1. Pack all 7 publishable @dsh-bunny/* packages via pnpm pack (rewriting workspace:* ranges).
    for (const pkg of BUNNY_PUBLISHABLE_PACKAGES) {
      const tgzPath = await packPnpmWorkspacePackage(dshBunnyRoot, pkg.name, tarballDir)
      const manifest = await registerTarball(tgzPath)
      depWalkQueue.push({ anchorDir: join(dshBunnyRoot, pkg.dir), manifest })
    }

    // 2. Pack dsh-smart-retry via npm pack if enabled.
    if (includeSmartRetry) {
      if (!existsSync(join(smartRetryRoot, 'package.json'))) {
        throw new Error(`dsh-smart-retry not found at ${smartRetryRoot}`)
      }
      const tgzPath = await packNpmPackage(smartRetryRoot, tarballDir)
      const manifest = await registerTarball(tgzPath)
      depWalkQueue.push({ anchorDir: smartRetryRoot, manifest })
    }

    // 3. Recursively discover and pack all non-workspace runtime dependencies from local node_modules.
    const packedDirs = new Set()
    while (depWalkQueue.length > 0) {
      const current = depWalkQueue.shift()
      if (!current) continue
      const depNames = [
        ...Object.keys(current.manifest.dependencies ?? {}),
        ...Object.keys(current.manifest.optionalDependencies ?? {}),
      ]
      for (const depName of depNames) {
        if (registryPackages.has(depName)) continue
        const depDir = resolvePackageDir(current.anchorDir, depName)
        if (!depDir) {
          // Optional dependencies may legitimately be absent on this platform.
          if (current.manifest.optionalDependencies && depName in current.manifest.optionalDependencies) {
            continue
          }
          throw new Error(
            `Unable to resolve local runtime dependency ${depName} from ${current.anchorDir}`,
          )
        }
        if (packedDirs.has(depDir)) continue
        packedDirs.add(depDir)
        const depTgz = await packNodeModuleDir(depDir, stagingRoot, tarballDir)
        const depManifest = await registerTarball(depTgz)
        depWalkQueue.push({ anchorDir: depDir, manifest: depManifest })
      }
    }
  } catch (error) {
    await rm(workDir, { recursive: true, force: true })
    throw error
  }

  /** @type {Array<{ method: string, pathname: string, status: number, packageName?: string, tarball?: string }>} */
  const requests = []
  /** @type {string[]} */
  const notFoundRequests = []
  let baseUrl = ''

  const server = createServer((req, res) => {
    const method = req.method ?? 'GET'
    const parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1')
    const pathname = parsedUrl.pathname

    if (method !== 'GET' && method !== 'HEAD') {
      requests.push({ method, pathname, status: 405 })
      res.writeHead(405, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'Method not allowed' }))
      return
    }

    if (pathname.startsWith('/-/tarballs/')) {
      const filename = decodeURIComponent(pathname.slice('/-/tarballs/'.length))
      const bytes = tarballsByFilename.get(filename)
      if (!bytes) {
        requests.push({ method, pathname, status: 404, tarball: filename })
        notFoundRequests.push(pathname)
        res.writeHead(404, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Tarball not found' }))
        return
      }
      requests.push({ method, pathname, status: 200, tarball: filename })
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(bytes.length),
      })
      if (method === 'HEAD') res.end()
      else res.end(bytes)
      return
    }

    const pkgName = decodeURIComponent(pathname.slice(1))
    const versionsMap = registryPackages.get(pkgName)
    if (!versionsMap || versionsMap.size === 0) {
      requests.push({ method, pathname, status: 404, packageName: pkgName })
      notFoundRequests.push(pathname)
      res.writeHead(404, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: `Package not found: ${pkgName}` }))
      return
    }

    const versionEntries = [...versionsMap.entries()]
    const latestVersion = versionEntries[versionEntries.length - 1][0]
    /** @type {Record<string, any>} */
    const versionsObj = {}
    /** @type {Record<string, string>} */
    const timeObj = {
      created: '2025-01-01T00:00:00.000Z',
      modified: '2025-01-01T00:00:00.000Z',
    }
    for (const [ver, entry] of versionEntries) {
      versionsObj[ver] = {
        ...entry.manifest,
        _id: `${pkgName}@${ver}`,
        dist: {
          tarball: `${baseUrl}/-/tarballs/${encodeURIComponent(entry.filename)}`,
          shasum: entry.shasum,
          integrity: entry.integrity,
        },
      }
      timeObj[ver] = '2025-01-01T00:00:00.000Z'
    }

    const packument = {
      _id: pkgName,
      name: pkgName,
      'dist-tags': { latest: latestVersion },
      versions: versionsObj,
      time: timeObj,
    }
    const body = Buffer.from(JSON.stringify(packument), 'utf8')
    requests.push({ method, pathname, status: 200, packageName: pkgName })
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Content-Length': String(body.length),
    })
    if (method === 'HEAD') res.end()
    else res.end(body)
  })

  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', rejectListen)
      resolveListen(undefined)
    })
  })

  const address = server.address()
  if (!address || typeof address === 'string') {
    server.close()
    await rm(workDir, { recursive: true, force: true })
    throw new Error('Failed to determine local registry address')
  }
  baseUrl = `http://127.0.0.1:${address.port}`

  const packages = [...registryPackages.entries()].map(([name, versions]) => ({
    name,
    versions: [...versions.keys()],
  }))

  return {
    url: baseUrl,
    port: address.port,
    packages,
    requests,
    notFoundRequests,
    /**
     * Build isolated offline pnpm/npm environment variables pointing strictly at this local registry.
     * @param {string} cacheRoot
     */
    pnpmEnv(cacheRoot) {
      const storeDir = join(cacheRoot, 'pnpm-store')
      const npmCacheDir = join(cacheRoot, 'npm-cache')
      const xdgCacheDir = join(cacheRoot, 'xdg-cache')
      return {
        npm_config_registry: baseUrl,
        pnpm_config_registry: baseUrl,
        npm_config_store_dir: storeDir,
        pnpm_config_store_dir: storeDir,
        npm_config_cache: npmCacheDir,
        XDG_CACHE_HOME: xdgCacheDir,
        npm_config_update_notifier: 'false',
        pnpm_config_update_notifier: 'false',
        pnpm_config_manage_package_manager_versions: 'false',
        PNPM_UPDATE_NOTIFIER: 'false',
        CI: 'true',
        npm_config_audit: 'false',
        npm_config_fund: 'false',
        COREPACK_ENABLE_DOWNLOAD_PROMPT: '0',
        NO_PROXY: '127.0.0.1,localhost',
        no_proxy: '127.0.0.1,localhost',
      }
    },
    async close() {
      await new Promise((resolveClose) => {
        server.closeAllConnections?.()
        server.close(() => resolveClose(undefined))
      })
      await rm(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    },
  }
}
