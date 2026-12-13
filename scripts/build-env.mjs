export const requiredBuildSettings = [
  'VITE_SESAME_OIDC_ISSUER',
  'VITE_SESAME_JMAP_URL',
  'VITE_SESAME_ACCOUNT_API_URL',
  'VITE_SESAME_ACCOUNT_ORIGIN',
  'VITE_SESAME_MAIL_DOMAIN',
  'VITE_SESAME_MAIL_HOSTNAME',
]

const urlSettings = new Set([
  'VITE_SESAME_OIDC_ISSUER',
  'VITE_SESAME_JMAP_URL',
  'VITE_SESAME_ACCOUNT_API_URL',
  'VITE_SESAME_ACCOUNT_ORIGIN',
  'VITE_SESAME_IMAGE_PROXY_ORIGIN',
])

const loopbackHosts = new Set(['localhost', '127.0.0.1', '[::1]'])
const domainPattern = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/

function urlProblem(name, raw) {
  let parsed
  try {
    parsed = new URL(raw)
  } catch {
    return `${name} is not a URL`
  }
  if (parsed.username || parsed.password) return `${name} must not hold credentials`
  if (parsed.search || parsed.hash) return `${name} must not hold a query or fragment`
  if (parsed.protocol === 'https:') return null
  if (parsed.protocol === 'http:' && loopbackHosts.has(parsed.hostname)) return null
  return `${name} must use HTTPS, or HTTP on a loopback host`
}

export function buildSettingProblems(env) {
  const problems = []
  for (const name of requiredBuildSettings) {
    if (!(env[name] ?? '').trim()) problems.push(`${name} is not set`)
  }
  for (const name of urlSettings) {
    const value = (env[name] ?? '').trim()
    if (!value) continue
    const problem = urlProblem(name, value)
    if (problem) problems.push(problem)
  }
  const domain = (env.VITE_SESAME_MAIL_DOMAIN ?? '').trim()
  if (domain && !domainPattern.test(domain)) problems.push('VITE_SESAME_MAIL_DOMAIN is not a lowercase domain name')
  const hostname = (env.VITE_SESAME_MAIL_HOSTNAME ?? '').trim()
  if (hostname && !domainPattern.test(hostname)) problems.push('VITE_SESAME_MAIL_HOSTNAME is not a lowercase host name')
  const clientId = (env.VITE_SESAME_OIDC_CLIENT_ID ?? '').trim()
  if (clientId && !/^[a-z0-9_-]{2,64}$/.test(clientId)) problems.push('VITE_SESAME_OIDC_CLIENT_ID is not a valid client id')
  return problems
}

export function demoBuildProblems(env) {
  return Object.keys(env)
    .filter((name) => name.startsWith('VITE_SESAME_') && (env[name] ?? '').trim())
    .map((name) => `${name} is set, so this is not a demo build`)
}

export function sesameBuildSettings() {
  return {
    name: 'sesame-build-settings',
    apply: 'build',
    configResolved(config) {
      const env = { ...config.env, ...process.env }
      const problems = config.mode === 'demo' ? demoBuildProblems(env) : buildSettingProblems(env)
      if (problems.length === 0) return
      const help = config.mode === 'demo'
        ? 'A demo build ships fake mail and must not carry live settings.'
        : 'A production build needs every live setting. Use `npm run build:demo` for the demo with fake mail.'
      throw new Error(`Sesame Mail build stopped.\n- ${problems.join('\n- ')}\n${help}`)
    },
  }
}
