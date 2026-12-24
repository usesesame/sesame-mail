import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import App from '../src/App.svelte'
import { ACCOUNT_API, FakeServer, ISSUER, JMAP, endLiveSession, json, startLiveSession } from './support/liveServer'

const went = vi.hoisted(() => ({ to: [] as string[], replaced: [] as string[] }))

vi.mock('../src/lib/navigate', () => ({
  navigateTo: (url: string) => { went.to.push(url) },
  replaceWith: (url: string) => { went.replaced.push(url) },
}))

let server: FakeServer

beforeEach(() => {
  window.localStorage.clear()
  went.to = []
  went.replaced = []
  server = new FakeServer()
  startLiveSession(server)
})

afterEach(() => {
  cleanup()
  endLiveSession()
})

const settle = () => new Promise((resolve) => setTimeout(resolve, 20))

function openPlainly(): void {
  window.history.replaceState({}, '', '/')
}

async function signedIn(): Promise<void> {
  render(App)
  await waitFor(() => expect(screen.getAllByRole('button', { name: /Account menu/ }).length).toBeGreaterThan(0))
}

describe('opening Mail', () => {
  it('goes to the account by itself, without leaving an extra page behind', async () => {
    openPlainly()
    render(App)
    expect(screen.getByRole('status').textContent).toBe('Opening your mail...')
    expect(screen.queryByRole('button')).toBeNull()
    await waitFor(() => expect(went.replaced).toHaveLength(1))
    const target = new URL(went.replaced[0])
    expect(target.origin + target.pathname).toBe(`${ISSUER}/oauth/authorize`)
    expect(target.searchParams.get('scope')).toContain('offline_access')
    expect(target.searchParams.get('code_challenge_method')).toBe('S256')
    expect(went.to).toEqual([])
  })

  it('stays put with a way to try again when the account cannot be reached', async () => {
    openPlainly()
    server.route(`GET ${ISSUER}/.well-known/openid-configuration`, () => json({}, 503))
    render(App)
    expect(await screen.findByRole('alert')).toBeTruthy()
    server.overrides.clear()
    await fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(went.to).toHaveLength(1))
    expect(went.replaced).toEqual([])
  })

  it.each([
    ['a refused sign-in', '/callback?error=access_denied'],
    ['an answer to a sign-in this tab did not start', '/callback?code=fictional&state=someone-elses'],
  ])('does not loop after %s', async (_name, path) => {
    window.history.replaceState({}, '', path)
    render(App)
    expect(await screen.findByRole('alert')).toBeTruthy()
    await settle()
    expect(went.replaced).toEqual([])
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy()
  })

  it('stays signed out in this tab until the person signs in again', async () => {
    await signedIn()
    await fireEvent.click(screen.getAllByRole('button', { name: /Account menu/ })[0])
    await fireEvent.click(screen.getByRole('menuitem', { name: 'Sign out' }))
    expect(await screen.findByText("You're signed out.")).toBeTruthy()
    await waitFor(() => expect(went.to.some((url) => url.includes('/oauth/end_session'))).toBe(true))
    cleanup()
    openPlainly()
    render(App)
    expect(screen.getByText("You're signed out.")).toBeTruthy()
    await settle()
    expect(went.replaced).toEqual([])
    went.to = []
    await fireEvent.click(screen.getByRole('button', { name: 'Sign in' }))
    await waitFor(() => expect(went.to).toHaveLength(1))
    cleanup()
    openPlainly()
    render(App)
    await waitFor(() => expect(went.replaced).toHaveLength(1))
  })

  it('renews access in place when it runs out while Mail is open', async () => {
    let current = 'access-1'
    const forms: string[] = []
    server.route(`POST ${ISSUER}/oauth/token`, (_url, _init, body) => {
      forms.push(new URLSearchParams(String(body)).get('grant_type') ?? '')
      current = `access-${forms.length}`
      return json({ access_token: current, token_type: 'Bearer', expires_in: 900, id_token: 'fictional.id.token', refresh_token: `refresh-${forms.length}` })
    })
    const guarded = server.fetch
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = String(input)
      const sent = (init.headers as Record<string, string> | undefined)?.Authorization
      if ((url.startsWith(JMAP) || url.startsWith(ACCOUNT_API)) && sent !== `Bearer ${current}`) return json({}, 401)
      return guarded(input, init)
    })
    await signedIn()
    current = 'expired-early'
    await fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    await waitFor(() => expect(forms).toEqual(['authorization_code', 'refresh_token']))
    await settle()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Sign in' })).toBeNull()
  })

  it('stops opening when another tab signs out first', async () => {
    let release!: () => void
    const held = new Promise<void>((resolve) => { release = resolve })
    let asked = false
    server.route(`GET ${ACCOUNT_API}/v1/mail/app-passwords`, async () => {
      asked = true
      await held
      return json({ appPasswords: [] })
    })
    const other = new BroadcastChannel('sesame-mail')
    try {
      render(App)
      await waitFor(() => expect(asked).toBe(true))
      other.postMessage('signed-out')
      expect(await screen.findByText("You're signed out.")).toBeTruthy()
      release()
      await settle()
      expect(screen.getByText("You're signed out.")).toBeTruthy()
      expect(screen.queryAllByRole('button', { name: /Account menu/ })).toEqual([])
    } finally {
      other.close()
    }
  })

  it('asks for no mail when another tab signs out before the code is traded', async () => {
    let release!: () => void
    const held = new Promise<void>((resolve) => { release = resolve })
    let trading = false
    server.route(`POST ${ISSUER}/oauth/token`, async () => {
      trading = true
      await held
      return json({ access_token: 'late-access', token_type: 'Bearer', expires_in: 900, id_token: 'fictional.id.token' })
    })
    const other = new BroadcastChannel('sesame-mail')
    try {
      render(App)
      await waitFor(() => expect(trading).toBe(true))
      other.postMessage('signed-out')
      expect(await screen.findByText("You're signed out.")).toBeTruthy()
      release()
      await settle()
      expect(server.calls.filter(({ url }) => url.startsWith(JMAP) || url.startsWith(`${ACCOUNT_API}/v1/mail`))).toEqual([])
    } finally {
      other.close()
    }
  })

  it('uses no access that arrives after sign-out', async () => {
    let release!: () => void
    const held = new Promise<void>((resolve) => { release = resolve })
    let renewing = false
    server.route(`POST ${ISSUER}/oauth/token`, async (_url, _init, body) => {
      const renewal = new URLSearchParams(String(body)).get('grant_type') === 'refresh_token'
      if (renewal) {
        renewing = true
        await held
      }
      return json({ access_token: renewal ? 'late-access' : 'first-access', token_type: 'Bearer', expires_in: 900, id_token: 'fictional.id.token', refresh_token: 'refresh-next' })
    })
    const used: string[] = []
    let expired = false
    const guarded = server.fetch
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const sent = (init.headers as Record<string, string> | undefined)?.Authorization
      if (sent) used.push(sent)
      if (expired && sent === 'Bearer first-access') return json({}, 401)
      return guarded(input, init)
    })
    await signedIn()
    expired = true
    await fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    await waitFor(() => expect(renewing).toBe(true))
    await fireEvent.click(screen.getAllByRole('button', { name: /Account menu/ })[0])
    await fireEvent.click(screen.getByRole('menuitem', { name: 'Sign out' }))
    release()
    await settle()
    expect(used).toContain('Bearer first-access')
    expect(used).not.toContain('Bearer late-access')
  })
})
