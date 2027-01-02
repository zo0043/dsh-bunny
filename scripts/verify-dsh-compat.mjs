#!/usr/bin/env node
/**
 * Upstream DeepSeek Harness compatibility verifier for all 7 `@dsh-bunny/*` packages.
 *
 * Uses ONLY `dsh-bunny`'s own `node_modules` plus pure TypeScript/JSON source files
 * from a DeepSeek Harness checkout (`DSH_REPO_PATH`, defaulting to sibling
 * `../deepseek-harness`). Requires ZERO `pnpm install` inside `deepseek-harness` and
 * ZERO Rust native addons (`system.node`), so CI can validate shallow checkouts of
 * both `dsh-v0.3.0-rc.5` and `dsh-v0.4.0-rc.1` in seconds.
 */

import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import { dirname, resolve } from 'node:path'
import * as nodeUrl from 'node:url'
import { fileURLToPath, pathToFileURL } from 'node:url'
import * as cosmokit from '@deepseek-ai/cosmokit'
import schemastery from '@deepseek-ai/schemastery'
import ts from 'typescript'
import * as zod from 'zod'
import semverShim from './lib/semver-range.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(__dirname, '..')

const PUBLISHABLE_DIRS = ['state', 'guard', 'steward', 'verifier', 'hive', 'heartbeat', 'bundle']
const RUNTIME_PLUGIN_SPECS = [
  { dir: 'state', pkg: '@dsh-bunny/state', id: 'bunny-state', service: 'bunnyState' },
  { dir: 'guard', pkg: '@dsh-bunny/guard', id: 'bunny-guard', service: 'bunnyGuard' },
  { dir: 'steward', pkg: '@dsh-bunny/steward', id: 'bunny-steward', service: 'bunnySteward' },
  { dir: 'verifier', pkg: '@dsh-bunny/verifier', id: 'bunny-verifier', service: 'bunnyVerifier' },
  { dir: 'hive', pkg: '@dsh-bunny/hive', id: 'bunny-hive', service: 'bunnyHive' },
  { dir: 'heartbeat', pkg: '@dsh-bunny/heartbeat', id: 'bunny-heartbeat', service: 'bunnyHeartbeat' },
]

const COMPAT_PASS_VERSIONS = [
  '0.3.0-rc.3',
  '0.3.0-rc.4',
  '0.3.0-rc.5',
  '0.3.0',
  '0.4.0-alpha.1',
  '0.4.0-alpha.3',
  '0.4.0-rc.1',
  '0.4.0',
]

const COMPAT_REJECT_VERSIONS = [
  '0.2.3-alpha.4',
  '0.3.0-rc.2',
  '0.5.0',
  '1.0.0',
]

function esmCompatDefault(value) {
  return { __esModule: true, default: value, ...(typeof value === 'object' && value !== null ? value : {}) }
}

const dshTsModuleCache = new Map()

/**
 * Transpile and evaluate a pure TypeScript file from the upstream DSH checkout
 * using `dsh-bunny`'s TypeScript compiler and injected module bindings.
 * Preserves `import.meta.url` so relative manifest reads work identically, and
 * automatically resolves relative `.ts` sibling imports.
 *
 * @param {string} filePath
 * @param {(specifier: string) => unknown} resolveModule
 */
function loadDshTsModule(filePath, resolveModule) {
  const canonicalPath = resolve(filePath)
  if (dshTsModuleCache.has(canonicalPath)) {
    return dshTsModuleCache.get(canonicalPath)
  }
  if (!fs.existsSync(canonicalPath)) {
    throw new Error(`Expected DSH source file not found: ${canonicalPath}`)
  }
  const rawSource = fs.readFileSync(canonicalPath, 'utf8')
  const fileUrl = pathToFileURL(canonicalPath).href
  const sourceWithMetaUrl = rawSource.replace(/\bimport\.meta\.url\b/g, JSON.stringify(fileUrl))

  const { outputText } = ts.transpileModule(sourceWithMetaUrl, {
    fileName: canonicalPath,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
      isolatedModules: true,
    },
  })

  const moduleObj = { exports: {} }
  dshTsModuleCache.set(canonicalPath, moduleObj.exports)

  const customRequire = specifier => {
    if (specifier === 'node:fs' || specifier === 'fs') return esmCompatDefault(fs)
    if (specifier === 'node:url' || specifier === 'url') return esmCompatDefault(nodeUrl)
    const resolved = resolveModule(specifier)
    if (resolved !== undefined) return resolved
    if (specifier.startsWith('./') || specifier.startsWith('../')) {
      const base = resolve(dirname(canonicalPath), specifier)
      const candidates = [
        base,
        base.endsWith('.js') ? `${base.slice(0, -3)}.ts` : `${base}.ts`,
        resolve(base, 'index.ts'),
      ]
      for (const candidate of candidates) {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          return loadDshTsModule(candidate, resolveModule)
        }
      }
    }
    throw new Error(`Unresolved import "${specifier}" while loading DSH module ${canonicalPath}`)
  }

  const evaluator = new Function('exports', 'module', 'require', '__filename', '__dirname', outputText)
  evaluator(moduleObj.exports, moduleObj, customRequire, canonicalPath, dirname(canonicalPath))
  dshTsModuleCache.set(canonicalPath, moduleObj.exports)
  return moduleObj.exports
}

function resolveDshRepoPath() {
  const configured = process.env.DSH_REPO_PATH
  const candidate = configured ? resolve(configured) : resolve(REPO_ROOT, '../deepseek-harness')
  const compatFile = resolve(candidate, 'packages/boot/app-boot/src/plugin-compatibility.ts')
  if (!fs.existsSync(candidate) || !fs.existsSync(compatFile)) {
    const hint = configured
      ? `DSH_REPO_PATH="${configured}" (resolved to "${candidate}")`
      : `default sibling path "${candidate}"`
    throw new Error(
      `DeepSeek Harness checkout not found at ${hint}.\n`
      + 'Set DSH_REPO_PATH=/path/to/deepseek-harness pointing to a checkout of deepseek-ai/deepseek-harness and re-run.',
    )
  }
  return candidate
}

async function loadUpstreamCompatibility(dshRoot) {
  const compatPath = resolve(dshRoot, 'packages/boot/app-boot/src/plugin-compatibility.ts')
  try {
    const directMod = await import(pathToFileURL(compatPath).href)
    if (
      typeof directMod.evaluatePluginCompatibility === 'function'
      && typeof directMod.getDshRuntimeVersion === 'function'
    ) {
      return {
        mode: 'direct-import',
        evaluatePluginCompatibility: directMod.evaluatePluginCompatibility,
        getDshRuntimeVersion: directMod.getDshRuntimeVersion,
      }
    }
  } catch (err) {
    if (err?.code !== 'ERR_MODULE_NOT_FOUND') {
      throw err
    }
  }

  const transpiled = loadDshTsModule(compatPath, specifier => {
    if (specifier === 'semver') return esmCompatDefault(semverShim)
    return undefined
  })
  assert.equal(typeof transpiled.evaluatePluginCompatibility, 'function')
  assert.equal(typeof transpiled.getDshRuntimeVersion, 'function')
  return {
    mode: 'lightweight-transpile',
    evaluatePluginCompatibility: transpiled.evaluatePluginCompatibility,
    getDshRuntimeVersion: transpiled.getDshRuntimeVersion,
  }
}

function loadUpstreamSettingsValidators(dshRoot) {
  const redactPath = resolve(dshRoot, 'packages/settings/settings/src/redact.ts')
  const schemaPath = resolve(dshRoot, 'packages/settings/settings/src/schema.ts')
  const redactMod = fs.existsSync(redactPath)
    ? loadDshTsModule(redactPath, () => undefined)
    : { redactSecrets: (_node, value) => ({ value, secrets: [] }) }

  const schemaMod = loadDshTsModule(schemaPath, specifier => {
    if (specifier === './redact.ts' || specifier === './redact.js' || specifier === './redact') {
      return redactMod
    }
    if (specifier === '@deepseek-ai/schemastery') return esmCompatDefault(schemastery)
    if (specifier === '@deepseek-ai/cosmokit') return esmCompatDefault(cosmokit)
    return undefined
  })
  assert.equal(typeof schemaMod.volatileForm, 'function', 'upstream volatileForm missing')
  assert.equal(typeof schemaMod.plainConfig, 'function', 'upstream plainConfig missing')
  assert.equal(typeof schemaMod.isVolatilePath, 'function', 'upstream isVolatilePath missing')
  return schemaMod
}

function loadUpstreamStorageValidators(dshRoot) {
  const backendPath = resolve(dshRoot, 'packages/storage/storage/src/backend.ts')
  const specPath = resolve(dshRoot, 'packages/storage/storage-domain/src/spec.ts')

  const backendMod = loadDshTsModule(backendPath, () => undefined)
  assert.ok(backendMod.UNIT_NAME_RE instanceof RegExp, 'upstream UNIT_NAME_RE missing')

  const specMod = loadDshTsModule(specPath, specifier => {
    if (specifier === '@deepseek-ai/dsh-storage') return backendMod
    if (specifier === 'zod') return esmCompatDefault(zod)
    return undefined
  })
  assert.equal(typeof specMod.defineDomain, 'function', 'upstream defineDomain missing')
  return {
    UNIT_NAME_RE: backendMod.UNIT_NAME_RE,
    defineDomain: specMod.defineDomain,
  }
}

function loadUpstreamToolValidators(dshRoot) {
  const valuesPath = resolve(dshRoot, 'packages/util/values/src/index.ts')
  const jsonSchemaPath = resolve(dshRoot, 'packages/core/tools/src/json-schema.ts')
  const errorCodesPath = resolve(dshRoot, 'packages/core/tools/src/error-codes.ts')
  const contractsPath = resolve(dshRoot, 'packages/core/tools/src/contracts.ts')
  const entriesPath = resolve(dshRoot, 'packages/core/tools/src/entries.ts')

  class MinimalHarnessError extends Error {
    constructor(message, code) {
      super(message)
      this.name = 'HarnessError'
      this.code = code
    }
  }
  const minimalLlmMod = { HarnessError: MinimalHarnessError }
  const minimalScopeMod = {
    AnonymousEntries: class AnonymousEntries {},
    NamedEntries: class NamedEntries {},
  }

  const valuesMod = loadDshTsModule(valuesPath, () => undefined)
  const jsonSchemaMod = loadDshTsModule(jsonSchemaPath, specifier => {
    if (specifier === '@deepseek-ai/dsh-llm') return minimalLlmMod
    if (specifier === '@deepseek-ai/dsh-util-values') return valuesMod
    return undefined
  })
  const errorCodesMod = loadDshTsModule(errorCodesPath, () => undefined)
  const contractsMod = loadDshTsModule(contractsPath, specifier => {
    if (specifier === '@deepseek-ai/dsh-llm') return minimalLlmMod
    if (specifier === './error-codes.ts' || specifier === './error-codes.js' || specifier === './error-codes') {
      return errorCodesMod
    }
    return undefined
  })
  const entriesMod = loadDshTsModule(entriesPath, specifier => {
    if (specifier === '@deepseek-ai/dsh-scope') return minimalScopeMod
    if (specifier === './json-schema.ts' || specifier === './json-schema.js' || specifier === './json-schema') {
      return jsonSchemaMod
    }
    if (specifier === './contracts.ts' || specifier === './contracts.js' || specifier === './contracts') {
      return contractsMod
    }
    return undefined
  })

  assert.equal(typeof entriesMod.assertToolDefinition, 'function', 'upstream assertToolDefinition missing')
  assert.equal(typeof jsonSchemaMod.assertSupportedJsonSchema, 'function', 'upstream assertSupportedJsonSchema missing')
  assert.equal(typeof jsonSchemaMod.assertObjectJsonSchema, 'function', 'upstream assertObjectJsonSchema missing')

  return {
    assertToolDefinition: entriesMod.assertToolDefinition,
    assertSupportedJsonSchema: jsonSchemaMod.assertSupportedJsonSchema,
    assertObjectJsonSchema: jsonSchemaMod.assertObjectJsonSchema,
  }
}

async function importBuiltPackage(dir) {
  const distIndex = resolve(REPO_ROOT, 'packages', dir, 'dist/index.js')
  if (!fs.existsSync(distIndex)) {
    throw new Error(`Built output missing at ${distIndex}. Run "pnpm -r build" before verify:dsh-compat.`)
  }
  return import(pathToFileURL(distIndex).href)
}

async function main() {
  const dshRoot = resolveDshRepoPath()

  // Verify no native .node addon is touched
  const cliPkgPath = resolve(dshRoot, 'apps/cli/package.json')
  const appBootPkgPath = resolve(dshRoot, 'packages/boot/app-boot/package.json')
  const cliVersion = fs.existsSync(cliPkgPath)
    ? JSON.parse(fs.readFileSync(cliPkgPath, 'utf8')).version
    : undefined
  const appBootVersion = JSON.parse(fs.readFileSync(appBootPkgPath, 'utf8')).version

  // 1. Upstream evaluatePluginCompatibility across all 7 manifests
  const {
    mode: compatMode,
    evaluatePluginCompatibility,
    getDshRuntimeVersion,
  } = await loadUpstreamCompatibility(dshRoot)

  const runtimeVersion = getDshRuntimeVersion()
  assert.equal(runtimeVersion, appBootVersion, 'getDshRuntimeVersion() mismatch with app-boot package.json')

  const checkoutVersions = [...new Set([runtimeVersion, ...(cliVersion ? [cliVersion] : [])])]
  for (const dir of PUBLISHABLE_DIRS) {
    const manifestPath = resolve(REPO_ROOT, 'packages', dir, 'package.json')
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))

    for (const version of checkoutVersions) {
      const issue = evaluatePluginCompatibility(manifest, {}, version)
      assert.equal(
        issue,
        undefined,
        `${manifest.name} failed DSH checkout compatibility at version ${version}: ${JSON.stringify(issue)}`,
      )
    }

    for (const version of COMPAT_PASS_VERSIONS) {
      const issue = evaluatePluginCompatibility(manifest, {}, version)
      assert.equal(
        issue,
        undefined,
        `${manifest.name} should be compatible with DSH ${version}, got ${JSON.stringify(issue)}`,
      )
    }

    for (const version of COMPAT_REJECT_VERSIONS) {
      const issue = evaluatePluginCompatibility(manifest, {}, version)
      assert.ok(issue, `${manifest.name} should be rejected on DSH ${version}`)
      assert.equal(issue.runtimeVersion, version)
      assert.equal(issue.requirements['engines.dsh'], '>=0.3.0-rc.3 <0.5.0')
      assert.equal(issue.exempted, false)
    }
  }

  // 2. Load built @dsh-bunny/* packages & bundle patch (6 core plugins + bunny-dashboard self-mount)
  const bundleMod = await importBuiltPackage('bundle')
  const { plugins: patchEntries } = bundleMod.loadBundlePatch()
  assert.equal(
    patchEntries.length,
    7,
    `expected 7 plugin entries in cordis.patch.yml (6 core + bunny-dashboard), got ${patchEntries.length}`,
  )

  const dashboardPatchEntry = patchEntries[6]
  assert.equal(dashboardPatchEntry?.id, 'bunny-dashboard', '7th cordis.patch.yml entry id must be "bunny-dashboard"')
  assert.equal(dashboardPatchEntry?.name, '@dsh-bunny/bundle', '7th cordis.patch.yml entry name must be "@dsh-bunny/bundle"')

  // Validate @dsh-bunny/bundle Host plugin exports + dsh.client manifest + built dist/client.js
  assert.equal(bundleMod.name, 'bunny-dashboard', '@dsh-bunny/bundle: exported name must be "bunny-dashboard"')
  assert.ok(
    Array.isArray(bundleMod.inject) && bundleMod.inject.length === 0,
    `@dsh-bunny/bundle: exported inject must be an empty array, got ${JSON.stringify(bundleMod.inject)}`,
  )
  assert.equal(typeof bundleMod.apply, 'function', '@dsh-bunny/bundle: missing apply() export')

  const bundleManifest = JSON.parse(
    fs.readFileSync(resolve(REPO_ROOT, 'packages/bundle/package.json'), 'utf8'),
  )
  assert.equal(bundleManifest.dsh?.bundle?.patch, './cordis.patch.yml', '@dsh-bunny/bundle: dsh.bundle.patch mismatch')
  assert.equal(bundleManifest.dsh?.client?.platform, 'web', '@dsh-bunny/bundle: dsh.client.platform must be "web"')
  assert.ok(
    Array.isArray(bundleManifest.dsh?.client?.inject)
      && bundleManifest.dsh.client.inject.includes('@deepseek-ai/dsh-client-locale')
      && bundleManifest.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-slots'),
    `@dsh-bunny/bundle: dsh.client.inject missing required client services: ${JSON.stringify(bundleManifest.dsh?.client?.inject)}`,
  )
  assert.equal(
    bundleManifest.exports?.['./client']?.default,
    './dist/client.js',
    '@dsh-bunny/bundle: exports["./client"].default must be "./dist/client.js"',
  )

  const clientDistPath = resolve(REPO_ROOT, 'packages/bundle/dist/client.js')
  assert.ok(fs.existsSync(clientDistPath), `Built client bundle missing at ${clientDistPath}. Run "pnpm -r build" first.`)
  const clientDistSource = fs.readFileSync(clientDistPath, 'utf8')
  assert.ok(
    clientDistSource.includes('__ModuleLoader__') && clientDistSource.includes('@dsh-bunny/bundle'),
    `${clientDistPath}: missing window.__ModuleLoader__.load registration for @dsh-bunny/bundle`,
  )
  assert.ok(
    clientDistSource.includes('sessionPanelActivities')
      && clientDistSource.includes('conversation.session.panel.activity.icon'),
    `${clientDistPath}: missing sessionPanelActivities / conversation.session.panel.activity.icon Session Island integration`,
  )
  assert.ok(
    !clientDistSource.includes('/home/antigravity'),
    `${clientDistPath}: contains forbidden hardcoded path "/home/antigravity"`,
  )

  const builtPlugins = new Map()
  for (const spec of RUNTIME_PLUGIN_SPECS) {
    const mod = await importBuiltPackage(spec.dir)
    builtPlugins.set(spec.pkg, { spec, mod })
  }

  // 3. Validate every core plugin's Schemastery Config + upstream volatileForm / plainConfig / isVolatilePath
  const EXPECTED_VOLATILE_COUNTS = {
    '@dsh-bunny/guard': 14,
    '@dsh-bunny/hive': 6,
  }
  const { volatileForm, plainConfig, isVolatilePath } = loadUpstreamSettingsValidators(dshRoot)
  const volatileSummary = []
  for (const entry of patchEntries) {
    if (entry.name === '@dsh-bunny/bundle') {
      assert.equal(entry.id, 'bunny-dashboard', `unexpected self-mount id: ${entry.id}`)
      continue
    }
    const loaded = builtPlugins.get(entry.name)
    assert.ok(loaded, `bundle patch references unknown plugin: ${entry.name}`)
    const { spec, mod } = loaded
    assert.equal(mod.name, spec.id, `${spec.pkg}: exported name mismatch`)
    assert.equal(typeof mod.apply, 'function', `${spec.pkg}: missing apply() export`)
    assert.equal(typeof mod.Config, 'function', `${spec.pkg}: missing Schemastery Config export`)

    // Validate both default `{}` and `cordis.patch.yml` config parse cleanly
    const defaultParsed = mod.Config({})
    const patchParsed = mod.Config(entry.config ?? {})
    assert.ok(defaultParsed && typeof defaultParsed === 'object', `${spec.pkg}: Config({}) failed`)
    assert.ok(patchParsed && typeof patchParsed === 'object', `${spec.pkg}: Config(patch) failed`)
    plainConfig(defaultParsed)
    plainConfig(patchParsed)

    const form = volatileForm(mod.Config)
    assert.ok(form, `${spec.pkg}: upstream volatileForm(Config) returned undefined`)
    const volatileFields = Object.keys(form.dict ?? {})
    assert.ok(volatileFields.length > 0, `${spec.pkg}: volatileForm(Config) has 0 live-editable fields`)
    if (EXPECTED_VOLATILE_COUNTS[spec.pkg] !== undefined) {
      assert.equal(
        volatileFields.length,
        EXPECTED_VOLATILE_COUNTS[spec.pkg],
        `${spec.pkg}: expected ${EXPECTED_VOLATILE_COUNTS[spec.pkg]} volatile fields, found ${volatileFields.length} (${volatileFields.join(', ')})`,
      )
    }
    for (const field of volatileFields) {
      assert.equal(
        isVolatilePath(mod.Config, [field]),
        true,
        `${spec.pkg}: expected "${field}" to satisfy upstream isVolatilePath()`,
      )
    }
    volatileSummary.push(`${spec.pkg} (${volatileFields.length} volatile fields)`)
  }

  // 4. Validate every DomainSpec with upstream UNIT_NAME_RE & defineDomain
  const { UNIT_NAME_RE, defineDomain } = loadUpstreamStorageValidators(dshRoot)
  const stateMod = builtPlugins.get('@dsh-bunny/state').mod
  const guardMod = builtPlugins.get('@dsh-bunny/guard').mod
  const hiveMod = builtPlugins.get('@dsh-bunny/hive').mod
  const heartbeatMod = builtPlugins.get('@dsh-bunny/heartbeat').mod

  const domainSpecs = [
    { pkg: '@dsh-bunny/state', spec: stateMod.BUNNY_WORK_LEDGER_DOMAIN_SPEC },
    { pkg: '@dsh-bunny/state', spec: stateMod.BUNNY_CONTEXT_ARTIFACTS_DOMAIN_SPEC },
    { pkg: '@dsh-bunny/state', spec: stateMod.BUNNY_PERSONAL_MEMORY_DOMAIN_SPEC },
    { pkg: '@dsh-bunny/guard', spec: guardMod.bunnyGuardDomainSpec },
    { pkg: '@dsh-bunny/hive', spec: hiveMod.bunnyHiveDomainSpec },
    { pkg: '@dsh-bunny/heartbeat', spec: heartbeatMod.bunnyHeartbeatDomainSpec },
  ]

  const seenDomainNames = new Set()
  const domainSummary = []
  for (const { pkg, spec } of domainSpecs) {
    assert.ok(spec && typeof spec === 'object', `${pkg}: missing exported DomainSpec`)
    assert.ok(
      UNIT_NAME_RE.test(spec.name),
      `${pkg}: domain name "${spec.name}" violates upstream UNIT_NAME_RE ${UNIT_NAME_RE}`,
    )
    assert.ok(!seenDomainNames.has(spec.name), `duplicate domain name "${spec.name}"`)
    seenDomainNames.add(spec.name)

    const tableNames = Object.keys(spec.tables ?? {})
    assert.ok(tableNames.length > 0, `${pkg}: domain "${spec.name}" declares no tables`)
    for (const table of tableNames) {
      assert.ok(
        UNIT_NAME_RE.test(table),
        `${pkg}: table "${table}" in domain "${spec.name}" violates upstream UNIT_NAME_RE ${UNIT_NAME_RE}`,
      )
    }

    defineDomain(spec)
    domainSummary.push(`${spec.name} [${tableNames.join(', ')}]`)
  }

  // 5. Mount full 7-plugin suite (6 core + bunny-dashboard) & validate EVERY registered tool + 9 operator commands
  const EXPECTED_OPERATOR_COMMANDS = [
    'bunny-status',
    'bunny-approve-mcp',
    'bunny-approve-memory',
    'bunny-reconcile',
    'bunny-heartbeat',
    'bunny-approve-seat',
    'bunny-memory-prune',
    'bunny-verify',
    'bunny-hive-cancel',
  ]
  const { assertToolDefinition, assertSupportedJsonSchema, assertObjectJsonSchema } =
    loadUpstreamToolValidators(dshRoot)
  const testUtils = await importBuiltPackage('test-utils')
  const harness = testUtils.createFullMockHarness()
  const registeredCommands = []
  harness.ctx.provide('commands', {
    register(def) {
      registeredCommands.push(def)
      return () => {}
    },
  })

  const validatedTools = []
  try {
    for (const entry of patchEntries) {
      if (entry.name === '@dsh-bunny/bundle') {
        await bundleMod.apply(harness.ctx, entry.config)
        continue
      }
      const { mod } = builtPlugins.get(entry.name)
      const parsedConfig = mod.Config(entry.config ?? {})
      await mod.apply(harness.ctx, parsedConfig)
    }

    const commandNames = registeredCommands.map(c => c?.name)
    assert.deepEqual(
      commandNames,
      EXPECTED_OPERATOR_COMMANDS,
      `expected 9 operator slash commands ${JSON.stringify(EXPECTED_OPERATOR_COMMANDS)}, got ${JSON.stringify(commandNames)}`,
    )
    for (const cmd of registeredCommands) {
      assert.equal(cmd.recordInput, false, `operator command "/${cmd.name}" must set recordInput: false`)
      assert.equal(typeof cmd.handler, 'function', `operator command "/${cmd.name}" missing handler()`)
    }

    const registeredTools = harness.tools.getAll()
    assert.ok(
      registeredTools.length >= 20,
      `expected at least 20 registered @dsh-bunny tools, got ${registeredTools.length}`,
    )

    const seenToolNames = new Set()
    for (const tool of registeredTools) {
      assert.ok(!seenToolNames.has(tool.name), `duplicate tool name "${tool.name}"`)
      seenToolNames.add(tool.name)

      assert.equal(
        tool.host,
        'independent',
        `tool "${tool.name}" must declare host: "independent", got ${JSON.stringify(tool.host)}`,
      )
      assertToolDefinition(tool)
      assertObjectJsonSchema(tool.parameters)
      assertSupportedJsonSchema(tool.output.schema)
      if (tool.output.schema.type === 'object') {
        assertObjectJsonSchema(tool.output.schema)
      }
      validatedTools.push(tool.name)
    }
  } finally {
    await harness.ctx.dispose()
  }

  // Confirm zero native `.node` addons were loaded
  const nativeAddons = (process.moduleLoadList ?? []).filter(entry => entry.endsWith('.node'))
  assert.equal(
    nativeAddons.length,
    0,
    `verify:dsh-compat must not load native addons, found: ${nativeAddons.join(', ')}`,
  )

  console.log('verify:dsh-compat — Upstream DeepSeek Harness compatibility verified cleanly:')
  console.log(`  DSH checkout:      ${dshRoot}`)
  console.log(`  DSH version:       app-boot=${runtimeVersion}${cliVersion ? `, cli=${cliVersion}` : ''}`)
  console.log(`  Compat loader:     ${compatMode} (0 native addons loaded)`)
  console.log(`  Manifests checked: ${PUBLISHABLE_DIRS.length}/7 (checkout + ${COMPAT_PASS_VERSIONS.length} pass / ${COMPAT_REJECT_VERSIONS.length} reject matrix)`)
  console.log(`  Bundle patch:      ${patchEntries.length}/7 rows (6 core + bunny-dashboard) + dsh.client (platform=web, dist/client.js + sessionPanelActivities)`)
  console.log(`  Operator commands: ${registeredCommands.length}/9 — ${registeredCommands.map(c => `/${c.name}`).join(', ')}`)
  console.log(`  Volatile configs:  ${volatileSummary.length}/6 — ${volatileSummary.join(', ')}`)
  console.log(`  Storage domains:   ${domainSummary.length}/6 — ${domainSummary.join('; ')}`)
  console.log(`  Tools validated:   ${validatedTools.length} (all host="independent", upstream assertToolDefinition + JSON Schema subset PASS)`)
}

main().catch(err => {
  console.error(`verify:dsh-compat FAILED: ${err instanceof Error ? err.message : String(err)}`)
  process.exit(1)
})
