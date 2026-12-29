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
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs'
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
  { label: '*.test.mjs', re: /\.test\.mjs$/ },
  { label: '*.test.js', re: /\.test\.js$/ },
  { label: '*.test.ts', re: /\.test\.ts$/ },
  { label: '*.spec.*', re: /\.spec\.[^/]+$/ },
  { label: 'package/node_modules/', re: /(?:^|\/)node_modules\// },
  { label: '*.tsbuildinfo', re: /\.tsbuildinfo$/ },
]

function runCommand(cmd, args, cwd) {
  return execFileSync(cmd, args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

/**
 * Extract all `name:` package references from `cordis.patch.yml`.
 * Handles quoted or unquoted YAML scalars under `- insert:` entries.
 * @param {string} yamlText
 * @returns {string[]}
 */
function extractPatchPluginNames(yamlText) {
  const names = []
  for (const line of yamlText.split(/\r?\n/)) {
    const match = /^\s+name:\s*(['"]?)([^'"#\s]+)\1\s*(?:#.*)?$/.exec(line)
    if (match) {
      names.push(match[2])
    }
  }
  return names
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

function checkBundlePatchDependencies(tarballPath, entries, manifest) {
  const entrySet = new Set(entries)
  assert.ok(
    entrySet.has('package/cordis.patch.yml'),
    '@dsh-bunny/bundle: missing required tarball file "package/cordis.patch.yml"',
  )
  assert.equal(
    manifest.dsh?.bundle?.patch,
    './cordis.patch.yml',
    '@dsh-bunny/bundle: dsh.bundle.patch must be "./cordis.patch.yml"',
  )

  const patchYaml = runCommand('tar', ['-xOf', tarballPath, 'package/cordis.patch.yml'], REPO_ROOT)
  const pluginNames = extractPatchPluginNames(patchYaml)
  assert.equal(
    pluginNames.length,
    6,
    `@dsh-bunny/bundle: expected 6 plugin entries in cordis.patch.yml, found ${pluginNames.length}`,
  )

  const deps = manifest.dependencies ?? {}
  for (const depName of pluginNames) {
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
  return pluginNames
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

      let extraNote = 'PASS'
      if (pkg.name === '@dsh-bunny/bundle') {
        const patchPlugins = checkBundlePatchDependencies(tarballPath, entries, manifest)
        extraNote = `PASS (${patchPlugins.length} bundle deps concrete)`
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
