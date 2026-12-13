export interface RuntimeConfig {
  oidcIssuer: string
  oidcClientId: string
  jmapUrl: string
  accountApiUrl: string
  accountOrigin: string
  mailDomain: string
  mailHostname: string
}

export const DEFAULT_OIDC_CLIENT_ID = 'sesame-mail'
export const DEFAULT_MAIL_DOMAIN = 'mail.sesame.test'

type BuildEnv = Record<string, string | boolean | undefined>

function setting(env: BuildEnv, name: string, fallback = ''): string {
  const value = env[name]
  const trimmed = typeof value === 'string' ? value.trim() : ''
  return trimmed || fallback
}

export function readRuntimeConfig(env: BuildEnv): RuntimeConfig {
  return {
    oidcIssuer: setting(env, 'VITE_SESAME_OIDC_ISSUER'),
    oidcClientId: setting(env, 'VITE_SESAME_OIDC_CLIENT_ID', DEFAULT_OIDC_CLIENT_ID),
    jmapUrl: setting(env, 'VITE_SESAME_JMAP_URL'),
    accountApiUrl: setting(env, 'VITE_SESAME_ACCOUNT_API_URL'),
    accountOrigin: setting(env, 'VITE_SESAME_ACCOUNT_ORIGIN'),
    mailDomain: setting(env, 'VITE_SESAME_MAIL_DOMAIN', DEFAULT_MAIL_DOMAIN),
    mailHostname: setting(env, 'VITE_SESAME_MAIL_HOSTNAME').toLowerCase(),
  }
}
