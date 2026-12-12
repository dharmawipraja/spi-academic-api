// Every *Shared* block of this repo's ARCHITECTURE.md, from its marker line to the next heading, must match the other
// repo's copy word for word (ARCHITECTURE.md, Git and docs). The same file sits in both repos; the title says which repo
// this is. Skipped when the other repo isn't next to this one, as on GitHub Actions.
import { existsSync, readFileSync } from 'node:fs'

const MARKER = /^(\*\*Both repos\.\*\* )?\*Shared: /

function fail(message: string): never {
  console.error(message)
  process.exit(1)
}

function sharedBlocks(text: string): Map<string, string> {
  const blocks = new Map<string, string>()
  let heading = ''
  let block: string[] | null = null
  const close = () => {
    if (block) blocks.set(heading, block.join('\n').trim())
    block = null
  }
  for (const line of text.split('\n')) {
    if (/^#{1,4} /.test(line)) {
      close()
      heading = line
    } else if (MARKER.test(line)) {
      close()
      block = []
    } else block?.push(line)
  }
  close()
  return blocks
}

const own = readFileSync('ARCHITECTURE.md', 'utf8')
const repo = /^# Architecture: (academic-api|academic-web)$/m.exec(own)?.[1] ?? fail('ARCHITECTURE.md has no "# Architecture: academic-api" or "academic-web" title')
const path = `../${repo === 'academic-api' ? 'academic-web' : 'academic-api'}/ARCHITECTURE.md`
if (!existsSync(path)) {
  console.log(`check:rules skipped: ${path} not found, so the shared rules were not compared`)
  process.exit(0)
}

const mine = sharedBlocks(own)
const theirs = sharedBlocks(readFileSync(path, 'utf8'))
if (mine.size === 0) fail('ARCHITECTURE.md has no *Shared* blocks: check the marker lines')
const differ = [...new Set([...mine.keys(), ...theirs.keys()])].filter((h) => mine.get(h) !== theirs.get(h))
if (differ.length > 0) fail(`The shared rules differ from ${path} under: ${differ.join(', ')}. Change both copies together.`)
console.log(`check:rules: the ${mine.size} shared blocks match ${path}`)
