import { writeFileSync } from 'node:fs'
import { buildOpenApiDocument } from '../app.ts'

writeFileSync('openapi.json', JSON.stringify(buildOpenApiDocument(), null, 2) + '\n')
process.exit(0)
