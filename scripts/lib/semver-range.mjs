/**
 * Lightweight, dependency-free SemVer 2.0.0 parser and range evaluator.
 *
 * Implements `valid(version)` and `satisfies(version, range, options)` matching
 * `semver` semantics used by DeepSeek Harness `evaluatePluginCompatibility`
 * (`includePrerelease: true`), so pack and compatibility checks work cleanly in
 * CI without requiring external `semver` installs.
 */

const SEMVER_RE =
  /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/

const NUMERIC_ID_RE = /^(0|[1-9]\d*)$/

/**
 * Parse a SemVer 2.0.0 string.
 * @param {string} raw
 * @returns {{ major: number, minor: number, patch: number, prerelease: (string|number)[], version: string } | null}
 */
export function parseSemver(raw) {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  const match = SEMVER_RE.exec(trimmed)
  if (!match) return null
  const major = Number(match[1])
  const minor = Number(match[2])
  const patch = Number(match[3])
  const prerelease = match[4]
    ? match[4].split('.').map(id => (NUMERIC_ID_RE.test(id) ? Number(id) : id))
    : []
  const version = `${major}.${minor}.${patch}${match[4] ? `-${match[4]}` : ''}`
  return { major, minor, patch, prerelease, version }
}

/**
 * Return normalized version string when valid SemVer 2.0.0, or `null` otherwise.
 * @param {unknown} raw
 * @returns {string | null}
 */
export function valid(raw) {
  const parsed = typeof raw === 'string' ? parseSemver(raw) : null
  return parsed ? parsed.version : null
}

/**
 * Compare two parsed SemVer 2.0.0 versions per SemVer Section 11.
 * @returns {-1 | 0 | 1}
 */
export function compareParsed(a, b) {
  if (a.major !== b.major) return a.major < b.major ? -1 : 1
  if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1
  if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1

  const aPre = a.prerelease
  const bPre = b.prerelease
  if (aPre.length === 0 && bPre.length === 0) return 0
  if (aPre.length === 0) return 1
  if (bPre.length === 0) return -1

  const len = Math.min(aPre.length, bPre.length)
  for (let i = 0; i < len; i += 1) {
    const ai = aPre[i]
    const bi = bPre[i]
    if (ai === bi) continue
    const aNum = typeof ai === 'number'
    const bNum = typeof bi === 'number'
    if (aNum && bNum) return ai < bi ? -1 : 1
    if (aNum) return -1
    if (bNum) return 1
    return ai < bi ? -1 : 1
  }
  if (aPre.length === bPre.length) return 0
  return aPre.length < bPre.length ? -1 : 1
}

function makeParsed(major, minor, patch, prerelease = []) {
  return {
    major,
    minor,
    patch,
    prerelease,
    version: `${major}.${minor}.${patch}${prerelease.length ? `-${prerelease.join('.')}` : ''}`,
  }
}

/**
 * Expand a single comparator token into primitive `[op, parsed]` checks.
 * Returns `null` when the token is syntactically invalid.
 * @param {string} token
 * @returns {Array<{ op: string, ver: ReturnType<typeof makeParsed> }> | null}
 */
function parseComparatorToken(token) {
  if (token === '*' || token === 'x' || token === 'X') {
    return []
  }

  if (token.startsWith('^')) {
    const base = parseSemver(token.slice(1))
    if (!base) return null
    let upper
    if (base.major > 0) upper = makeParsed(base.major + 1, 0, 0, [0])
    else if (base.minor > 0) upper = makeParsed(0, base.minor + 1, 0, [0])
    else upper = makeParsed(0, 0, base.patch + 1, [0])
    return [
      { op: '>=', ver: base },
      { op: '<', ver: upper },
    ]
  }

  if (token.startsWith('~')) {
    const base = parseSemver(token.slice(1))
    if (!base) return null
    const upper = makeParsed(base.major, base.minor + 1, 0, [0])
    return [
      { op: '>=', ver: base },
      { op: '<', ver: upper },
    ]
  }

  const m = /^(>=|<=|>|<|=)?(.+)$/.exec(token)
  if (!m) return null
  const op = m[1] ?? '='
  const ver = parseSemver(m[2])
  if (!ver) return null
  return [{ op, ver }]
}

function testPrimitive(parsedVersion, op, target) {
  const cmp = compareParsed(parsedVersion, target)
  switch (op) {
    case '=':
      return cmp === 0
    case '>':
      return cmp > 0
    case '>=':
      return cmp >= 0
    case '<':
      return cmp < 0
    case '<=':
      return cmp <= 0
    default:
      return false
  }
}

/**
 * Evaluate whether `version` satisfies a SemVer range.
 * @param {string} version
 * @param {string} range
 * @param {{ includePrerelease?: boolean }} [options]
 * @returns {boolean}
 */
export function satisfies(version, range, options = {}) {
  const parsedVersion = parseSemver(version)
  if (!parsedVersion || typeof range !== 'string') return false
  const trimmedRange = range.trim()
  if (trimmedRange === '') return false
  if (trimmedRange.includes('workspace:')) return false

  const includePrerelease = options.includePrerelease === true
  const orGroups = trimmedRange.split(/\s*\|\|\s*/)

  for (const group of orGroups) {
    const trimmedGroup = group.trim()
    if (trimmedGroup === '') continue
    const tokens = trimmedGroup.split(/\s+/)
    const primitives = []
    let groupValid = true
    for (const token of tokens) {
      const expanded = parseComparatorToken(token)
      if (expanded === null) {
        groupValid = false
        break
      }
      primitives.push(...expanded)
    }
    if (!groupValid) continue

    let allMatch = true
    for (const { op, ver } of primitives) {
      if (!testPrimitive(parsedVersion, op, ver)) {
        allMatch = false
        break
      }
    }
    if (!allMatch) continue

    if (!includePrerelease && parsedVersion.prerelease.length > 0) {
      const sameTupleHasPre = primitives.some(
        ({ ver }) =>
          ver.prerelease.length > 0 &&
          ver.major === parsedVersion.major &&
          ver.minor === parsedVersion.minor &&
          ver.patch === parsedVersion.patch,
      )
      if (!sameTupleHasPre) continue
    }

    return true
  }

  return false
}

export default { valid, satisfies, parseSemver, compareParsed }
