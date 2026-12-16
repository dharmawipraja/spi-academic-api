import type { MiddlewareHandler } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { createRoute, z } from '@hono/zod-openapi'
import { pgError } from '../db/errors.ts'
import { AppError, createRouter } from './errors.ts'
import type { OpenAPIHono } from '@hono/zod-openapi'
import { authErrors, errors, json, security, xlsxContent } from './openapi.ts'
import { actorOf } from './request.ts'
import { readSheet, writeTemplate, xlsxResponse } from './spreadsheet.ts'
import type { Column, SheetRow } from './spreadsheet.ts'
import type { Actor, AppEnv } from '../types.ts'

// preview: on a check (dryRun), who would go in, so staff can see it's the right file before an import that can't be undone.
// warnings: what staff should know but doesn't stop the import (the students' NIMs kasir doesn't know).
export type ImportOutcome = { imported: number; preview?: string[]; warnings?: string[]; file?: Uint8Array; filename?: string }

export const ImportSummary = z.object({ imported: z.number().int(), preview: z.array(z.string()).optional(), warnings: z.array(z.string()).optional() }).openapi('ImportSummary')

// Upload routes share it: the whole request, file included, up to 10 MB
export const uploadLimit = bodyLimit({
  maxSize: 10 * 1024 * 1024,
  onError: () => {
    throw new AppError(413, 'FILE_TOO_LARGE', 'Ukuran file maksimal 10 MB')
  },
})

// Mount inside a module router with .route('/', importRoutes(...))
export function importRoutes(opts: {
  tag: string
  middleware: readonly MiddlewareHandler<AppEnv>[]
  columns: readonly Column[]
  templateFilename: string
  returns: 'summary' | 'accounts'
  // dryRun: check everything, write nothing, and say how many rows would go in
  run: (rows: SheetRow[], actor: Actor, dryRun?: boolean) => Promise<ImportOutcome>
}): OpenAPIHono<AppEnv> {
  const common = { tags: [opts.tag], security }

  const templateRoute = createRoute({
    ...common,
    middleware: opts.middleware as MiddlewareHandler<AppEnv>[],
    method: 'get',
    path: '/import-template',
    responses: { 200: { content: xlsxContent, description: 'Templat impor (.xlsx)' }, ...authErrors },
  })

  const importRoute = createRoute({
    ...common,
    middleware: [...opts.middleware, uploadLimit] as MiddlewareHandler<AppEnv>[],
    method: 'post',
    path: '/import',
    request: {
      // dryRun=1: the check staff see before they confirm. An import can't be undone, so nothing is written until they do.
      query: z.object({ dryRun: z.literal('1').optional() }),
      body: {
        content: { 'multipart/form-data': { schema: z.object({ file: z.instanceof(File).openapi({ type: 'string', format: 'binary' }) }) } },
        required: true,
      },
    },
    responses: {
      200: opts.returns === 'summary'
        ? { content: json(ImportSummary), description: 'Jumlah baris yang diimpor; dengan dryRun=1, jumlah baris yang akan diimpor dan belum ada yang disimpan' }
        : { content: { ...xlsxContent, ...json(ImportSummary) }, description: 'Daftar akun baru berisi kata sandi sementara (.xlsx); dengan dryRun=1, jumlah baris yang akan diimpor (JSON) dan belum ada yang disimpan' },
      ...authErrors,
      413: errors('File terlalu besar'),
      415: errors('Jenis file tidak diizinkan'),
      409: errors('Data berubah saat impor berlangsung'),
      422: errors('File tidak valid; tidak ada baris yang diimpor'),
    },
  })

  return createRouter()
    .openapi(templateRoute, async (c) => xlsxResponse(c, await writeTemplate(opts.columns), opts.templateFilename) as never)
    .openapi(importRoute, async (c) => {
      const rows = await readSheet(c.req.valid('form').file, opts.columns)
      const dryRun = c.req.valid('query').dryRun === '1'
      // Validation runs before the write transaction, so a concurrent change can trip a constraint or deadlock; the transaction already rolled back
      const outcome = await opts.run(rows, actorOf(c), dryRun).catch((err) => {
        const { code } = pgError(err)
        throw code === '23505' || code === '23503' || code === '40P01' ? new AppError(409, 'IMPORT_CONFLICT', 'Data berubah saat impor berlangsung. Unggah ulang file.') : err
      })
      if (opts.returns === 'summary' || dryRun) return c.json({ imported: outcome.imported, ...(dryRun && outcome.preview ? { preview: outcome.preview } : {}), ...(outcome.warnings ? { warnings: outcome.warnings } : {}) }, 200) as never
      return xlsxResponse(c, outcome.file!, outcome.filename!) as never
    })
}
