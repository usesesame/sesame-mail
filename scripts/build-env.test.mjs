import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { buildSettingProblems, demoBuildProblems, requiredBuildSettings } from './build-env.mjs'

const root = dirname(dirname(fileURLToPath(import.meta.url)))

const complete = {
  VITE_SESAME_OIDC_ISSUER: 'https://api.example.invalid',
  VITE_SESAME_JMAP_URL: 'https://jmap.example.invalid',
  VITE_SESAME_ACCOUNT_API_URL: 'https://api.example.invalid',
  VITE_SESAME_ACCOUNT_ORIGIN: 'https://account.example.invalid',
  VITE_SESAME_MAIL_DOMAIN: 'mail.example.invalid',
  VITE_SESAME_MAIL_HOSTNAME: 'mx.example.invalid',
}

function cleanEnvironment(extra) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('VITE_')))
  return { ...env, ...extra }
}

function viteBuild(mode, extra) {
  const outDir = mkdtempSync(join(tmpdir(), 'sesame-mail-build-'))
  try {
    const args = ['node_modules/vite/bin/vite.js', 'build', '--config', 'vite.config.ts', '--outDir', outDir, '--logLevel', 'error']
    if (mode) args.push('--mode', mode)
    const result = spawnSync(process.execPath, args, { cwd: root, env: cleanEnvironment(extra), encoding: 'utf8' })
    return { status: result.status, output: `${result.stdout}${result.stderr}`, built: existsSync(join(outDir, 'index.html')) }
  } finally {
    rmSync(outDir, { recursive: true, force: true })
  }
}

test('a complete set of live settings passes', () => {
  assert.deepEqual(buildSettingProblems(complete), [])
  assert.deepEqual(buildSettingProblems({ ...complete, VITE_SESAME_OIDC_ISSUER: 'http://localhost:8787', VITE_SESAME_JMAP_URL: 'http://127.0.0.1:8480' }), [])
})

test('every missing or empty live setting is named', () => {
  assert.deepEqual(buildSettingProblems({}), requiredBuildSettings.map((name) => `${name} is not set`))
  for (const name of requiredBuildSettings) {
    assert.deepEqual(buildSettingProblems({ ...complete, [name]: '  ' }), [`${name} is not set`])
  }
})

test('plain HTTP away from loopback, credentials, queries and non-URLs are refused', () => {
  assert.match(buildSettingProblems({ ...complete, VITE_SESAME_JMAP_URL: 'http://jmap.example.invalid' }).join(), /VITE_SESAME_JMAP_URL must use HTTPS/)
  assert.match(buildSettingProblems({ ...complete, VITE_SESAME_OIDC_ISSUER: 'not a url' }).join(), /VITE_SESAME_OIDC_ISSUER is not a URL/)
  assert.match(buildSettingProblems({ ...complete, VITE_SESAME_ACCOUNT_API_URL: 'https://user:pass@api.example.invalid' }).join(), /must not hold credentials/)
  assert.match(buildSettingProblems({ ...complete, VITE_SESAME_ACCOUNT_ORIGIN: 'https://account.example.invalid/?next=1' }).join(), /must not hold a query/)
  assert.match(buildSettingProblems({ ...complete, VITE_SESAME_IMAGE_PROXY_ORIGIN: 'ftp://proxy.example.invalid' }).join(), /VITE_SESAME_IMAGE_PROXY_ORIGIN must use HTTPS/)
  assert.match(buildSettingProblems({ ...complete, VITE_SESAME_MAIL_DOMAIN: 'Mail Example' }).join(), /not a lowercase domain/)
  assert.match(buildSettingProblems({ ...complete, VITE_SESAME_MAIL_HOSTNAME: 'mx host' }).join(), /VITE_SESAME_MAIL_HOSTNAME is not a lowercase host name/)
  assert.deepEqual(buildSettingProblems({ ...complete, VITE_SESAME_MAIL_HOSTNAME: 'mx.example.invalid' }), [])
  assert.deepEqual(buildSettingProblems({ ...complete, VITE_SESAME_MAIL_HOSTNAME: '' }), ['VITE_SESAME_MAIL_HOSTNAME is not set'])
  assert.match(buildSettingProblems({ ...complete, VITE_SESAME_OIDC_CLIENT_ID: 'Sesame Mail' }).join(), /not a valid client id/)
})

test('a demo build refuses live settings so it cannot be mistaken for production', () => {
  assert.deepEqual(demoBuildProblems({}), [])
  assert.deepEqual(demoBuildProblems({ VITE_SESAME_JMAP_URL: 'https://jmap.example.invalid' }), ['VITE_SESAME_JMAP_URL is set, so this is not a demo build'])
})

test('vite build with no live settings stops and writes nothing', () => {
  const result = viteBuild('', {})
  assert.notEqual(result.status, 0)
  assert.equal(result.built, false)
  assert.match(result.output, /VITE_SESAME_OIDC_ISSUER is not set/)
})

test('vite build with some live settings missing stops', () => {
  const result = viteBuild('', { VITE_SESAME_OIDC_ISSUER: complete.VITE_SESAME_OIDC_ISSUER })
  assert.notEqual(result.status, 0)
  assert.equal(result.built, false)
  assert.match(result.output, /VITE_SESAME_JMAP_URL is not set/)
})

test('vite build with every live setting and the demo build both succeed', () => {
  assert.equal(viteBuild('', complete).built, true)
  assert.equal(viteBuild('demo', {}).built, true)
})

test('the image policy allows https images while connections stay on Sesame servers', async () => {
  const { securityHeaderLines } = await import('./build-security-headers.mjs')
  const policy = securityHeaderLines({ VITE_SESAME_JMAP_URL: 'https://engine.example.invalid', VITE_SESAME_ACCOUNT_API_URL: 'https://api.example.invalid' })[0]
  assert.ok(policy.includes("; script-src 'self' 'wasm-unsafe-eval'; "))
  assert.ok(!policy.includes("'unsafe-eval'"))
  assert.match(policy, /img-src 'self' https: blob:;/)
  assert.match(policy, /connect-src 'self' https:\/\/engine\.example\.invalid https:\/\/api\.example\.invalid;/)
  assert.doesNotMatch(policy, /img-src[^;]*(?:data:|http:|\*)/)
  assert.doesNotMatch(policy, /connect-src[^;]*https:(?!\/\/)/)
})
