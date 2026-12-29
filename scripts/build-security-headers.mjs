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
    if (parsed.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)) return parsed.origin
  } catch {
    return null
  }
  return null
}

export function securityHeaderLines(env) {
  const connectOrigins = new Set(["'self'"])
  for (const envKey of ['VITE_SESAME_OIDC_ISSUER', 'VITE_SESAME_JMAP_URL', 'VITE_SESAME_ACCOUNT_API_URL']) {
    const origin = parseOrigin(env[envKey])
    if (origin) connectOrigins.add(origin)
  }
  const imageOrigins = new Set(["'self'", 'https:', 'blob:'])
  const proxyOrigin = parseOrigin(env.VITE_SESAME_IMAGE_PROXY_ORIGIN)
  if (proxyOrigin) imageOrigins.add(proxyOrigin)
  return [
    `Content-Security-Policy: default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; font-src 'self'; img-src ${[...imageOrigins].join(' ')}; connect-src ${[...connectOrigins].join(' ')}; form-action 'none'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'`,
    'Cross-Origin-Opener-Policy: same-origin',
    'Referrer-Policy: no-referrer',
    'X-Content-Type-Options: nosniff',
    'X-Frame-Options: DENY',
    'Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=()',
  ]
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const headerLines = securityHeaderLines(process.env)
  writeFileSync(join(distDir, '_headers'), ['/*', ...headerLines.map((line) => `  ${line}`), ''].join('\n'), 'utf8')
  const nginxDirectives = headerLines.map((line) => {
    const separator = line.indexOf(':')
    const name = line.slice(0, separator)
    const value = line.slice(separator + 1).trim()
    return `add_header ${name} "${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}" always;`
  })
  writeFileSync(join(distDir, 'security-headers.conf'), `${nginxDirectives.join('\n')}\n`, 'utf8')
}
