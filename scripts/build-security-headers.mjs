import { writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const distDir = join(root, 'dist')

function parseOrigin(raw) {
  if (!raw) return null
  try {
    const parsed = new URL(raw)
    if (parsed.protocol === 'https:') return parsed.origin
  } catch {
    return null
  }
  return null
}

const connectOrigins = new Set(["'self'"])
for (const envKey of [
  'VITE_SESAME_OIDC_ISSUER',
  'VITE_SESAME_JMAP_URL',
  'VITE_SESAME_ACCOUNT_API_URL',
]) {
  const origin = parseOrigin(process.env[envKey])
  if (origin) connectOrigins.add(origin)
}

const imageOrigins = new Set(["'self'"])
const proxyOrigin = parseOrigin(process.env.VITE_SESAME_IMAGE_PROXY_ORIGIN)
if (proxyOrigin) imageOrigins.add(proxyOrigin)

const headers = [
  '/*',
  `  Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src ${[...imageOrigins].join(' ')}; connect-src ${[...connectOrigins].join(' ')}; form-action 'none'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'`,
  '  Cross-Origin-Opener-Policy: same-origin',
  '  Referrer-Policy: no-referrer',
  '  X-Content-Type-Options: nosniff',
  '  X-Frame-Options: DENY',
  '  Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=()',
  '',
].join('\n')

writeFileSync(join(distDir, '_headers'), headers, 'utf8')
