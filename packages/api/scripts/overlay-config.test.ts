import { describe, expect, test } from 'bun:test'
import { overlay, sharedWithBase } from './overlay-config'

const base = {
  name: 'glance',
  vars: { APP_URL: 'https://a.example', ALLOWED_HD: 'a.example' },
  assets: { directory: '../web/dist', run_worker_first: ['/api/*'] },
  d1_databases: [{ binding: 'GLANCE_DB', database_name: 'glance-db', database_id: 'id-1' }],
  r2_buckets: [{ binding: 'GLANCE_FILES', bucket_name: 'glance-files' }],
  kv_namespaces: [{ binding: 'GLANCE_SESSIONS', id: 'kv-1' }],
  ai: { binding: 'AI' },
  triggers: { crons: ['0 * * * *'] },
}

const second = {
  name: 'glance-two',
  vars: { APP_URL: 'https://b.example', ALLOWED_HD: '*', USER_STORAGE_LIMIT_MB: '20' },
  assets: { run_worker_first: ['/*', '!/assets/*'] },
  d1_databases: [{ binding: 'GLANCE_DB', database_name: 'glance-two-db', database_id: 'id-2' }],
  r2_buckets: [{ binding: 'GLANCE_FILES', bucket_name: 'glance-two-files' }],
  kv_namespaces: [{ binding: 'GLANCE_SESSIONS', id: 'kv-2' }],
  ai: null,
}

describe('overlay', () => {
  const merged = overlay(base, second) as typeof base & { vars: Record<string, string> }

  test('objects merge key by key', () => {
    expect(merged.vars).toEqual({ APP_URL: 'https://b.example', ALLOWED_HD: '*', USER_STORAGE_LIMIT_MB: '20' })
    expect(merged.assets).toEqual({ directory: '../web/dist', run_worker_first: ['/*', '!/assets/*'] })
  })

  test('arrays are replaced whole', () => {
    expect(merged.d1_databases).toEqual(second.d1_databases)
  })

  test('null removes a key', () => {
    expect('ai' in merged).toBe(false)
  })

  test('what the overlay does not name is kept', () => {
    expect(merged.triggers).toEqual(base.triggers)
  })

  test('the base is not changed', () => {
    expect(base.name).toBe('glance')
    expect(base.vars.ALLOWED_HD).toBe('a.example')
    expect(base.ai).toEqual({ binding: 'AI' })
  })
})

describe('sharedWithBase', () => {
  test('a full overlay shares nothing', () => {
    expect(sharedWithBase(base, overlay(base, second))).toEqual([])
  })

  test('an overlay that only changes settings is refused on every shared resource', () => {
    const problems = sharedWithBase(base, overlay(base, { vars: { ALLOWED_HD: '*' } }))
    expect(problems).toHaveLength(5)
    expect(problems[0]).toContain('name')
  })

  test('each shared resource is named', () => {
    const one = (patch: object) => sharedWithBase(base, overlay(base, { ...second, ...patch }))
    expect(one({ name: 'glance' })).toEqual(['name: the worker name is the same as the base config'])
    expect(one({ d1_databases: base.d1_databases })).toHaveLength(2)
    expect(one({ r2_buckets: base.r2_buckets })[0]).toContain('r2_buckets')
    expect(one({ kv_namespaces: base.kv_namespaces })[0]).toContain('kv_namespaces')
  })

  test('a config with no KV (the content worker) is fine', () => {
    const content = { name: 'glance-content', d1_databases: base.d1_databases, r2_buckets: base.r2_buckets }
    const over = { name: 'two-content', d1_databases: second.d1_databases, r2_buckets: second.r2_buckets }
    expect(sharedWithBase(content, overlay(content, over))).toEqual([])
  })
})
