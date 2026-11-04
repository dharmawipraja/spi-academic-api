import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import * as schema from './schema.ts'
import { env } from '../env.ts'

export const db = drizzle(postgres(env.DATABASE_URL), { schema, casing: 'snake_case' })

// The db itself or a transaction handle
export type DbOrTx = typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0]
