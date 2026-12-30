import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import App from '../src/App.svelte'
import { keepForAfterConfirming, takeAfterConfirming } from '../src/lib/afterConfirming'
import { ACCOUNT_API, ADDRESS, FakeServer, ISSUER, JMAP, endLiveSession, json, startLiveSession } from './support/liveServer'
import { openSettings } from './support/ui'

const left = vi.hoisted(() => [] as string[])

vi.mock('../src/lib/navigate', () => ({ navigateTo: (url: string) => { left.push(url) }, replaceWith: (url: string) => { left.push(url) } }))

const APP_PASSWORDS = `POST ${ACCOUNT_API}/v1/mail/app-passwords`
const refused = () => json({ error: { code: 'confirmation_required', message: "Sign out of Mail and sign in again to confirm it's you." } }, 403)
const made = (_url: URL, _init: RequestInit, body: unknown) => json({ id: 'ap-1', label: (body as { label: string }).label, createdAt: '2026-12-30T10:00:00Z', secret: 'fictional app password' }, 201)

let server: FakeServer

const asked = () => server.count((call) => call.method === 'POST' && call.url.endsWith('/v1/mail/app-passwords'))

async function signedIn(): Promise<void> {
  render(App)
  await waitFor(() => expect(screen.getAllByRole('button', { name: /Account menu/ }).length).toBeGreaterThan(0))
}

async function createPassword(label: string): Promise<void> {
  await openSettings()
  await fireEvent.click(screen.getByRole('button', { name: /Mail apps/ }))
  await fireEvent.input(screen.getByLabelText('App password label'), { target: { value: label } })
  await fireEvent.click(screen.getByRole('button', { name: 'Create password' }))
}

function returnFromAccount(): void {
  cleanup()
  startLiveSession(server)
}

beforeEach(() => {
  window.localStorage.clear()
  window.sessionStorage.clear()
  left.length = 0
  server = new FakeServer()
  startLiveSession(server)
})

afterEach(() => {
  cleanup()
  endLiveSession()
})

describe('confirming before an app password', () => {
  it('goes to the account page, comes back and makes the one that was asked for, once', async () => {
    server.route(APP_PASSWORDS, refused)
    await signedIn()
    await createPassword('Phone')
    await waitFor(() => expect(left).toHaveLength(1))
    const target = new URL(left[0])
    expect(`${target.origin}${target.pathname}`).toBe(`${ISSUER}/oauth/authorize`)
    expect(target.searchParams.get('prompt')).toBe('login')
    expect(screen.queryByRole('alert')).toBeNull()

    server.route(APP_PASSWORDS, made)
    returnFromAccount()
    render(App)
    expect(await screen.findByText('fictional app password')).toBeTruthy()
    expect(screen.getByText('Password for Phone')).toBeTruthy()
    expect(asked()).toBe(2)

    returnFromAccount()
    await signedIn()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(asked()).toBe(2)
    expect(screen.queryByText('fictional app password')).toBeNull()
  })

  it('does not go round in circles when the server asks again', async () => {
    server.route(APP_PASSWORDS, refused)
    keepForAfterConfirming({ account: ADDRESS, next: 'app-password', label: 'Phone' })
    render(App)
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('sign in again'))
    expect(left).toEqual([])
    expect((screen.getByLabelText('App password label') as HTMLInputElement).value).toBe('Phone')
  })

  it('makes nothing when another person signed in', async () => {
    server.route(APP_PASSWORDS, made)
    keepForAfterConfirming({ account: 'noor@mail.example.test', next: 'app-password', label: 'Phone' })
    render(App)
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('another account'))
    expect(asked()).toBe(0)
  })

  it('makes nothing when the person came back without confirming', async () => {
    server.route(APP_PASSWORDS, made)
    keepForAfterConfirming({ account: ADDRESS, next: 'app-password', label: 'Phone' })
    window.history.replaceState({}, '', '/')
    render(App)
    await waitFor(() => expect(left).toHaveLength(1))
    expect(new URL(left[0]).searchParams.get('prompt')).toBeNull()
    returnFromAccount()
    await signedIn()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(asked()).toBe(0)
  })

  it('makes nothing at the next sign-in when the person signed out instead of confirming', async () => {
    server.route(APP_PASSWORDS, refused)
    await signedIn()
    await createPassword('Phone')
    await waitFor(() => expect(left).toHaveLength(1))
    await fireEvent.click(screen.getAllByRole('button', { name: /Account menu/ })[0])
    await fireEvent.click(screen.getByRole('menuitem', { name: 'Sign out' }))
    await fireEvent.click((await screen.findAllByRole('button', { name: /Sign in/ }))[0])
    await waitFor(() => expect(left.at(-1)).toContain('/oauth/authorize'))
    server.route(APP_PASSWORDS, made)
    returnFromAccount()
    await signedIn()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(asked()).toBe(1)
  })

  it('stays in Mail while an open draft cannot be saved, and leaves once it is', async () => {
    server.route(APP_PASSWORDS, refused)
    await signedIn()
    await createPassword('Phone')
    await waitFor(() => expect(left).toHaveLength(1))
    left.length = 0
    const saves: unknown[] = []
    let failing = true
    server.route(`POST ${JMAP}/jmap/api`, (_url, _init, body) => {
      const isSave = (body as { methodCalls: [string, { create?: unknown }][] }).methodCalls.some(([name, args]) => name === 'Email/set' && args.create)
      if (isSave && failing) return json({}, 503)
      if (isSave) saves.push(body)
      return server.handleJmap(body)
    })
    await fireEvent.click(screen.getAllByRole('button', { name: 'Compose' })[0])
    await fireEvent.input(screen.getByLabelText('Subject'), { target: { value: 'Dinner on Friday' } })
    await fireEvent.click(screen.getByRole('button', { name: 'Create password' }))
    await waitFor(() => expect(screen.getAllByRole('alert').some((alert) => alert.textContent?.includes("draft isn't saved"))).toBe(true))
    expect(left).toEqual([])
    expect((screen.getByLabelText('Subject') as HTMLInputElement).value).toBe('Dinner on Friday')

    failing = false
    await fireEvent.click(screen.getByRole('button', { name: 'Create password' }))
    await waitFor(() => expect(left).toHaveLength(1))
    expect(JSON.stringify(saves)).toContain('Dinner on Friday')
  })

  it('makes one straight away on a server that does not ask', async () => {
    server.route(APP_PASSWORDS, made)
    await signedIn()
    await createPassword('Phone')
    expect(await screen.findByText('fictional app password')).toBeTruthy()
    expect(left).toEqual([])
  })

  it('says so when the account page cannot be opened', async () => {
    server.route(APP_PASSWORDS, refused)
    await signedIn()
    vi.spyOn(crypto.subtle, 'digest').mockRejectedValueOnce(new Error('unavailable'))
    await createPassword('Phone')
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain("didn't open"))
    expect(takeAfterConfirming()).toBeNull()
    vi.restoreAllMocks()
  })
})

describe('what Mail keeps while the person confirms', () => {
  it.each([
    '{"account":"","next":"encryption"}',
    '{"account":"mira@mail.example.test","next":"mail"}',
    '{"account":"mira@mail.example.test","next":"delete"}',
    '{"account":"mira@mail.example.test","next":"app-password"}',
    '{"account":"mira@mail.example.test","next":"app-password","label":""}',
    'null',
    'broken',
  ])('ignores %s', (kept) => {
    window.sessionStorage.setItem('sesame-mail.after-confirming', kept)
    expect(takeAfterConfirming()).toBeNull()
  })
})
