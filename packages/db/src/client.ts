import type { Logger } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import * as schema from './schema'
import { normalizeDatabaseUrl } from './url'

export type CreateDbOptions = {
  /** 流した SQL を受け取る（テストで問い合わせの回数を数えるときなど） */
  logger?: Logger
}

export function createDb(url: string, options: CreateDbOptions = {}) {
  const client = postgres(normalizeDatabaseUrl(url), { max: 10 })
  return drizzle(client, { schema, casing: 'snake_case', logger: options.logger })
}

export type Db = ReturnType<typeof createDb>
