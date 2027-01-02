import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  apply,
  BUNDLE_NAME,
  BUNDLE_PLUGINS,
  inject,
  loadBundlePatch,
  name,
  parseBundlePatchYaml,
  PATCH_PATH,
} from '../dist/index.js'
import { satisfies as semverSatisfies } from '../../../scripts/lib/semver-range.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const bundleRoot = resolve(__dirname, '..')
const repoRoot = resolve(bundleRoot, '../..')
const pkgJsonPath = resolve(bundleRoot, 'package.json')

const CORE_PLUGIN_ORDER = [
  { id: 'bunny-state', pkg: '@dsh-bunny/state' },
  { id: 'bunny-guard', pkg: '@dsh-bunny/guard' },
  { id: 'bunny-steward', pkg: '@dsh-bunny/steward' },
  { id: 'bunny-verifier', pkg: '@dsh-bunny/verifier' },
  { id: 'bunny-hive', pkg: '@dsh-bunny/hive' },
  { id: 'bunny-heartbeat', pkg: '@dsh-bunny/heartbeat' },
]

const EXPECTED_PLUGIN_ORDER = [
  ...CORE_PLUGIN_ORDER,
  { id: 'bunny-dashboard', pkg: '@dsh-bunny/bundle' },
]

async function loadEvaluatePluginCompatibility() {
  const dshRoot = process.env.DSH_REPO_PATH
    ? resolve(process.env.DSH_REPO_PATH)
    : process.env.DSH_HARNESS_ROOT
      ? resolve(process.env.DSH_HARNESS_ROOT)
      : resolve(repoRoot, '../deepseek-harness')
  const compatPath = resolve(dshRoot, 'packages/boot/app-boot/src/plugin-compatibility.ts')
  if (existsSync(compatPath)) {
    try {
      const mod = await import(pathToFileURL(compatPath).href)
      if (typeof mod.evaluatePluginCompatibility === 'function') {
        return mod.evaluatePluginCompatibility
      }
    } catch {
      // Fall through to pure-JS evaluator when DSH node_modules is not installed
    }
  }
  return (manifest, exemptions = {}, runtimeVersion) => {
    const range = manifest.engines?.dsh
    if (typeof range !== 'string' || !semverSatisfies(runtimeVersion, range, { includePrerelease: true })) {
      const key = `${manifest.name}@${manifest.version}`
      const exempted = Object.hasOwn(exemptions, key) && exemptions[key]?.includes(runtimeVersion) === true
      return {
        name: manifest.name,
        version: manifest.version,
        runtimeVersion,
        requirements: { 'engines.dsh': range },
        exempted,
      }
    }
    return undefined
  }
}

test('@dsh-bunny/bundle package.json complies with DSH 0.3 + 0.4 dual-compatibility Host+Client DshPackageManifest', () => {
  assert.equal(name, 'bunny-dashboard')
  assert.deepEqual(inject, [])
  assert.equal(typeof apply, 'function')
  assert.equal(BUNDLE_NAME, '@dsh-bunny/bundle')

  const manifest = JSON.parse(readFileSync(pkgJsonPath, 'utf8'))
  assert.equal(manifest.name, '@dsh-bunny/bundle')
  assert.equal(manifest.type, 'module')
  assert.equal(manifest.engines?.dsh, '>=0.3.0-rc.3 <0.5.0')
  assert.equal(manifest.dsh?.bundle?.patch, './cordis.patch.yml')
  assert.equal(manifest.dsh?.client?.platform, 'web')
  assert.deepEqual(manifest.dsh?.client?.inject, [
    '@deepseek-ai/dsh-client-locale',
    '@deepseek-ai/dsh-client-ui-slots',
  ])

  // Exports include '.', './client', './package.json', './cordis.patch.yml'
  assert.ok(manifest.exports?.['.'], 'expected "." export')
  assert.equal(manifest.exports?.['./client']?.default, './dist/client.js')
  assert.equal(manifest.exports?.['./package.json'], './package.json')
  assert.equal(manifest.exports?.['./cordis.patch.yml'], './cordis.patch.yml')

  // Published files include dist and cordis.patch.yml
  assert.ok(Array.isArray(manifest.files))
  assert.ok(manifest.files.includes('dist'))
  assert.ok(manifest.files.includes('cordis.patch.yml'))
  assert.ok(manifest.files.includes('LICENSE'))

  // PeerDependencies include @deepseek-ai/cordis >=4.2.1 <5.0.0
  assert.equal(manifest.peerDependencies?.['@deepseek-ai/cordis'], '>=4.2.1 <5.0.0')

  // Dependencies list all 6 core @dsh-bunny plugin packages
  for (const { pkg } of CORE_PLUGIN_ORDER) {
    assert.ok(manifest.dependencies?.[pkg], `missing dependency ${pkg} in bundle package.json`)
  }

  // dist/client.js must stay in sync with client/client.js
  const srcClient = readFileSync(resolve(bundleRoot, 'client/client.js'), 'utf8')
  const distClient = readFileSync(resolve(bundleRoot, 'dist/client.js'), 'utf8')
  assert.equal(distClient, srcClient, 'dist/client.js must match client/client.js')
})

test('all 7 publishable @dsh-bunny/* manifests pass DSH evaluatePluginCompatibility for 0.3 (>=0.3.0-rc.3) & 0.4 (<0.5.0) and reject out-of-range versions', async () => {
  const evaluatePluginCompatibility = await loadEvaluatePluginCompatibility()
  assert.equal(typeof evaluatePluginCompatibility, 'function')

  const packagesRoot = resolve(bundleRoot, '..')
  const publishableDirs = ['state', 'guard', 'steward', 'verifier', 'hive', 'heartbeat', 'bundle']
  const mustPassVersions = [
    '0.3.0-rc.3',
    '0.3.0-rc.4',
    '0.3.0-rc.5',
    '0.3.0',
    '0.4.0-alpha.1',
    '0.4.0-alpha.3',
    '0.4.0-rc.1',
    '0.4.0',
  ]
  const mustRejectVersions = [
    '0.2.3-alpha.4',
    '0.3.0-rc.2',
    '0.5.0',
    '0.5.1',
    '1.0.0',
  ]

  for (const dir of publishableDirs) {
    const manifestPath = resolve(packagesRoot, dir, 'package.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    assert.equal(
      manifest.engines?.dsh,
      '>=0.3.0-rc.3 <0.5.0',
      `${manifest.name} must declare engines.dsh ">=0.3.0-rc.3 <0.5.0"`,
    )

    // Verify shared peerDependencies / dependencies cover both DSH 0.3 and 0.4
    if (dir !== 'bundle') {
      assert.equal(
        manifest.peerDependencies?.['@deepseek-ai/cordis'],
        '^4.2.0',
        `${manifest.name} peerDependencies[@deepseek-ai/cordis] must cover 4.2.1+`,
      )
      assert.equal(
        manifest.dependencies?.['@deepseek-ai/schemastery'],
        '^3.20.1',
        `${manifest.name} dependencies[@deepseek-ai/schemastery] must cover 3.20.1+`,
      )
      if (manifest.dependencies?.zod !== undefined) {
        assert.equal(manifest.dependencies.zod, '^4.0.0', `${manifest.name} zod range must cover 4.6.6+`)
      }
    }

    for (const version of mustPassVersions) {
      const issue = evaluatePluginCompatibility(manifest, {}, version)
      assert.equal(
        issue,
        undefined,
        `expected ${manifest.name} to be compatible with DSH ${version}, got ${JSON.stringify(issue)}`,
      )
    }

    for (const version of mustRejectVersions) {
      const issue = evaluatePluginCompatibility(manifest, {}, version)
      assert.ok(issue, `expected ${manifest.name} to be rejected on DSH ${version}`)
      assert.equal(issue.runtimeVersion, version)
      assert.equal(issue.requirements['engines.dsh'], '>=0.3.0-rc.3 <0.5.0')
      assert.equal(issue.exempted, false)
    }
  }
})

test('cordis.patch.yml mounts all 6 core plugins + bunny-dashboard in dependency order and core configs validate against Schemastery Config', async () => {
  const loaded = loadBundlePatch()
  assert.equal(loaded.path, PATCH_PATH)
  assert.equal(loaded.operations.length, 1)
  assert.equal(loaded.plugins.length, 7)
  assert.equal(BUNDLE_PLUGINS.length, 7)

  assert.deepEqual(
    loaded.plugins.map(p => ({ id: p.id, pkg: p.name })),
    EXPECTED_PLUGIN_ORDER,
  )
  assert.deepEqual(
    BUNDLE_PLUGINS.map(p => ({ id: p.id, pkg: p.name })),
    EXPECTED_PLUGIN_ORDER,
  )

  // Verify BUNDLE_PLUGINS defaults stay strictly aligned with cordis.patch.yml
  for (let i = 0; i < loaded.plugins.length; i += 1) {
    assert.deepEqual(loaded.plugins[i].config, BUNDLE_PLUGINS[i].config)
  }

  // Validate every entry resolves to its real workspace package and core configs pass Schemastery Config()
  const expectedVolatileFieldCounts = {
    '@dsh-bunny/state': 16,
    '@dsh-bunny/guard': 14,
    '@dsh-bunny/steward': 8,
    '@dsh-bunny/verifier': 12,
    '@dsh-bunny/hive': 6,
    '@dsh-bunny/heartbeat': 11,
  }
  const expectedNewFieldsByPlugin = {
    '@dsh-bunny/state': [
      'minPruneSavingsChars',
      'contextOffloadMaxEntries',
      'personalMemoryEnabled',
      'maxMemoryContextChars',
      'autoConsolidateEpisodes',
      'requireHumanApprovalForMemoryUnquarantine',
      'memoryTtlDays',
      'memoryMaxEntriesPerScope',
      'memoryEmbeddingWeight',
      'memoryConflictStrategy',
    ],
    '@dsh-bunny/guard': [
      'requireHumanApprovalForAdminTools',
      'reconcileRequiredNeverExpires',
      'enforceLethalTrifecta',
      'maxRetainedReceipts',
    ],
    '@dsh-bunny/steward': ['enableSessionAllowlist', 'maxInterruptionsPerHour'],
    '@dsh-bunny/verifier': ['blindToAssistantProse', 'reworkOnSeverity', 'runChecksInParallel'],
    '@dsh-bunny/hive': ['maxSeatsPerRoom', 'enforceSeatWriteScope', 'maxRetainedRooms'],
    '@dsh-bunny/heartbeat': [
      'enabled',
      'intervalMs',
      'maxInterruptionsPerHour',
      'quietHours',
      'allowCriticalDuringQuietHours',
      'deliverToIm',
    ],
  }

  for (const entry of loaded.plugins) {
    const mod = await import(entry.name)
    assert.equal(mod.name, entry.id, `plugin ${entry.name} exported name "${mod.name}" != patch id "${entry.id}"`)
    assert.equal(typeof mod.apply, 'function', `plugin ${entry.name} missing apply()`)

    if (entry.name === '@dsh-bunny/bundle') {
      assert.deepEqual(mod.inject, [], 'bunny-dashboard must declare zero hard inject deps')
      continue
    }

    assert.equal(typeof mod.Config, 'function', `plugin ${entry.name} missing Schemastery Config`)

    // Every live-editable Config field must declare `.volatile()` for DSH volatileForm(Config)
    const schemaDict = mod.Config.dict ?? {}
    assert.equal(
      Object.keys(schemaDict).length,
      expectedVolatileFieldCounts[entry.name],
      `unexpected volatile Config field count for ${entry.name}`,
    )
    for (const [fieldName, fieldSchema] of Object.entries(schemaDict)) {
      assert.equal(
        fieldSchema?.meta?.volatile,
        true,
        `expected ${entry.name} Config.dict.${fieldName}.meta.volatile === true`,
      )
    }

    // Invoke real Schemastery validation on the patch config
    const parsed = mod.Config(entry.config ?? {})
    assert.ok(parsed && typeof parsed === 'object', `Config() failed for ${entry.name}`)

    // Confirm Phase 1 + Phase 2 + Phase 3 + Wave 1 upgraded fields exist on the parsed Config
    for (const fieldName of expectedNewFieldsByPlugin[entry.name] ?? []) {
      assert.ok(fieldName in parsed, `expected upgraded field "${fieldName}" on ${entry.name} Config`)
    }

    // Confirm every configured key in cordis.patch.yml matches the parsed volatile value
    for (const [k, expectedVal] of Object.entries(entry.config ?? {})) {
      assert.ok(k in parsed, `config key "${k}" missing from parsed Config of ${entry.name}`)
      const actualVal = typeof parsed[k]?.get === 'function' ? parsed[k].get() : parsed[k]
      assert.deepEqual(actualVal, expectedVal, `config key "${k}" mismatch for ${entry.name}`)
    }
  }
})

test('parseBundlePatchYaml rejects malformed or incomplete entries cleanly', () => {
  assert.throws(
    () => parseBundlePatchYaml('not-an-insert: true\n'),
    /Unexpected YAML content before "- insert:"/,
  )
  assert.throws(
    () => parseBundlePatchYaml('- insert:\n    - id: missing-name\n'),
    /Incomplete cordis\.patch\.yml entry/,
  )
})
