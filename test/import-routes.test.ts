import { expect, test } from 'vitest'
import { AppError, createRouter, handleError } from '../src/lib/errors.ts'
import { importRoutes } from '../src/lib/import-routes.ts'
import { sheetFile } from './helpers.ts'

const columns = [{ key: 'a', header: 'A', example: 'x' }]

async function post(run: () => Promise<never>) {
  const app = createRouter()
  app.use(async (c, next) => {
    c.set('user', { id: 'u1' } as never)
    await next()
  })
  app.route('/', importRoutes({ tag: 't', middleware: [], columns, templateFilename: 't.xlsx', returns: 'summary', run }))
  app.onError(handleError)
  const body = new FormData()
  body.set('file', await sheetFile([['A'], ['x']]))
  return app.request('/import', { method: 'POST', body })
}

test.each(['23505', '23503', '40P01'])('an import that hits pg %s answers 409 IMPORT_CONFLICT', async (code) => {
  const res = await post(async () => { throw Object.assign(new Error('dup'), { code }) })
  expect(res.status).toBe(409)
  expect((await res.json()).error).toMatchObject({ code: 'IMPORT_CONFLICT', message: 'Data berubah saat impor berlangsung. Unggah ulang file.' })
})

test('other import errors pass through unchanged', async () => {
  const res = await post(async () => { throw new AppError(400, 'NOPE', 'Tidak boleh') })
  expect(res.status).toBe(400)
  expect((await res.json()).error).toMatchObject({ code: 'NOPE', message: 'Tidak boleh' })
})
