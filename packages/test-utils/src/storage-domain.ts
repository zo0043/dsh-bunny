/**
 * In-memory implementation of DSH `@deepseek-ai/dsh-storage-domain` (`DomainFacility`).
 *
 * Mirrors DSH's exact observable contract:
 * - `defineDomain` / `domainTable` spec helpers
 * - Single-open per domain name (`already-open` until closed)
 * - Sync reads (`table.get`, snapshot `entries()`, snapshot `keys()`, `size`, `global.get()`)
 * - Single-chain serialized async writes (`put`, `delete`, `deleteMany`, `update`, `global.set`)
 * - Zod schema validation on seed load and writes (`invalidRecords: 'backup-and-skip'` supported)
 * - `domain/changed` event emission strictly after each write commits
 * - Idempotent `close()` that rejects new writes immediately, drains queued writes,
 *   marks closed for subsequent reads, and frees the domain name for reopen.
 *
 * @module @dsh-bunny/test-utils/storage-domain
 */

import type { ZodType } from 'zod'
import type {
  Domain,
  DomainChanged,
  DomainFacility,
  DomainGlobal,
  DomainSpec,
  DomainTableSpec,
  KvTable,
  MockContextLike,
  TableKeyOf,
  TableValueOf,
} from './dsh-types.js'

const UNIT_NAME_RE = /^[a-z][a-z0-9_-]{0,63}$/

/** Keys become path segments in `per-record` layout; matches real DSH `storage-json` `SAFE_KEY_RE`. */
export const SAFE_PER_RECORD_KEY_RE = /^[a-zA-Z0-9_-]+$/

/** Reject a record key that would be unsafe as a path segment in `per-record` layout, matching real DSH `per-record-unit.ts`. */
export function assertSafePerRecordKey(domainName: string, key: string): void {
  if (!SAFE_PER_RECORD_KEY_RE.test(key)) {
    throw new Error(`unit '${domainName}': per-record key '${key}' is not path-safe (must match /^[a-zA-Z0-9_-]+$/)`)
  }
}

export type DomainErrorCode =
  | 'already-open'
  | 'closed'
  | 'missing-key'
  | 'invalid-record'

export class DomainError extends Error {
  override readonly name = 'DomainError'
  readonly code: DomainErrorCode
  readonly domain?: string
  readonly table?: string
  readonly key?: string

  constructor(
    code: DomainErrorCode,
    message: string,
    options?: ErrorOptions & { domain?: string; table?: string; key?: string },
  ) {
    super(message, options)
    this.code = code
    this.domain = options?.domain
    this.table = options?.table
    this.key = options?.key
  }
}

/** Declare one table spec, matching `@deepseek-ai/dsh-storage-domain`. */
export function domainTable<K extends string, V>(schema: ZodType<V>): DomainTableSpec<K, V> {
  return { valueSchema: schema }
}

/** Validate and pin a domain spec, matching `@deepseek-ai/dsh-storage-domain`. */
export function defineDomain<S extends DomainSpec>(spec: S): S {
  if (!UNIT_NAME_RE.test(spec.name)) {
    throw new Error(`domain name '${spec.name}' must match ${UNIT_NAME_RE}`)
  }
  if (!Number.isInteger(spec.version) || spec.version < 0) {
    throw new Error(`domain '${spec.name}' version must be a non-negative integer, got ${spec.version}`)
  }
  for (const compat of spec.compatibleVersions ?? []) {
    if (!Number.isInteger(compat) || compat < 0 || compat >= spec.version) {
      throw new Error(
        `domain '${spec.name}' compatibleVersions entries must be non-negative integers below version ${spec.version}, got ${compat}`,
      )
    }
  }
  if (spec.layout !== undefined && spec.layout !== 'single' && spec.layout !== 'per-record') {
    throw new Error(`domain '${spec.name}' layout must be 'single' or 'per-record', got ${String(spec.layout)}`)
  }
  if (spec.invalidRecords !== undefined && spec.invalidRecords !== 'backup-and-skip') {
    throw new Error(`domain '${spec.name}' invalidRecords must be 'backup-and-skip' when present, got ${String(spec.invalidRecords)}`)
  }
  for (const table of Object.keys(spec.tables)) {
    if (!UNIT_NAME_RE.test(table)) {
      throw new Error(`domain '${spec.name}' table name '${table}' must match ${UNIT_NAME_RE}`)
    }
  }
  if (spec.global !== undefined && spec.global.schema.safeParse(null).success) {
    throw new Error(
      `domain '${spec.name}' global schema must not accept null: `
      + 'null is the medium\'s "never written" sentinel, so a stored null could not round-trip',
    )
  }
  return spec
}

export interface DomainSeed {
  readonly global?: unknown
  readonly tables?: Record<string, Record<string, unknown>>
}

export interface InMemoryDomainFacility extends DomainFacility {
  /** Pre-seed persisted records for a domain before `open()` (e.g. simulating restart/resume). */
  seed(domainName: string, data: DomainSeed): void
  /** Read current persisted snapshot of a domain (survives close/reopen). */
  snapshot(domainName: string): { global: unknown; tables: Record<string, Record<string, unknown>> } | undefined
  /** List of records backed up and skipped under `invalidRecords: 'backup-and-skip'`. */
  readonly backedUpRecords: Array<{ domain: string; table: string; key: string; raw: unknown }>
  /** Close all currently open domains. */
  closeAll(): Promise<void>
}

interface PersistedUnit {
  global: unknown
  hasGlobal: boolean
  tables: Map<string, Map<string, unknown>>
}

const noop = (): void => {}

interface TableHost {
  readonly domainName: string
  readonly enforcePerRecordKeySafety: boolean
  enqueue<T>(job: () => Promise<T>): Promise<T>
  assertReadable(): void
  emitChanged(change: DomainChanged): void
  persistPut(table: string, key: string, value: unknown): void
  persistDelete(table: string, key: string): void
}

class InMemoryKvTable<K extends string, V> implements KvTable<K, V> {
  private readonly host: TableHost
  private readonly tableName: string
  private readonly schema: ZodType<V>
  private readonly records: Map<string, unknown>

  constructor(
    host: TableHost,
    tableName: string,
    schema: ZodType<V>,
    records: Map<string, unknown>,
  ) {
    this.host = host
    this.tableName = tableName
    this.schema = schema
    this.records = records
  }

  get(key: K): V | undefined {
    this.host.assertReadable()
    return this.records.get(key) as V | undefined
  }

  entries(): IterableIterator<[K, V]> {
    this.host.assertReadable()
    return ([...this.records.entries()] as [K, V][])[Symbol.iterator]()
  }

  keys(): IterableIterator<K> {
    this.host.assertReadable()
    return ([...this.records.keys()] as K[])[Symbol.iterator]()
  }

  get size(): number {
    this.host.assertReadable()
    return this.records.size
  }

  put(key: K, value: V): Promise<void> {
    return this.host.enqueue(async () => {
      if (this.host.enforcePerRecordKeySafety) {
        assertSafePerRecordKey(this.host.domainName, key)
      }
      const parsed = validateWithSchema(this.host.domainName, this.tableName, key, this.schema, value)
      this.host.persistPut(this.tableName, key, parsed)
      this.records.set(key, parsed)
      this.host.emitChanged({
        domain: this.host.domainName,
        table: this.tableName,
        key,
        operation: 'put',
        value: parsed,
      })
    })
  }

  delete(key: K): Promise<boolean> {
    return this.host.enqueue(async () => {
      if (this.host.enforcePerRecordKeySafety) {
        assertSafePerRecordKey(this.host.domainName, key)
      }
      if (!this.records.has(key)) return false
      this.host.persistDelete(this.tableName, key)
      this.records.delete(key)
      this.host.emitChanged({
        domain: this.host.domainName,
        table: this.tableName,
        key,
        operation: 'deleted',
      })
      return true
    })
  }

  deleteMany(keys: readonly K[]): Promise<number> {
    return this.host.enqueue(async () => {
      if (this.host.enforcePerRecordKeySafety) {
        for (const key of keys) {
          assertSafePerRecordKey(this.host.domainName, key)
        }
      }
      const present = [...new Set(keys)].filter(key => this.records.has(key))
      if (present.length === 0) return 0
      for (const key of present) {
        this.host.persistDelete(this.tableName, key)
        this.records.delete(key)
      }
      for (const key of present) {
        this.host.emitChanged({
          domain: this.host.domainName,
          table: this.tableName,
          key,
          operation: 'deleted',
        })
      }
      return present.length
    })
  }

  update(key: K, fn: (current: V) => V): Promise<V> {
    return this.host.enqueue(async () => {
      if (this.host.enforcePerRecordKeySafety) {
        assertSafePerRecordKey(this.host.domainName, key)
      }
      if (!this.records.has(key)) {
        throw new DomainError(
          'missing-key',
          `domain '${this.host.domainName}' table '${this.tableName}' has no record '${key}' to update`,
          { domain: this.host.domainName, table: this.tableName, key },
        )
      }
      const next = fn(this.records.get(key) as V)
      const parsed = validateWithSchema(this.host.domainName, this.tableName, key, this.schema, next)
      this.host.persistPut(this.tableName, key, parsed)
      this.records.set(key, parsed)
      this.host.emitChanged({
        domain: this.host.domainName,
        table: this.tableName,
        key,
        operation: 'put',
        value: parsed,
      })
      return parsed
    })
  }
}

function validateWithSchema<T>(
  domain: string,
  table: string,
  key: string,
  schema: ZodType<T>,
  value: unknown,
): T {
  const res = schema.safeParse(value)
  if (!res.success) {
    throw new DomainError(
      'invalid-record',
      `domain '${domain}'${table ? ` table '${table}' key '${key}'` : ' global'} failed schema validation: ${res.error.message}`,
      { cause: res.error, domain, table, key },
    )
  }
  return res.data
}

class InMemoryDomainImpl {
  readonly name: string
  private readonly ctx: MockContextLike | undefined
  private readonly unit: PersistedUnit
  private readonly onClosed: () => void
  private readonly tables = new Map<string, InMemoryKvTable<string, unknown>>()
  private globalValue: unknown
  private readonly globalHandle?: DomainGlobal<unknown>
  private chain: Promise<void> = Promise.resolve()
  private disposing = false
  private closed = false
  private disposal?: Promise<void>

  constructor(
    ctx: MockContextLike | undefined,
    spec: DomainSpec,
    unit: PersistedUnit,
    records: Map<string, Map<string, unknown>>,
    globalValue: unknown,
    onClosed: () => void,
  ) {
    this.ctx = ctx
    this.unit = unit
    this.onClosed = onClosed
    this.name = spec.name
    const host: TableHost = {
      domainName: spec.name,
      enforcePerRecordKeySafety: spec.layout === 'per-record',
      enqueue: job => this.enqueue(job),
      assertReadable: () => this.assertReadable(),
      emitChanged: change => this.emitChanged(change),
      persistPut: (table, key, value) => {
        let map = this.unit.tables.get(table)
        if (!map) {
          map = new Map()
          this.unit.tables.set(table, map)
        }
        map.set(key, structuredClone(value))
      },
      persistDelete: (table, key) => {
        this.unit.tables.get(table)?.delete(key)
      },
    }
    for (const [tableName, tableSpec] of Object.entries(spec.tables)) {
      const tableRecords = records.get(tableName) ?? new Map<string, unknown>()
      this.tables.set(tableName, new InMemoryKvTable(host, tableName, tableSpec.valueSchema, tableRecords))
    }
    if (spec.global !== undefined) {
      const globalSchema = spec.global.schema
      this.globalValue = globalValue
      this.globalHandle = {
        get: () => {
          this.assertReadable()
          return this.globalValue
        },
        set: value => this.enqueue(async () => {
          const parsed = validateWithSchema(this.name, '', '', globalSchema, value)
          this.unit.global = structuredClone(parsed)
          this.unit.hasGlobal = true
          this.globalValue = parsed
          this.emitChanged({
            domain: this.name,
            table: '',
            key: '',
            operation: 'put',
            value: parsed,
          })
        }),
      }
    }
  }

  get global(): DomainGlobal<unknown> {
    if (this.globalHandle === undefined) {
      throw new Error(`domain '${this.name}' declares no global`)
    }
    return this.globalHandle
  }

  table(name: string): KvTable<string, unknown> {
    const t = this.tables.get(name)
    if (t === undefined) {
      throw new Error(`domain '${this.name}' declares no table '${name}'`)
    }
    return t
  }

  close(): Promise<void> {
    this.disposal ??= this.runClose()
    return this.disposal
  }

  private async runClose(): Promise<void> {
    this.disposing = true
    await this.chain
    this.closed = true
    this.onClosed()
  }

  private emitChanged(change: DomainChanged): void {
    if (!this.ctx) return
    try {
      this.ctx.emit('domain/changed', change)
    } catch (error) {
      this.ctx.logger.warn(`domain '${this.name}': domain/changed listener failed: ${String(error)}`)
    }
  }

  private enqueue<T>(job: () => Promise<T>): Promise<T> {
    if (this.disposing) {
      return Promise.reject(new DomainError('closed', `domain '${this.name}' is closed`, { domain: this.name }))
    }
    const result = this.chain.then(() => job())
    this.chain = result.then(noop, noop)
    return result
  }

  private assertReadable(): void {
    if (this.closed) {
      throw new DomainError('closed', `domain '${this.name}' is closed`, { domain: this.name })
    }
  }
}

/**
 * Create an in-memory `DomainFacility` compatible with DSH `ctx.storageDomain`.
 * Pass `ctx` so every durable write emits `'domain/changed'` on the mock context.
 */
export function createInMemoryDomainFacility(ctx?: MockContextLike): InMemoryDomainFacility {
  const openDomains = new Map<string, InMemoryDomainImpl>()
  const persistedUnits = new Map<string, PersistedUnit>()
  const backedUpRecords: Array<{ domain: string; table: string; key: string; raw: unknown }> = []

  const getOrCreateUnit = (name: string): PersistedUnit => {
    let unit = persistedUnits.get(name)
    if (!unit) {
      unit = { global: null, hasGlobal: false, tables: new Map() }
      persistedUnits.set(name, unit)
    }
    return unit
  }

  return {
    backedUpRecords,

    seed(domainName: string, data: DomainSeed): void {
      const unit = getOrCreateUnit(domainName)
      if ('global' in data && data.global !== undefined) {
        unit.global = structuredClone(data.global)
        unit.hasGlobal = data.global !== null
      }
      if (data.tables) {
        for (const [tableName, entries] of Object.entries(data.tables)) {
          let map = unit.tables.get(tableName)
          if (!map) {
            map = new Map()
            unit.tables.set(tableName, map)
          }
          for (const [k, v] of Object.entries(entries)) {
            map.set(k, structuredClone(v))
          }
        }
      }
    },

    snapshot(domainName: string) {
      const unit = persistedUnits.get(domainName)
      if (!unit) return undefined
      const tables: Record<string, Record<string, unknown>> = {}
      for (const [tableName, map] of unit.tables) {
        tables[tableName] = Object.fromEntries([...map.entries()].map(([k, v]) => [k, structuredClone(v)]))
      }
      return {
        global: unit.hasGlobal ? structuredClone(unit.global) : null,
        tables,
      }
    },

    async open<S extends DomainSpec>(spec: S): Promise<Domain<S>> {
      defineDomain(spec)
      if (openDomains.has(spec.name)) {
        throw new DomainError('already-open', `domain '${spec.name}' is already open`, { domain: spec.name })
      }
      const unit = getOrCreateUnit(spec.name)
      const tables = new Map<string, Map<string, unknown>>()
      for (const [tableName, tableSpec] of Object.entries(spec.tables)) {
        const records = new Map<string, unknown>()
        const stored = unit.tables.get(tableName)
        if (stored) {
          for (const [key, raw] of [...stored.entries()]) {
            try {
              const parsed = validateWithSchema(spec.name, tableName, key, tableSpec.valueSchema, structuredClone(raw))
              records.set(key, parsed)
            } catch (error) {
              if (spec.invalidRecords !== 'backup-and-skip') throw error
              backedUpRecords.push({ domain: spec.name, table: tableName, key, raw: structuredClone(raw) })
              stored.delete(key)
              ctx?.logger.error(
                `domain '${spec.name}': stored record '${key}' in table '${tableName}' failed schema validation; backed up and skipped`,
              )
            }
          }
        }
        tables.set(tableName, records)
      }

      let globalValue: unknown = undefined
      if (spec.global !== undefined) {
        if (unit.hasGlobal) {
          globalValue = validateWithSchema(spec.name, '', '', spec.global.schema, structuredClone(unit.global))
        } else {
          globalValue = spec.global.initial
        }
      }

      const impl = new InMemoryDomainImpl(ctx, spec, unit, tables, globalValue, () => {
        if (openDomains.get(spec.name) === impl) {
          openDomains.delete(spec.name)
        }
      })
      openDomains.set(spec.name, impl)
      return impl as unknown as Domain<S>
    },

    async closeAll(): Promise<void> {
      await Promise.all([...openDomains.values()].map(d => d.close()))
    },
  }
}
