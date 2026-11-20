import { readFileSync, readdirSync } from 'node:fs'
import { expect, test } from 'vitest'

// A migration runs before the new API starts and stays when the release is rolled back, so it must keep the previous
// release working (ARCHITECTURE.md). These statements take away or change something that release reads or writes.
const BREAKING = [
  /\bDROP\s+(TABLE|COLUMN|TYPE|VIEW)\b/i,
  /\bRENAME\b/i,
  /\bALTER\s+COLUMN\s+\S+\s+(SET\s+DATA\s+)?TYPE\b/i,
  /\bSET\s+NOT\s+NULL\b/i,
  /\bDROP\s+DEFAULT\b/i,
]
// A line of its own above the statement, with a reason: the release before the previous one stopped using it
const ROLLBACK_SAFE = /^[ \t]*--[ \t]*rollback-safe:[ \t]*\S/m

/** The statements of a migration that would break the previous release and have no rollback-safe comment */
function breaking(migration: string): string[] {
  return migration.split('--> statement-breakpoint').flatMap((chunk) => {
    if (ROLLBACK_SAFE.test(chunk)) return []
    // Function bodies, strings and comments hold words, not statements
    const code = chunk.replace(/\$(\w*)\$[\s\S]*?\$\1\$|'(?:[^']|'')*'|--[^\n]*/g, ' ')
    return code.split(';').map((s) => s.trim()).filter((s) => s && (
      BREAKING.some((rule) => rule.test(s)) ||
      // The previous release inserts rows without the new column
      (/\bADD\s+COLUMN\b/i.test(s) && /\bNOT\s+NULL\b/i.test(s) && !/\bDEFAULT\b/i.test(s))
    ))
  })
}

test('no migration after the baseline breaks the previous release without saying why', () => {
  // The baseline builds an empty database, so there is no earlier release for it to keep working
  const files = readdirSync('drizzle').filter((f) => f.endsWith('.sql') && f !== '0000_baseline.sql')
  expect(files.length).toBeGreaterThan(0)
  expect(files.flatMap((f) => breaking(readFileSync(`drizzle/${f}`, 'utf8')).map((s) => `${f}: ${s}`))).toEqual([])
})

test('the check catches drops, renames, type changes and new required columns, and lets a rollback-safe one through', () => {
  for (const sql of [
    'ALTER TABLE "a" DROP COLUMN "b";',
    'DROP TABLE "a" CASCADE;',
    'ALTER TABLE "a" RENAME COLUMN "b" TO "c";',
    'ALTER TABLE "a" ALTER COLUMN "b" SET DATA TYPE text;',
    'ALTER TABLE "a" ALTER COLUMN "b" SET NOT NULL;',
    'ALTER TABLE "a" ALTER COLUMN "b" DROP DEFAULT;',
    'ALTER TABLE "a" ADD COLUMN "b" text NOT NULL;',
    'DROP TYPE "public"."status";',
    // A reason is required
    '-- rollback-safe:\nALTER TABLE "a" DROP COLUMN "c";',
  ]) expect(breaking(sql), sql).toHaveLength(1)

  for (const sql of [
    'ALTER TABLE "a" ADD COLUMN "b" text;--> statement-breakpoint\nALTER TABLE "a" ADD COLUMN "c" integer NOT NULL DEFAULT 0;',
    'CREATE TABLE "a" ("id" uuid PRIMARY KEY NOT NULL, "b" text NOT NULL);',
    "CREATE OR REPLACE FUNCTION f() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'no DROP COLUMN'; END $$ LANGUAGE plpgsql; -- DROP TABLE later",
    'ALTER TABLE "a" ADD COLUMN "b" text;--> statement-breakpoint\n-- rollback-safe: v1.4.0 stopped reading a.c\nALTER TABLE "a" DROP COLUMN "c";',
  ]) expect(breaking(sql), sql).toEqual([])
})
