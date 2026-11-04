import { migrate } from 'drizzle-orm/postgres-js/migrator'
import { db } from './client.ts'

await migrate(db, { migrationsFolder: './drizzle' })
console.log('Migrations applied')
process.exit(0)
