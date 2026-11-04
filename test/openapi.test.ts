import { readFileSync } from 'node:fs'
import { expect, test } from 'vitest'
import { buildOpenApiDocument } from '../src/app.ts'

test('openapi.json matches the routes', () => {
  const committed = JSON.parse(readFileSync('openapi.json', 'utf8'))
  expect(buildOpenApiDocument()).toEqual(committed)
})
