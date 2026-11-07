import { migrate } from 'drizzle-orm/postgres-js/migrator'
import { env } from '../env.ts'
import { connectOwner } from './client.ts'
import { setupAppRole } from './roles.ts'
import { seedReferenceData } from './seed.ts'

const owner = connectOwner()
await migrate(owner, { migrationsFolder: './drizzle' })
await setupAppRole(owner, env.DATABASE_URL)
await seedReferenceData(owner)
console.log('Migrations applied')
process.exit(0)
