/**
 * Layer 2 E2E tests (T17–T19): Real, 100% offline `dsh plugin --profile <tmp> add / list /
 * --dump-config / headless / remove` against the real `deepseek-harness` CLI and a
 * local Node-builtin npm registry serving packed `@dsh-bunny/*` + `dsh-smart-retry` tarballs.
 */

import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'
import {
  BASELINE_PATCH,
  createTempRunDirs,
  runDshDumpConfig,
  runDshHeadless,
  runDshPlugin,
} from './harness.mjs'
import { startLocalNpmRegistry } from './fixtures/local-npm-registry.mjs'

const PROFILE_NAME = 'bunny-install-e2e'

const BUNNY_SUBPACKAGES = [
  '@dsh-bunny/state',
  '@dsh-bunny/guard',
  '@dsh-bunny/steward',
  '@dsh-bunny/verifier',
  '@dsh-bunny/hive',
  '@dsh-bunny/heartbeat',
]

const BUNNY_PLUGIN_IDS = [
  'bunny-state',
  'bunny-guard',
  'bunny-steward',
  'bunny-verifier',
  'bunny-hive',
  'bunny-heartbeat',
  'bunny-dashboard',
]

/**
 * Recursively collect all file paths under `dir`.
 * @param {string} dir
 * @returns {Promise<string[]>}
 */
async function listFilesRecursive(dir) {
  /** @type {string[]} */
  const out = []
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      out.push(...(await listFilesRecursive(full)))
    } else {
      out.push(full)
    }
  }
  return out
}

/**
 * Load persisted JSON files for a storageDomain name under `$DSH_HOME`.
 * @param {string} dshHome
 * @param {string} domainName
 */
async function readPersistedDomainFiles(dshHome, domainName) {
  const all = await listFilesRecursive(dshHome)
  const matching = all.filter((p) => p.includes(domainName) && p.endsWith('.json'))
  const records = []
  for (const filePath of matching) {
    const content = await readFile(filePath, 'utf8')
    records.push({ path: filePath, content })
  }
  return records
}

/**
 * Assert stderr has zero compatibility warnings or bundle-skip diagnostics.
 * @param {string} stderr
 * @param {string} diag
 */
function assertZeroCompatWarnings(stderr, diag) {
  assert.doesNotMatch(stderr, /incompatible with dsh/i, diag)
  assert.doesNotMatch(stderr, /allow-version/i, diag)
  assert.doesNotMatch(stderr, /installation rejected/i, diag)
  assert.doesNotMatch(stderr, /bundle activation rejected/i, diag)
  assert.doesNotMatch(stderr, /declares no dsh\.bundle/i, diag)
  assert.doesNotMatch(stderr, /skipping profile bundle/i, diag)
}

describe('Layer 2 real `dsh plugin` CLI install/headless/uninstall E2E (100% offline)', () => {
  /** @type {Awaited<ReturnType<typeof startLocalNpmRegistry>>} */
  let registry
  /** @type {Awaited<ReturnType<typeof createTempRunDirs>>} */
  let dirs
  /** @type {string} */
  let cacheRoot
  /** @type {string} */
  let profileDir
  let bundleInstalled = false

  before(async () => {
    registry = await startLocalNpmRegistry({ includeSmartRetry: true })
    dirs = await createTempRunDirs('dsh-bunny-plugin-install-')
    cacheRoot = join(dirs.root, 'pnpm-cache')
    await mkdir(cacheRoot, { recursive: true })
    profileDir = join(dirs.home, 'profiles', PROFILE_NAME)
  })

  after(async () => {
    if (registry) await registry.close()
    if (dirs) await dirs.cleanup()
  })

  /**
   * Ensure `<PROFILE_NAME>` is initialized from the shipped `headless` template and has
   * `@dsh-bunny/bundle` installed through real `dsh plugin --profile <tmp> add`.
   */
  async function installBunnyBundle() {
    if (bundleInstalled) return null
    const initDump = await runDshDumpConfig({
      profile: PROFILE_NAME,
      fromDefaultProfile: 'headless',
      dirs,
    })
    const initDiag = `init exitCode=${initDump.exitCode}\nstdout:\n${initDump.stdout}\nstderr:\n${initDump.stderr}`
    assert.equal(initDump.timedOut, false, initDiag)
    assert.equal(initDump.exitCode, 0, initDiag)

    const addRes = await runDshPlugin({
      profile: PROFILE_NAME,
      args: ['add', '@dsh-bunny/bundle', `--registry=${registry.url}`],
      dirs,
      extraEnv: registry.pnpmEnv(cacheRoot),
      timeoutMs: 120_000,
    })
    bundleInstalled = addRes.exitCode === 0
    return addRes
  }

  it('T17 (Real `dsh plugin add @dsh-bunny/bundle` + `list` + `--dump-config`)', async () => {
    const addRes = await installBunnyBundle()
    assert.ok(addRes, 'expected installBunnyBundle to execute fresh add')
    const addDiag = `exitCode=${addRes.exitCode}\nstdout:\n${addRes.stdout}\nstderr:\n${addRes.stderr}`
    assert.equal(addRes.timedOut, false, addDiag)
    assert.equal(addRes.exitCode, 0, addDiag)
    assertZeroCompatWarnings(addRes.stderr, addDiag)

    // Verify zero version exemptions were required.
    const exemptionsRes = await runDshPlugin({
      profile: PROFILE_NAME,
      args: ['version-exemptions'],
      dirs,
      extraEnv: registry.pnpmEnv(cacheRoot),
    })
    const exDiag = `exemptions exitCode=${exemptionsRes.exitCode}\nstdout:\n${exemptionsRes.stdout}\nstderr:\n${exemptionsRes.stderr}`
    assert.equal(exemptionsRes.exitCode, 0, exDiag)
    assert.deepEqual(JSON.parse(exemptionsRes.stdout.trim()), {}, exDiag)

    // Verify profile package.json dependencies + dsh.profile.bundles.
    const manifestPath = join(profileDir, 'package.json')
    assert.ok(existsSync(manifestPath), `missing profile manifest at ${manifestPath}`)
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
    assert.ok(
      typeof manifest.dependencies?.['@dsh-bunny/bundle'] === 'string',
      `expected @dsh-bunny/bundle in profile dependencies: ${JSON.stringify(manifest.dependencies)}`,
    )
    assert.doesNotMatch(
      manifest.dependencies['@dsh-bunny/bundle'],
      /^workspace:/,
      `unexpected workspace: spec in profile dependencies: ${manifest.dependencies['@dsh-bunny/bundle']}`,
    )
    assert.ok(
      Array.isArray(manifest.dsh?.profile?.bundles)
        && manifest.dsh.profile.bundles.includes('@dsh-bunny/bundle'),
      `expected @dsh-bunny/bundle in dsh.profile.bundles: ${JSON.stringify(manifest.dsh)}`,
    )

    // Verify @dsh-bunny/bundle and all 6 @dsh-bunny/* subpackages are installed in profile node_modules.
    for (const pkgName of ['@dsh-bunny/bundle', ...BUNNY_SUBPACKAGES]) {
      const pkgJsonPath = join(profileDir, 'node_modules', pkgName, 'package.json')
      assert.ok(existsSync(pkgJsonPath), `expected installed package at ${pkgJsonPath}`)
    }

    // Verify @dsh-bunny/bundle installed its Desktop/Web client bundle (dist/client.js) and dsh.client metadata.
    const installedBundleDir = join(profileDir, 'node_modules', '@dsh-bunny/bundle')
    const installedClientPath = join(installedBundleDir, 'dist', 'client.js')
    assert.ok(existsSync(installedClientPath), `expected installed client bundle at ${installedClientPath}`)
    const installedClientSource = await readFile(installedClientPath, 'utf8')
    assert.match(installedClientSource, /__ModuleLoader__/, 'installed dist/client.js missing __ModuleLoader__')
    assert.match(installedClientSource, /@dsh-bunny\/bundle/, 'installed dist/client.js missing @dsh-bunny/bundle id')
    const installedBundleManifest = JSON.parse(await readFile(join(installedBundleDir, 'package.json'), 'utf8'))
    assert.equal(installedBundleManifest.exports?.['./client']?.default, './dist/client.js')
    assert.equal(installedBundleManifest.dsh?.client?.platform, 'web')

    // Verify `dsh plugin --profile <tmp> list --json` reports @dsh-bunny/bundle.
    const listRes = await runDshPlugin({
      profile: PROFILE_NAME,
      args: ['list', '--json'],
      dirs,
      extraEnv: registry.pnpmEnv(cacheRoot),
    })
    const listDiag = `list exitCode=${listRes.exitCode}\nstdout:\n${listRes.stdout}\nstderr:\n${listRes.stderr}`
    assert.equal(listRes.exitCode, 0, listDiag)
    const listData = JSON.parse(listRes.stdout)
    const listEntry = Array.isArray(listData) ? listData[0] : listData
    assert.ok(
      listEntry?.dependencies?.['@dsh-bunny/bundle'],
      `expected @dsh-bunny/bundle in dsh plugin list output:\n${listRes.stdout}`,
    )

    // Verify local offline registry actually served @dsh-bunny/bundle and all 6 subpackages with zero 404s.
    assert.deepEqual(registry.notFoundRequests, [], `unexpected 404s: ${JSON.stringify(registry.notFoundRequests)}`)
    const servedPkgs = new Set(registry.requests.filter((r) => r.status === 200 && r.packageName).map((r) => r.packageName))
    for (const pkgName of ['@dsh-bunny/bundle', ...BUNNY_SUBPACKAGES]) {
      assert.ok(servedPkgs.has(pkgName), `expected local registry to serve ${pkgName}; served: ${[...servedPkgs].join(', ')}`)
    }

    // Verify `dsh --profile <tmp> --dump-config` (NO --patch!) mounts all 7 bunny plugins (6 core + bunny-dashboard) from the installed bundle.
    const dumpRes = await runDshDumpConfig({
      profile: PROFILE_NAME,
      patches: [],
      dirs,
    })
    const dumpDiag = `dump exitCode=${dumpRes.exitCode}\nstdout:\n${dumpRes.stdout}\nstderr:\n${dumpRes.stderr}`
    assert.equal(dumpRes.timedOut, false, dumpDiag)
    assert.equal(dumpRes.exitCode, 0, dumpDiag)
    assertZeroCompatWarnings(dumpRes.stderr, dumpDiag)
    assert.equal(BUNNY_PLUGIN_IDS.length, 7, 'expected 7 BUNNY_PLUGIN_IDS (6 core + bunny-dashboard)')
    for (const pluginId of BUNNY_PLUGIN_IDS) {
      assert.match(dumpRes.stdout, new RegExp(`id: ${pluginId}\\b`), `missing ${pluginId} in --dump-config\n${dumpDiag}`)
    }
  })

  it('T18 (Live Headless Turn from Installed Profile Bundle — NO bunny --patch)', async () => {
    await installBunnyBundle()

    // Confirm BASELINE_PATCH only mounts mock LLM / MCP fixtures and NEVER mounts dsh-bunny.
    const baselinePatchText = await readFile(BASELINE_PATCH, 'utf8')
    assert.doesNotMatch(baselinePatchText, /dsh-bunny|bunny-state|smart-retry/, 'baseline.patch.yml must not mount bunny plugins')

    const requestLogPath = join(dirs.root, 't18-requests.jsonl')
    const ledgerMarker = 'T18_INSTALLED_BUNDLE_LEDGER_MARKER_7741'
    const memoryMarker = 'T18_INSTALLED_BUNDLE_MEMORY_MARKER_8852'

    const res = await runDshHeadless({
      profile: PROFILE_NAME,
      patches: [BASELINE_PATCH],
      dirs,
      requestLogPath,
      prompt: 'Update ledger, remember an install-mode fact, and run a heartbeat check from the installed bundle.',
      script: {
        routes: [
          {
            name: 'verifier',
            match: { userIncludes: 'independent, read-only Delivery Verifier' },
            steps: [{ json: { passed: true, issues: [], requiredFixes: [] } }],
          },
        ],
        steps: [
          {
            toolCalls: [
              {
                id: 't18-ledger-update',
                name: 'bunny_ledger_update',
                arguments: {
                  goal: 'Verify installed @dsh-bunny/bundle live turn',
                  planSteps: [
                    { id: 's1', title: 'Execute installed bunny tools live', status: 'done', required: true },
                  ],
                  completed: ['Installed @dsh-bunny/bundle via dsh plugin add'],
                  notes: ledgerMarker,
                },
              },
              {
                id: 't18-memory-remember',
                name: 'bunny_memory_remember',
                arguments: {
                  kind: 'profile',
                  scope: 'repo',
                  category: 'fact',
                  key: 'installed_bundle_mode',
                  value: memoryMarker,
                  provenance: 'user_explicit',
                },
              },
            ],
          },
          {
            toolCalls: [
              {
                id: 't18-heartbeat-check',
                name: 'bunny_heartbeat_check',
                arguments: {},
              },
            ],
          },
          {
            text: 'T18 live headless turn succeeded via installed @dsh-bunny/bundle.',
          },
        ],
      },
    })

    const diag = `exitCode=${res.exitCode}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`
    assert.equal(res.timedOut, false, diag)
    assert.equal(res.exitCode, 0, diag)
    assertZeroCompatWarnings(res.stderr, diag)

    const toolResults = res.events.filter((e) => e.type === 'tool_result')
    assert.equal(toolResults.length, 3, `expected 3 tool_result events\n${diag}`)
    for (const tr of toolResults) {
      assert.equal(tr.status, 'completed', `tool ${tr.callId} failed: ${JSON.stringify(tr)}\n${diag}`)
    }

    const ledgerRes = toolResults.find((tr) => tr.callId === 't18-ledger-update')
    assert.ok(ledgerRes, diag)
    assert.match(String(ledgerRes.result), new RegExp(ledgerMarker), diag)

    const memoryRes = toolResults.find((tr) => tr.callId === 't18-memory-remember')
    assert.ok(memoryRes, diag)
    assert.match(String(memoryRes.result), /installed_bundle_mode|stored|saved|remember/i, diag)

    const heartbeatRes = toolResults.find((tr) => tr.callId === 't18-heartbeat-check')
    assert.ok(heartbeatRes, diag)
    assert.match(String(heartbeatRes.result), /heartbeat|silent|all[- ]clear|status|anomal|digest|check/i, diag)

    // Verify dynamic context injection from installed bunny-state and bunny-steward on subsequent LLM call.
    const leadReqs = res.requestLog.filter((r) => r.purpose === null && r.route === 'default')
    assert.ok(leadReqs.length >= 2, `expected >=2 lead requests, got ${leadReqs.length}\n${diag}`)
    const secondPrompt = `${leadReqs[1].systemText}\n${leadReqs[1].combinedMessagesText}`
    assert.match(secondPrompt, /Work Ledger \(Bunny State\)/, `missing Work Ledger injection\n${secondPrompt}`)
    assert.match(secondPrompt, new RegExp(ledgerMarker), `missing ledger marker in injected context`)

    // Verify durable persistence under $DSH_HOME from installed plugins.
    const ledgerFiles = await readPersistedDomainFiles(dirs.home, 'bunny_work_ledger')
    assert.ok(
      ledgerFiles.some((f) => f.content.includes(ledgerMarker)),
      `expected persisted bunny_work_ledger containing ${ledgerMarker}; found: ${ledgerFiles.map((f) => f.path).join(', ')}`,
    )
    const memoryFiles = await readPersistedDomainFiles(dirs.home, 'bunny_personal_memory')
    assert.ok(
      memoryFiles.some((f) => f.content.includes(memoryMarker)),
      `expected persisted bunny_personal_memory containing ${memoryMarker}; found: ${memoryFiles.map((f) => f.path).join(', ')}`,
    )
    const heartbeatFiles = await readPersistedDomainFiles(dirs.home, 'bunny_heartbeat_state')
    assert.ok(
      heartbeatFiles.length > 0,
      `expected persisted bunny_heartbeat_state under ${dirs.home}`,
    )
  })

  it('T19 (Co-install `dsh-smart-retry` + Clean Uninstall `dsh plugin remove @dsh-bunny/bundle`)', async () => {
    await installBunnyBundle()

    // 1. Co-install dsh-smart-retry alongside @dsh-bunny/bundle via real `dsh plugin add`.
    const addRetryRes = await runDshPlugin({
      profile: PROFILE_NAME,
      args: ['add', 'dsh-smart-retry', `--registry=${registry.url}`],
      dirs,
      extraEnv: registry.pnpmEnv(cacheRoot),
      timeoutMs: 120_000,
    })
    const addRetryDiag = `addRetry exitCode=${addRetryRes.exitCode}\nstdout:\n${addRetryRes.stdout}\nstderr:\n${addRetryRes.stderr}`
    assert.equal(addRetryRes.timedOut, false, addRetryDiag)
    assert.equal(addRetryRes.exitCode, 0, addRetryDiag)
    assertZeroCompatWarnings(addRetryRes.stderr, addRetryDiag)

    const manifestAfterCoInstall = JSON.parse(await readFile(join(profileDir, 'package.json'), 'utf8'))
    assert.ok(manifestAfterCoInstall.dependencies?.['@dsh-bunny/bundle'], 'expected @dsh-bunny/bundle in dependencies')
    assert.ok(manifestAfterCoInstall.dependencies?.['dsh-smart-retry'], 'expected dsh-smart-retry in dependencies')
    assert.ok(
      manifestAfterCoInstall.dsh?.profile?.bundles?.includes('@dsh-bunny/bundle'),
      'expected @dsh-bunny/bundle in dsh.profile.bundles',
    )
    assert.ok(
      manifestAfterCoInstall.dsh?.profile?.bundles?.includes('dsh-smart-retry'),
      'expected dsh-smart-retry in dsh.profile.bundles',
    )

    // Verify --dump-config shows smart-retry alongside all 7 bunny plugins (6 core + bunny-dashboard).
    const coDumpRes = await runDshDumpConfig({
      profile: PROFILE_NAME,
      patches: [],
      dirs,
    })
    const coDumpDiag = `coDump exitCode=${coDumpRes.exitCode}\nstdout:\n${coDumpRes.stdout}\nstderr:\n${coDumpRes.stderr}`
    assert.equal(coDumpRes.timedOut, false, coDumpDiag)
    assert.equal(coDumpRes.exitCode, 0, coDumpDiag)
    assertZeroCompatWarnings(coDumpRes.stderr, coDumpDiag)
    assert.match(coDumpRes.stdout, /id: smart-retry\b/, `missing smart-retry in --dump-config\n${coDumpDiag}`)
    for (const pluginId of BUNNY_PLUGIN_IDS) {
      assert.match(coDumpRes.stdout, new RegExp(`id: ${pluginId}\\b`), `missing ${pluginId} after co-install\n${coDumpDiag}`)
    }

    // 2. Cleanly uninstall @dsh-bunny/bundle via real `dsh plugin remove`.
    const removeRes = await runDshPlugin({
      profile: PROFILE_NAME,
      args: ['remove', '@dsh-bunny/bundle'],
      dirs,
      extraEnv: registry.pnpmEnv(cacheRoot),
      timeoutMs: 120_000,
    })
    const removeDiag = `remove exitCode=${removeRes.exitCode}\nstdout:\n${removeRes.stdout}\nstderr:\n${removeRes.stderr}`
    assert.equal(removeRes.timedOut, false, removeDiag)
    assert.equal(removeRes.exitCode, 0, removeDiag)
    assertZeroCompatWarnings(removeRes.stderr, removeDiag)

    // Verify @dsh-bunny/bundle is gone from dependencies and dsh.profile.bundles while dsh-smart-retry stays.
    const manifestAfterRemove = JSON.parse(await readFile(join(profileDir, 'package.json'), 'utf8'))
    assert.equal(
      manifestAfterRemove.dependencies?.['@dsh-bunny/bundle'],
      undefined,
      `expected @dsh-bunny/bundle removed from dependencies: ${JSON.stringify(manifestAfterRemove.dependencies)}`,
    )
    assert.ok(
      manifestAfterRemove.dependencies?.['dsh-smart-retry'],
      `expected dsh-smart-retry preserved in dependencies: ${JSON.stringify(manifestAfterRemove.dependencies)}`,
    )
    assert.equal(
      manifestAfterRemove.dsh?.profile?.bundles?.includes('@dsh-bunny/bundle'),
      false,
      `expected @dsh-bunny/bundle removed from dsh.profile.bundles: ${JSON.stringify(manifestAfterRemove.dsh)}`,
    )
    assert.equal(
      manifestAfterRemove.dsh?.profile?.bundles?.includes('dsh-smart-retry'),
      true,
      `expected dsh-smart-retry preserved in dsh.profile.bundles: ${JSON.stringify(manifestAfterRemove.dsh)}`,
    )

    // Verify --dump-config no longer contains any bunny-* plugins while smart-retry remains intact.
    const postRemoveDump = await runDshDumpConfig({
      profile: PROFILE_NAME,
      patches: [],
      dirs,
    })
    const postRemoveDiag = `postRemoveDump exitCode=${postRemoveDump.exitCode}\nstdout:\n${postRemoveDump.stdout}\nstderr:\n${postRemoveDump.stderr}`
    assert.equal(postRemoveDump.timedOut, false, postRemoveDiag)
    assert.equal(postRemoveDump.exitCode, 0, postRemoveDiag)
    assertZeroCompatWarnings(postRemoveDump.stderr, postRemoveDiag)
    assert.match(postRemoveDump.stdout, /id: smart-retry\b/, `smart-retry missing after removing bunny\n${postRemoveDiag}`)
    for (const pluginId of BUNNY_PLUGIN_IDS) {
      assert.doesNotMatch(
        postRemoveDump.stdout,
        new RegExp(`id: ${pluginId}\\b`),
        `stale ${pluginId} remained after remove\n${postRemoveDiag}`,
      )
    }

    // Verify zero 404s across the entire offline registry session.
    assert.deepEqual(registry.notFoundRequests, [], `unexpected 404s: ${JSON.stringify(registry.notFoundRequests)}`)
  })
})
