// Which database a test worker uses (SAK-112). Test files run side by side, and each test empties every table, so each
// worker (VITEST_POOL_ID, 1 to maxWorkers) gets its own copy: academic_test_1, academic_test_2 and so on, made and
// migrated by global-setup.ts. The oracle tests keep the plain academic_test. Nothing here imports the app, so
// worker-db.ts can run it before src/env.ts reads the URLs.

/** The URL with its database named `academic_test_<worker>` (or whatever the base `*_test` name is), all else kept */
export function workerDatabaseUrl(url: string, worker: string): string {
  const u = new URL(url)
  u.pathname = `/${u.pathname.slice(1).replace(/_\d+$/, '')}_${worker}`
  return u.toString()
}

/** Each test empties every table, so never point the tests at academic_dev or academic_prod */
export function assertTestDatabase(name: string): void {
  if (!/_test(_\d+)?$/.test(name)) throw new Error(`Tests only run against a *_test database, not ${name}`)
}
