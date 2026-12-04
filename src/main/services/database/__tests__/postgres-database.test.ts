import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { DbSchemaInfo, ResolvedDbCredential } from '../types'

const clients = vi.hoisted(() => ({
  instances: [] as Array<{
    config: Record<string, unknown>
    connect: ReturnType<typeof vi.fn>
    query: ReturnType<typeof vi.fn>
    end: ReturnType<typeof vi.fn>
  }>
}))

vi.mock('pg', () => ({
  Client: class {
    connect = vi.fn(async () => {})
    end = vi.fn(async () => {})
    query = vi.fn(async (sql: string) => {
      const database = String(this.config.database ?? 'postgres')
      if (sql.includes('schemata')) return { rows: [{ schema_name: database }, { schema_name: 'pg_catalog' }] }
      if (sql.includes('pg_index')) return { rows: [{ column_name: `${database}_id` }] }
      if (sql.includes('information_schema.columns')) return { rows: [{ column_name: `${database}_id` }] }
      if (sql.includes(' AS name')) return { rows: [{ name: `${database}_object` }] }
      return { rows: [{ table_name: `${database}_table` }] }
    })
    constructor(readonly config: Record<string, unknown>) {
      clients.instances.push(this)
    }
  }
}))

import { PostgresDriverAdapter } from '../drivers/postgres-driver'

const credential = (database: string | null): ResolvedDbCredential =>
  ({
    dbType: 'postgresql',
    host: 'localhost',
    port: 5432,
    username: 'test',
    password: 'test',
    database,
    sslMode: 'require'
  }) as ResolvedDbCredential

describe('PostgreSQL metadata database selection', () => {
  beforeEach(() => {
    clients.instances.length = 0
  })

  it.each([null, 'configured'])('isolates metadata requests with database %s', async (database) => {
    const adapter = new PostgresDriverAdapter()
    const handle = await adapter.connect(credential(database))
    const results: Array<{ tables: string[]; columns: string[]; schemas: DbSchemaInfo[]; pk: string[] | null; objects: string[][] }> = []
    for (const target of ['first', 'second']) {
      const objects: string[][] = []
      for (const kind of ['tables', 'views', 'functions', 'procedures'] as const) {
        objects.push(await adapter.listObjects(handle, target, 'public', kind))
      }
      results.push({
        tables: await adapter.listTables(handle, target),
        columns: await adapter.listColumns(handle, target, 'items'),
        schemas: await adapter.listSchemas(handle, target),
        pk: await adapter.detectPrimaryKey(handle, target, 'items', 'public'),
        objects
      })
    }
    for (const [index, target] of ['first', 'second'].entries()) {
      expect(results[index]).toEqual({
        tables: [`${target}_table`],
        columns: [`${target}_id`],
        schemas: [
          { name: target, isSystem: false },
          { name: 'pg_catalog', isSystem: true }
        ],
        pk: [`${target}_id`],
        objects: Array.from({ length: 4 }, () => [`${target}_object`])
      })
    }
    const [base, ...scoped] = clients.instances
    expect(base.query).not.toHaveBeenCalled()
    expect(base.end).not.toHaveBeenCalled()
    expect(scoped).toHaveLength(16)
    for (const client of scoped) {
      expect(client.config).toEqual({ ...base.config, database: client.config.database })
      expect(client.connect).toHaveBeenCalledOnce()
      expect(client.end).toHaveBeenCalledOnce()
    }
    await adapter.disconnect(handle)
    expect(base.end).toHaveBeenCalledOnce()
  })

  it('reuses the base connection for its configured database or an empty database name', async () => {
    const adapter = new PostgresDriverAdapter()
    const handle = await adapter.connect(credential('configured'))
    expect(await adapter.listTables(handle, 'configured')).toEqual(['configured_table'])
    expect(await adapter.listTables(handle, '')).toEqual(['configured_table'])
    expect(clients.instances).toHaveLength(1)
    expect(clients.instances[0].end).not.toHaveBeenCalled()
  })

  it.each(['connect', 'query'] as const)('closes scoped clients when %s fails without falling back to the base database', async (method) => {
    const adapter = new PostgresDriverAdapter()
    const handle = await adapter.connect(credential('configured'))
    // Intercept construction to fail the next scoped client's operation.
    const push = vi.spyOn(clients.instances, 'push').mockImplementationOnce((client) => {
      client[method].mockRejectedValueOnce(new Error('target unavailable'))
      return Array.prototype.push.call(clients.instances, client)
    })
    try {
      await expect(adapter.listTables(handle, 'other')).rejects.toThrow('target unavailable')
      expect(clients.instances[1].end).toHaveBeenCalledOnce()
      expect(clients.instances[0].query).not.toHaveBeenCalled()
      expect(clients.instances[0].end).not.toHaveBeenCalled()
    } finally {
      push.mockRestore()
    }
  })

  it.each(['listTables', 'listSchemas', 'listObjects', 'listColumns'] as const)('propagates %s query failures', async (method) => {
    const adapter = new PostgresDriverAdapter()
    const query = vi.fn().mockRejectedValue(new Error('permission denied'))
    const handle = { query }
    const request =
      method === 'listObjects'
        ? adapter.listObjects(handle, 'db', 'public', 'views')
        : method === 'listColumns'
          ? adapter.listColumns(handle, 'db', 'items')
          : adapter[method](handle, 'db')
    await expect(request).rejects.toThrow('permission denied')
  })
})
