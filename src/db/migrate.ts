import { migrate } from 'drizzle-orm/postgres-js/migrator'
import { db } from './client.ts'
import { seedReferenceData } from './seed.ts'

await migrate(db, { migrationsFolder: './drizzle' })
await seedReferenceData(db)
console.log('Migrations applied')
process.exit(0)
