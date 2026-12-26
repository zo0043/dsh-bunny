import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  BUNDLE_NAME,
  BUNDLE_PLUGINS,
  loadBundlePatch,
  name,
  parseBundlePatchYaml,
  PATCH_PATH,
} from '../dist/index.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const bundleRoot = resolve(__dirname, '..')
const pkgJsonPath = resolve(bundleRoot, 'package.json')

const EXPECTED_PLUGIN_ORDER = [
  { id: 'bunny-state', pkg: '@dsh-bunny/state' },
  { id: 'bunny-guard', pkg: '@dsh-bunny/guard' },
  { id: 'bunny-steward', pkg: '@dsh-bunny/steward' },
  { id: 'bunny-verifier', pkg: '@dsh-bunny/verifier' },
  { id: 'bunny-hive', pkg: '@dsh-bunny/hive' },
]

test('@dsh-bunny/bundle package.json complies with DSH 0.4.0-alpha.1 DshPackageManifest', () => {
  assert.equal(name, 'bunny-bundle')
  assert.equal(BUNDLE_NAME, '@dsh-bunny/bundle')

  const manifest = JSON.parse(readFileSync(pkgJsonPath, 'utf8'))
  assert.equal(manifest.name, '@dsh-bunny/bundle')
  assert.equal(manifest.type, 'module')
  assert.equal(manifest.engines?.dsh, '>=0.4.0-alpha.1 <0.5.0')
  assert.equal(manifest.dsh?.bundle?.patch, './cordis.patch.yml')

  // Exports include '.', './package.json', './cordis.patch.yml'
  assert.ok(manifest.exports?.['.'], 'expected "." export')
  assert.equal(manifest.exports?.['./package.json'], './package.json')
  assert.equal(manifest.exports?.['./cordis.patch.yml'], './cordis.patch.yml')

  // Published files include dist and cordis.patch.yml
  assert.ok(Array.isArray(manifest.files))
  assert.ok(manifest.files.includes('dist'))
  assert.ok(manifest.files.includes('cordis.patch.yml'))

  // Dependencies list all 5 @dsh-bunny plugin packages
  for (const { pkg } of EXPECTED_PLUGIN_ORDER) {
    assert.ok(manifest.dependencies?.[pkg], `missing dependency ${pkg} in bundle package.json`)
  }
})

test('cordis.patch.yml mounts all 5 plugins in dependency order and every config validates against its real Schemastery Config', async () => {
  const loaded = loadBundlePatch()
  assert.equal(loaded.path, PATCH_PATH)
  assert.equal(loaded.operations.length, 1)
  assert.equal(loaded.plugins.length, 5)
  assert.equal(BUNDLE_PLUGINS.length, 5)

  assert.deepEqual(
    loaded.plugins.map(p => ({ id: p.id, pkg: p.name })),
    EXPECTED_PLUGIN_ORDER,
  )
  assert.deepEqual(
    BUNDLE_PLUGINS.map(p => ({ id: p.id, pkg: p.name })),
    EXPECTED_PLUGIN_ORDER,
  )

  // Validate every entry resolves to its real workspace package and its config passes Schemastery Config()
  for (const entry of loaded.plugins) {
    const mod = await import(entry.name)
    assert.equal(mod.name, entry.id, `plugin ${entry.name} exported name "${mod.name}" != patch id "${entry.id}"`)
    assert.equal(typeof mod.apply, 'function', `plugin ${entry.name} missing apply()`)
    assert.equal(typeof mod.Config, 'function', `plugin ${entry.name} missing Schemastery Config`)

    // Invoke real Schemastery validation on the patch config
    const parsed = mod.Config(entry.config ?? {})
    assert.ok(parsed && typeof parsed === 'object', `Config() failed for ${entry.name}`)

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
