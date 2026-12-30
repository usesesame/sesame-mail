import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const tokens = readFileSync(join(root, 'design', 'tokens.css'), 'utf8')

const requiredTokens = [
  '--font-ui',
  '--font-display',
  '--font-code',
  '--frame',
  '--frame-ink',
  '--sheet',
  '--pane',
  '--surface',
  '--surface-raised',
  '--text',
  '--text-muted',
  '--accent',
  '--accent-link',
  '--gold',
  '--gold-ink',
  '--shadow-sheet',
  '--glide',
]

const missing = requiredTokens.filter((name) => !tokens.includes(`${name}:`))
if (missing.length > 0) {
  process.stderr.write(`Missing required Sesame design tokens: ${missing.join(', ')}\n`)
  process.exit(1)
}

const favicon = readFileSync(join(root, 'public', 'favicon.svg'), 'utf8')
if (!favicon.includes('aria-label="Sesame Mail"') || !favicon.includes('#F2CE6C') || !favicon.includes('#23372A')) {
  process.stderr.write('public/favicon.svg does not match the Sesame Mail A3 mark.\n')
  process.exit(1)
}
