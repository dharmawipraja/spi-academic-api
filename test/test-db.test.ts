import { expect, test } from 'vitest'
import { assertTestDatabase, workerDatabaseUrl } from './test-db.ts'

// Test files run side by side, each worker on its own copy of academic_test (SAK-112)
test('a worker gets its own academic_test_<n> on the same server, user and password', () => {
  expect(workerDatabaseUrl('postgres://u:p%40ss@localhost:5432/academic_test', '3')).toBe('postgres://u:p%40ss@localhost:5432/academic_test_3')
  // Run again for the next test file in the same worker, the name doesn't grow
  expect(workerDatabaseUrl('postgres://u:p@localhost:5432/academic_test_3', '3')).toBe('postgres://u:p@localhost:5432/academic_test_3')
})

test('the tests only ever empty a *_test or *_test_<n> database', () => {
  for (const name of ['academic_test', 'academic_test_1', 'academic_test_12']) expect(() => assertTestDatabase(name)).not.toThrow()
  for (const name of ['academic_dev', 'academic_prod', 'academic_test_', 'academic_test_x', 'academic_testing'])
    expect(() => assertTestDatabase(name)).toThrow(`Tests only run against a *_test database, not ${name}`)
})
