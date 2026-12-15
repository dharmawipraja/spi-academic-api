import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { firstRow } from '../lib/rows.ts'

/**
 * The API logs in as its own role, the user in DATABASE_URL. It can read and write rows and add
 * audit rows, but it can't change the schema or rewrite the audit log. Runs as the owner after
 * every migration, so new tables are covered and the password follows DATABASE_URL.
 */
export async function setupAppRole(owner: PostgresJsDatabase<Record<string, unknown>>, appUrl: string): Promise<void> {
  const url = new URL(appUrl)
  const role = decodeURIComponent(url.username)
  const password = decodeURIComponent(url.password)
  await owner.transaction(async (tx) => {
    const me = firstRow(await tx.execute<{ name: string }>(sql`select current_user as name`))
    if (me.name === role) throw new Error('DATABASE_URL must log in as its own role, not as the owner in DATABASE_OWNER_URL')
    // DDL takes no bind parameters, so Postgres' format() quotes the role (%I) and the password (%L)
    const run = async (template: string, ...args: string[]) => {
      const values = sql.join(args.map((a) => sql`${a}::text`), sql`, `)
      const { stmt } = firstRow(await tx.execute<{ stmt: string }>(sql`select format(${template}::text, ${values}) as stmt`))
      await tx.execute(sql.raw(stmt))
    }
    const [exists] = await tx.execute(sql`select 1 from pg_roles where rolname = ${role}`)
    await run(exists ? 'alter role %I login password %L' : 'create role %I login password %L', role, password)
    await run('grant select, insert, update, delete on all tables in schema public to %I', role)
    await run('grant usage, select on all sequences in schema public to %I', role)
    await run('revoke update, delete on audit_logs from %I', role)
    // Deleting a user would null audit_logs.actor_id through the foreign key, which runs with the owner's rights.
    // Accounts are deactivated, never deleted.
    await run('revoke delete on users from %I', role)
    // The one settings row holds the running No Sertifikat count, which never resets
    await run('revoke delete on app_settings from %I', role)
  })
}
