#!/usr/bin/env node
/**
 * Pack integrity verifier for all 7 publishable `@dsh-bunny/*` packages.
 *
 * Packs each package with `pnpm --filter <pkg> pack --pack-destination <tmpDir>`,
 * inspects every tarball via `tar -tzf` and `tar -xOf`, verifies zero `workspace:`
 * specifiers, `engines.dsh` SemVer range semantics, required publish files,
 * bundle `cordis.patch.yml` dependency parity, and zero leaked test/build artifacts.
 */

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { satisfies, valid } from './lib/semver-range.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(__dirname, '..')

const PUBLISHABLE_PACKAGES = [
  { name: '@dsh-bunny/state', dir: 'state' },
  { name: '@dsh-bunny/guard', dir: 'guard' },
  { name: '@dsh-bunny/steward', dir: 'steward' },
  { name: '@dsh-bunny/verifier', dir: 'verifier' },
  { name: '@dsh-bunny/hive', dir: 'hive' },
  { name: '@dsh-bunny/heartbeat', dir: 'heartbeat' },
  { name: '@dsh-bunny/bundle', dir: 'bundle' },
]

const EXPECTED_DSH_RANGE = '>=0.3.0-rc.3 <0.5.0'
const MUST_PASS_VERSIONS = [
  '0.3.0-rc.3',
  '0.3.0-rc.5',
  '0.3.0',
  '0.4.0-alpha.1',
  '0.4.0-rc.1',
  '0.4.0',
]
const MUST_FAIL_VERSIONS = [
  '0.2.3-alpha.4',
  '0.3.0-rc.2',
  '0.5.0',
]

const REQUIRED_FILES = [
  'package/package.json',
  'package/dist/index.js',
  'package/dist/index.d.ts',
  'package/README.md',
  'package/LICENSE',
]

const FORBIDDEN_PATTERNS = [
  { label: 'package/test/', re: /(?:^|\/)test\// },
  { label: 'package/client/', re: /^package\/client(?:\/|$)/ },
  { label: '*.test.mjs', re: /\.test\.mjs$/ },
  { label: '*.test.js', re: /\.test\.js$/ },
  { label: '*.test.ts', re: /\.test\.ts$/ },
  { label: '*.spec.*', re: /\.spec\.[^/]+$/ },
  { label: 'package/node_modules/', re: /(?:^|\/)node_modules\// },
  { label: '*.tsbuildinfo', re: /\.tsbuildinfo$/ },
]

const TEXT_FILE_RE = /\.(?:js|mjs|cjs|ts|mts|cts|json|yml|yaml|md|txt)$/i
const FORBIDDEN_PATH_SUBSTRING = '/home/antigravity'

const EXPECTED_BUNDLE_SUBPACKAGES = [
  '@dsh-bunny/state',
  '@dsh-bunny/guard',
  '@dsh-bunny/steward',
  '@dsh-bunny/verifier',
  '@dsh-bunny/hive',
  '@dsh-bunny/heartbeat',
]

function runCommand(cmd, args, cwd) {
  return execFileSync(cmd, args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

/**
 * Extract ordered `{ id, name }` plugin entries from `cordis.patch.yml`.
 * Handles quoted or unquoted YAML scalars under `- insert:` entries.
 * @param {string} yamlText
 * @returns {Array<{ id: string, name: string }>}
 */
function extractPatchPluginEntries(yamlText) {
  const entries = []
  let current = null
  for (const line of yamlText.split(/\r?\n/)) {
    const idMatch = /^\s*-\s+id:\s*(['"]?)([^'"#\s]+)\1\s*(?:#.*)?$/.exec(line)
    if (idMatch) {
      current = { id: idMatch[2], name: '' }
      entries.push(current)
      continue
    }
    const nameMatch = /^\s+name:\s*(['"]?)([^'"#\s]+)\1\s*(?:#.*)?$/.exec(line)
    if (nameMatch && current) {
      current.name = nameMatch[2]
    }
  }
  return entries
}

function checkNoWorkspaceSpecifiers(pkgName, manifest) {
  const sections = ['dependencies', 'peerDependencies', 'optionalDependencies']
  for (const section of sections) {
    const deps = manifest[section]
    if (!deps || typeof deps !== 'object') continue
    for (const [depName, specifier] of Object.entries(deps)) {
      if (typeof specifier !== 'string' || specifier.includes('workspace:')) {
        throw new Error(
          `${pkgName}: tarball ${section}[${depName}] contains forbidden workspace specifier: ${JSON.stringify(specifier)}`,
        )
      }
    }
  }
}

function checkPublishMetadata(pkg, manifest) {
  assert.equal(manifest.name, pkg.name, `tarball name mismatch: ${manifest.name}`)
  assert.equal(manifest.license, 'MIT', `${pkg.name}: license must be MIT`)
  assert.equal(manifest.publishConfig?.access, 'public', `${pkg.name}: publishConfig.access must be "public"`)
  assert.equal(
    manifest.repository?.type,
    'git',
    `${pkg.name}: repository.type must be "git"`,
  )
  assert.equal(
    String(manifest.repository?.url ?? '').replace(/^git\+/, ''),
    'https://github.com/zo0043/dsh-bunny.git',
    `${pkg.name}: repository.url mismatch`,
  )
  assert.equal(
    manifest.repository?.directory,
    `packages/${pkg.dir}`,
    `${pkg.name}: repository.directory must be "packages/${pkg.dir}"`,
  )
  assert.equal(
    manifest.homepage,
    'https://github.com/zo0043/dsh-bunny#readme',
    `${pkg.name}: homepage mismatch`,
  )
  assert.equal(
    manifest.bugs?.url,
    'https://github.com/zo0043/dsh-bunny/issues',
    `${pkg.name}: bugs.url mismatch`,
  )
  assert.ok(
    Array.isArray(manifest.keywords) && manifest.keywords.length >= 4,
    `${pkg.name}: keywords must be a non-empty array`,
  )
}

function checkEnginesDshRange(pkgName, manifest) {
  const range = manifest.engines?.dsh
  assert.equal(
    range,
    EXPECTED_DSH_RANGE,
    `${pkgName}: engines.dsh must be "${EXPECTED_DSH_RANGE}", got ${JSON.stringify(range)}`,
  )

  for (const version of MUST_PASS_VERSIONS) {
    assert.ok(valid(version), `invalid test version ${version}`)
    assert.equal(
      satisfies(version, range, { includePrerelease: true }),
      true,
      `${pkgName}: expected engines.dsh "${range}" to satisfy ${version}`,
    )
  }

  for (const version of MUST_FAIL_VERSIONS) {
    assert.ok(valid(version), `invalid test version ${version}`)
    assert.equal(
      satisfies(version, range, { includePrerelease: true }),
      false,
      `${pkgName}: expected engines.dsh "${range}" to reject ${version}`,
    )
  }
}

function checkTarballFiles(pkgName, entries) {
  const entrySet = new Set(entries)
  for (const reqFile of REQUIRED_FILES) {
    assert.ok(entrySet.has(reqFile), `${pkgName}: missing required tarball file "${reqFile}"`)
  }
  for (const entry of entries) {
    for (const { label, re } of FORBIDDEN_PATTERNS) {
      if (re.test(entry)) {
        throw new Error(`${pkgName}: forbidden file leaked into tarball (${label}): ${entry}`)
      }
    }
  }
}

function checkNoHardcodedPaths(pkgName, tarballPath, entries) {
  for (const entry of entries) {
    if (!TEXT_FILE_RE.test(entry)) continue
    const content = runCommand('tar', ['-xOf', tarballPath, entry], REPO_ROOT)
    if (content.includes(FORBIDDEN_PATH_SUBSTRING)) {
      throw new Error(`${pkgName}: hardcoded path "${FORBIDDEN_PATH_SUBSTRING}" leaked into tarball file ${entry}`)
    }
  }
}

function checkBundlePackage(tarballPath, entries, manifest) {
  const entrySet = new Set(entries)
  assert.ok(
    entrySet.has('package/cordis.patch.yml'),
    '@dsh-bunny/bundle: missing required tarball file "package/cordis.patch.yml"',
  )
  assert.ok(
    entrySet.has('package/dist/client.js'),
    '@dsh-bunny/bundle: missing required tarball file "package/dist/client.js"',
  )
  assert.equal(
    manifest.dsh?.bundle?.patch,
    './cordis.patch.yml',
    '@dsh-bunny/bundle: dsh.bundle.patch must be "./cordis.patch.yml"',
  )
  assert.equal(
    manifest.exports?.['./client']?.default,
    './dist/client.js',
    '@dsh-bunny/bundle: exports["./client"].default must be "./dist/client.js"',
  )
  assert.equal(
    manifest.dsh?.client?.platform,
    'web',
    '@dsh-bunny/bundle: dsh.client.platform must be "web"',
  )
  assert.ok(
    Array.isArray(manifest.dsh?.client?.inject)
      && manifest.dsh.client.inject.includes('@deepseek-ai/dsh-client-locale')
      && manifest.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-slots'),
    `@dsh-bunny/bundle: dsh.client.inject must include locale and ui-slots, got ${JSON.stringify(manifest.dsh?.client?.inject)}`,
  )

  const cordisPeer = manifest.peerDependencies?.['@deepseek-ai/cordis']
  assert.ok(
    typeof cordisPeer === 'string' && cordisPeer.trim() !== '',
    `@dsh-bunny/bundle: peerDependencies["@deepseek-ai/cordis"] must be declared, got ${JSON.stringify(cordisPeer)}`,
  )

  const srcClientPath = resolve(REPO_ROOT, 'packages/bundle/client/client.js')
  const distClientPath = resolve(REPO_ROOT, 'packages/bundle/dist/client.js')
  const srcClientJs = readFileSync(srcClientPath, 'utf8')
  const distClientJs = readFileSync(distClientPath, 'utf8')
  assert.equal(
    distClientJs,
    srcClientJs,
    '@dsh-bunny/bundle: packages/bundle/dist/client.js is stale (does not match packages/bundle/client/client.js). Run "pnpm -r build" first.',
  )

  const clientJs = runCommand('tar', ['-xOf', tarballPath, 'package/dist/client.js'], REPO_ROOT)
  assert.equal(
    clientJs,
    srcClientJs,
    '@dsh-bunny/bundle: packed package/dist/client.js does not match packages/bundle/client/client.js',
  )
  assert.ok(
    clientJs.includes('__ModuleLoader__') && clientJs.includes('@dsh-bunny/bundle'),
    '@dsh-bunny/bundle: package/dist/client.js missing __ModuleLoader__ registration for @dsh-bunny/bundle',
  )
  assert.ok(
    clientJs.includes('sessionPanelActivities')
      && clientJs.includes('conversation.session.panel.activity.icon'),
    '@dsh-bunny/bundle: package/dist/client.js missing sessionPanelActivities / activity.icon Session Island integration',
  )

  const patchYaml = runCommand('tar', ['-xOf', tarballPath, 'package/cordis.patch.yml'], REPO_ROOT)
  const patchEntries = extractPatchPluginEntries(patchYaml)
  assert.equal(
    patchEntries.length,
    7,
    `@dsh-bunny/bundle: expected 7 plugin entries in cordis.patch.yml (6 subpackages + bunny-dashboard self-mount), found ${patchEntries.length}`,
  )

  const subpackageEntries = patchEntries.slice(0, 6)
  const selfMountEntry = patchEntries[6]
  assert.deepEqual(
    selfMountEntry,
    { id: 'bunny-dashboard', name: '@dsh-bunny/bundle' },
    `@dsh-bunny/bundle: 7th cordis.patch.yml entry must be { id: 'bunny-dashboard', name: '@dsh-bunny/bundle' }, got ${JSON.stringify(selfMountEntry)}`,
  )

  const deps = manifest.dependencies ?? {}
  assert.equal(
    deps['@dsh-bunny/bundle'],
    undefined,
    '@dsh-bunny/bundle: self-mount package must not appear in packed dependencies',
  )
  assert.deepEqual(
    subpackageEntries.map(e => e.name),
    EXPECTED_BUNDLE_SUBPACKAGES,
    `@dsh-bunny/bundle: unexpected first 6 cordis.patch.yml entries: ${JSON.stringify(subpackageEntries)}`,
  )

  for (const { name: depName } of subpackageEntries) {
    const spec = deps[depName]
    assert.ok(
      typeof spec === 'string' && spec.trim() !== '',
      `@dsh-bunny/bundle: cordis.patch.yml plugin "${depName}" missing from packed dependencies`,
    )
    assert.ok(
      !spec.includes('workspace:'),
      `@dsh-bunny/bundle: packed dependency "${depName}" still contains workspace specifier: ${spec}`,
    )
    const stripped = spec.replace(/^[~^>=<]+/, '')
    assert.ok(
      valid(stripped) !== null,
      `@dsh-bunny/bundle: packed dependency "${depName}" has non-SemVer version "${spec}"`,
    )
  }
  return { subpackageCount: subpackageEntries.length, totalPatchRows: patchEntries.length }
}

function formatSummaryTable(rows) {
  const headers = ['Package', 'Version', 'Files', 'Size (KB)', 'engines.dsh', 'Status']
  const widths = headers.map((h, i) =>
    Math.max(h.length, ...rows.map(r => String(r[i]).length)),
  )
  const line = cols => cols.map((c, i) => String(c).padEnd(widths[i])).join('  ')
  const sep = widths.map(w => '-'.repeat(w)).join('  ')
  return [line(headers), sep, ...rows.map(line)].join('\n')
}

function main() {
  const tmpRoot = mkdtempSync(join(tmpdir(), 'dsh-bunny-verify-pack-'))
  const summaryRows = []

  try {
    for (const pkg of PUBLISHABLE_PACKAGES) {
      const pkgTmpDir = join(tmpRoot, pkg.dir)
      mkdirSync(pkgTmpDir, { recursive: true })

      runCommand(
        'pnpm',
        ['--filter', pkg.name, 'pack', '--pack-destination', pkgTmpDir],
        REPO_ROOT,
      )

      const tgzFiles = readdirSync(pkgTmpDir).filter(f => f.endsWith('.tgz'))
      assert.equal(
        tgzFiles.length,
        1,
        `${pkg.name}: expected 1 tarball in ${pkgTmpDir}, found ${tgzFiles.length}`,
      )
      const tarballPath = join(pkgTmpDir, tgzFiles[0])
      const sizeKb = (statSync(tarballPath).size / 1024).toFixed(1)

      const entries = runCommand('tar', ['-tzf', tarballPath], REPO_ROOT)
        .split(/\r?\n/)
        .map(s => s.trim())
        .filter(Boolean)

      const rawPkgJson = runCommand('tar', ['-xOf', tarballPath, 'package/package.json'], REPO_ROOT)
      const manifest = JSON.parse(rawPkgJson)

      checkNoWorkspaceSpecifiers(pkg.name, manifest)
      checkPublishMetadata(pkg, manifest)
      checkEnginesDshRange(pkg.name, manifest)
      checkTarballFiles(pkg.name, entries)
      checkNoHardcodedPaths(pkg.name, tarballPath, entries)

      let extraNote = 'PASS'
      if (pkg.name === '@dsh-bunny/bundle') {
        const { subpackageCount, totalPatchRows } = checkBundlePackage(tarballPath, entries, manifest)
        extraNote = `PASS (${subpackageCount} concrete deps + bunny-dashboard, ${totalPatchRows} patch rows + dist/client.js)`
      }

      summaryRows.push([
        pkg.name,
        manifest.version,
        entries.length,
        sizeKb,
        manifest.engines.dsh,
        extraNote,
      ])
    }

    console.log('verify:pack — All 7 @dsh-bunny/* tarballs verified cleanly:\n')
    console.log(formatSummaryTable(summaryRows))
    console.log(
      `\nSemVer matrix verified for ${EXPECTED_DSH_RANGE}: `
      + `pass=[${MUST_PASS_VERSIONS.join(', ')}], `
      + `reject=[${MUST_FAIL_VERSIONS.join(', ')}]`,
    )
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true })
  }
}

try {
  main()
} catch (err) {
  console.error(`verify:pack FAILED: ${err instanceof Error ? err.message : String(err)}`)
  process.exit(1)
}
