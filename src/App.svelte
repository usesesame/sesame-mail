<script lang="ts">
  import type * as OpenPGP from 'openpgp'
  import { onMount } from 'svelte'
  import ComposeModal from './lib/components/ComposeModal.svelte'
  import SanitizedNodes from './lib/components/SanitizedNodes.svelte'
  import SesameMailMark from './lib/components/SesameMailMark.svelte'
  import { MailAccountApi } from './lib/accountApi'
  import {
    DEMO_ACCOUNT_ADDRESS,
    createDemoAliases,
    createDemoAppPasswords,
    createDemoDomains,
    createDemoMessages,
  } from './lib/demoData'
  import { exportMessageToEml, exportMessagesToMbox, safeExportFilename } from './lib/export'
  import { JmapClient } from './lib/jmap'
  import {
    buildAuthorizationRequest,
    completeAuthorizationCallback,
    discoverOidcEndpoints,
    type OidcConfig,
    type OidcSession,
  } from './lib/oidc'
  import { parseMessageLocally } from './lib/parser'
  import {
    decryptArmoredMessage,
    formatFingerprint,
    generateLocalKeyPair,
    unlockPrivateKey,
  } from './lib/pgp'
  import { sanitizeEmailHtml } from './lib/sanitize'
  import { LocalSearchIndex } from './lib/search'
  import type {
    MailAlias,
    MailAppPassword,
    MailCustomDomain,
    MailMessage,
    MailboxRole,
  } from './lib/types'

  type NavView = MailboxRole | 'aliases' | 'domains' | 'security'

  interface RuntimeConfig {
    oidcIssuer: string
    oidcClientId: string
    jmapUrl: string
    accountApiUrl: string
  }

  function readRuntimeConfig(): RuntimeConfig {
    return {
      oidcIssuer: (import.meta.env.VITE_SESAME_OIDC_ISSUER ?? '').trim(),
      oidcClientId: (import.meta.env.VITE_SESAME_OIDC_CLIENT_ID ?? 'sesame-mail').trim(),
      jmapUrl: (import.meta.env.VITE_SESAME_JMAP_URL ?? '').trim(),
      accountApiUrl: (import.meta.env.VITE_SESAME_ACCOUNT_API_URL ?? '').trim(),
    }
  }

  function randomHex(byteCount: number): string {
    const bytes = new Uint8Array(byteCount)
    crypto.getRandomValues(bytes)
    return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
  }

  const runtime = readRuntimeConfig()
  const hasAnyLiveEnv = Boolean(runtime.oidcIssuer || runtime.jmapUrl || runtime.accountApiUrl)
  const isLiveConfigured = Boolean(runtime.oidcIssuer && runtime.jmapUrl && runtime.accountApiUrl)
  const isPartialConfig = hasAnyLiveEnv && !isLiveConfigured
  const isDemoMode = !hasAnyLiveEnv

  let session = $state<OidcSession | null>(null)
  let accountAddress = $state(isDemoMode ? DEMO_ACCOUNT_ADDRESS : '')
  let mailboxIds = $state<Record<MailboxRole, string>>({
    inbox: '',
    sent: '',
    drafts: '',
    archive: '',
    trash: '',
  })
  let authBusy = $state(false)
  let authError = $state('')

  let activeView = $state<NavView>('inbox')
  let theme = $state<'light' | 'dark'>('dark')
  let messages = $state<MailMessage[]>(isDemoMode ? createDemoMessages() : [])
  let aliases = $state<MailAlias[]>(isDemoMode ? createDemoAliases() : [])
  let domains = $state<MailCustomDomain[]>(isDemoMode ? createDemoDomains() : [])
  let appPasswords = $state<MailAppPassword[]>(isDemoMode ? createDemoAppPasswords() : [])
  let selectedId = $state<string>(isDemoMode ? 'msg-shipment-1' : '')
  let searchQuery = $state('')
  let showSecurityDetail = $state(false)
  let showImagesForId = $state<string | null>(null)
  let composeOpen = $state(false)
  let composeReplyTo = $state('')
  let composeSubject = $state('')
  let newAliasLocalPart = $state('')
  let newAliasNote = $state('')
  let newDomainName = $state('')
  let newPasswordLabel = $state('')
  let keyPassphrase = $state('')
  let privateKeyInput = $state('')
  let unlockPassphrase = $state('')
  let unlockedPrivateKey = $state<OpenPGP.PrivateKey | null>(null)
  let keyFingerprint = $state(
    isDemoMode ? '9D4A 2B11 C80E 7742 5F10 A2C9 6E33 1B88 4F8A 91C2' : '',
  )
  let keyPublished = $state(false)
  let statusNotice = $state('')
  let searchInputEl = $state<HTMLInputElement | null>(null)

  let jmapClient: JmapClient | null = null
  let accountApi: MailAccountApi | null = null

  const searchIndex = new LocalSearchIndex()

  $effect(() => {
    document.documentElement.setAttribute('data-theme', theme)
  })

  const filteredMessages = $derived.by(() => {
    const role = isMailView(activeView) ? activeView : 'inbox'
    searchIndex.indexAll(messages)
    const matchIds = searchIndex.search(searchQuery)
    return messages.filter((m) => {
      if (m.mailbox !== role) return false
      if (matchIds && !matchIds.has(m.id)) return false
      return true
    })
  })

  const selectedMessage = $derived.by(() => {
    return (
      filteredMessages.find((m) => m.id === selectedId) ??
      filteredMessages[0] ??
      null
    )
  })

  const unreadInboxCount = $derived(
    messages.filter((m) => m.mailbox === 'inbox' && m.unread).length,
  )

  const sanitizedBody = $derived.by(() => {
    if (!selectedMessage?.htmlBody || selectedMessage.pgpArmor) return null
    return sanitizeEmailHtml(selectedMessage.htmlBody)
  })

  const localParsed = $derived.by(() => {
    if (!selectedMessage || !selectedMessage.security.decrypted) return null
    return parseMessageLocally(
      selectedMessage.from.name,
      selectedMessage.subject,
      selectedMessage.textBody,
    )
  })

  const selectedAlias = $derived.by(() => {
    if (!selectedMessage?.deliveredToAliasId) return null
    return aliases.find((a) => a.id === selectedMessage.deliveredToAliasId) ?? null
  })

  const fromOptions = $derived([
    ...(accountAddress ? [accountAddress] : []),
    ...aliases.filter((a) => a.active).map((a) => a.address),
  ])

  function isMailView(view: NavView): view is MailboxRole {
    return (
      view === 'inbox' ||
      view === 'sent' ||
      view === 'drafts' ||
      view === 'archive' ||
      view === 'trash'
    )
  }

  function viewTitle(view: NavView): string {
    const titles: Record<NavView, string> = {
      inbox: 'Inbox',
      sent: 'Sent',
      drafts: 'Drafts',
      archive: 'Archive',
      trash: 'Trash',
      aliases: 'Aliases',
      domains: 'Domains',
      security: 'Security',
    }
    return titles[view]
  }

  function formatTime(iso: string): string {
    const parsed = new Date(iso)
    if (Number.isNaN(parsed.getTime())) return iso
    return parsed.toISOString().slice(11, 16)
  }

  function initials(name: string): string {
    const words = name.trim().split(/\s+/).filter(Boolean)
    if (words.length >= 2) return `${words[0][0]}${words[1][0]}`.toUpperCase()
    return (words[0]?.slice(0, 2) || 'SM').toUpperCase()
  }

  function oidcConfig(): OidcConfig {
    return {
      issuer: runtime.oidcIssuer,
      clientId: runtime.oidcClientId,
      redirectUri: `${window.location.origin}/callback`,
      scope: 'openid profile email',
    }
  }

  async function startLiveSignIn(): Promise<void> {
    if (!isLiveConfigured) return
    authBusy = true
    authError = ''
    try {
      const cfg = oidcConfig()
      const endpoints = await discoverOidcEndpoints(cfg.issuer)
      const req = await buildAuthorizationRequest(cfg, window.sessionStorage, endpoints)
      window.location.assign(req.url)
    } catch (err) {
      authError = err instanceof Error ? err.message : 'Unable to start sign-in.'
      authBusy = false
    }
  }

  async function hydrateLiveWorkspace(activeSession: OidcSession): Promise<void> {
    jmapClient = new JmapClient(runtime.jmapUrl, activeSession.accessToken)
    accountApi = new MailAccountApi(runtime.accountApiUrl, activeSession.accessToken)
    const [profile, mailData, pwList] = await Promise.all([
      accountApi.getMailbox(),
      jmapClient.fetchMessages(),
      accountApi.listAppPasswords(),
    ])
    accountAddress = profile.mailbox.primaryAddress
    aliases = profile.aliases
    domains = profile.domains
    appPasswords = pwList.passwords
    mailboxIds = mailData.mailboxIds
    messages = mailData.messages
    selectedId = mailData.messages[0]?.id ?? ''
  }

  function selectMessage(msg: MailMessage): void {
    selectedId = msg.id
    showSecurityDetail = false
    if (msg.unread) {
      messages = messages.map((item) =>
        item.id === msg.id ? { ...item, unread: false } : item,
      )
    }
  }

  async function moveSelected(target: MailboxRole): Promise<void> {
    if (!selectedMessage) return
    const targetId = selectedMessage.id
    if (jmapClient) {
      if (!mailboxIds[target]) {
        statusNotice = 'Destination mailbox is unavailable.'
        return
      }
      try {
        await jmapClient.moveToMailbox(targetId, mailboxIds[target])
      } catch (err) {
        statusNotice = err instanceof Error ? err.message : 'Unable to move message.'
        return
      }
    }
    messages = messages.map((item) =>
      item.id === targetId ? { ...item, mailbox: target } : item,
    )
    statusNotice = target === 'archive' ? 'Message archived.' : 'Moved to trash.'
  }

  async function toggleAlias(aliasId: string): Promise<void> {
    const existing = aliases.find((a) => a.id === aliasId)
    if (!existing) return
    if (accountApi) {
      if (!existing.active) {
        statusNotice = 'Disabled aliases cannot be re-enabled.'
        return
      }
      try {
        await accountApi.disableAlias(aliasId)
      } catch (err) {
        statusNotice = err instanceof Error ? err.message : 'Unable to disable alias.'
        return
      }
    }
    aliases = aliases.map((item) =>
      item.id === aliasId ? { ...item, active: !item.active } : item,
    )
  }

  async function handleCreateAlias(event: SubmitEvent): Promise<void> {
    event.preventDefault()
    const clean = newAliasLocalPart.trim().toLowerCase().replace(/[^a-z0-9._-]/g, '')
    if (!clean) return
    if (accountApi) {
      try {
        const created = await accountApi.createAlias(clean)
        aliases = [created, ...aliases]
        newAliasLocalPart = ''
        newAliasNote = ''
        statusNotice = `Created ${created.address}.`
      } catch (err) {
        statusNotice = err instanceof Error ? err.message : 'Unable to create alias.'
      }
      return
    }
    const suffix = randomHex(2)
    const created: MailAlias = {
      id: `alias-${randomHex(6)}`,
      address: `${clean}-${suffix}@mail.example.test`,
      note: newAliasNote.trim() || 'Preview alias',
      active: true,
      createdAt: new Date().toISOString(),
    }
    aliases = [created, ...aliases]
    newAliasLocalPart = ''
    newAliasNote = ''
    statusNotice = `Created preview alias ${created.address}.`
  }

  async function handleAddDomain(event: SubmitEvent): Promise<void> {
    event.preventDefault()
    const clean = newDomainName.trim().toLowerCase()
    if (!clean || !clean.includes('.')) return
    if (accountApi) {
      try {
        const created = await accountApi.claimDomain(clean)
        domains = [created, ...domains]
        newDomainName = ''
        statusNotice = `Added TXT record challenge for ${clean}.`
      } catch (err) {
        statusNotice = err instanceof Error ? err.message : 'Unable to claim domain.'
      }
      return
    }
    const created: MailCustomDomain = {
      id: `dom-${randomHex(6)}`,
      domain: clean,
      status: 'pending_dns',
      verificationToken: `sesame-verify=preview-${randomHex(8)}`,
    }
    domains = [created, ...domains]
    newDomainName = ''
    statusNotice = `Added preview TXT record for ${clean}.`
  }

  async function handleCreateAppPassword(event: SubmitEvent): Promise<void> {
    event.preventDefault()
    const label = newPasswordLabel.trim()
    if (!label) return
    if (accountApi) {
      try {
        const created = await accountApi.createAppPassword(label)
        appPasswords = [created.password, ...appPasswords]
        newPasswordLabel = ''
        statusNotice = `Created app password for ${label}.`
      } catch (err) {
        statusNotice = err instanceof Error ? err.message : 'Unable to create app password.'
      }
      return
    }
    const created: MailAppPassword = {
      id: `pw-${randomHex(6)}`,
      label,
      createdAt: new Date().toISOString(),
    }
    appPasswords = [created, ...appPasswords]
    newPasswordLabel = ''
    statusNotice = `Created preview app password for ${label}.`
  }

  async function revokeAppPassword(id: string): Promise<void> {
    if (accountApi) {
      try {
        await accountApi.revokeAppPassword(id)
      } catch (err) {
        statusNotice = err instanceof Error ? err.message : 'Unable to revoke app password.'
        return
      }
    }
    appPasswords = appPasswords.filter((p) => p.id !== id)
    statusNotice = 'App password revoked.'
  }

  function downloadFile(content: string, filename: string, mimeType: string): void {
    const blob = new Blob([content], { type: mimeType })
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = filename
    link.click()
    window.setTimeout(() => URL.revokeObjectURL(url), 1000)
  }

  async function handleGenerateKey(event: SubmitEvent): Promise<void> {
    event.preventDefault()
    try {
      const targetEmail = accountAddress || DEMO_ACCOUNT_ADDRESS
      const pair = await generateLocalKeyPair('Sesame Mail', targetEmail, keyPassphrase)
      unlockedPrivateKey = await unlockPrivateKey(pair.privateKeyArmored, keyPassphrase)
      downloadFile(pair.privateKeyArmored, 'sesame-mail-private-key.asc', 'application/pgp-keys')
      keyFingerprint = formatFingerprint(pair.fingerprint)
      keyPublished = false
      keyPassphrase = ''
      if (accountApi) {
        await accountApi.registerPublicKey(pair.publicKeyArmored)
        keyPublished = true
        statusNotice = 'Keypair generated, private key backup downloaded, and public key published.'
      } else {
        statusNotice = 'Keypair generated and private key backup downloaded locally (preview only).'
      }
    } catch (err) {
      statusNotice = err instanceof Error ? err.message : 'Key generation failed.'
    }
  }

  async function handleUnlockPrivateKey(event: SubmitEvent): Promise<void> {
    event.preventDefault()
    try {
      unlockedPrivateKey = await unlockPrivateKey(privateKeyInput, unlockPassphrase)
      privateKeyInput = ''
      unlockPassphrase = ''
      statusNotice = 'Private key unlocked in memory for this session.'
    } catch (err) {
      statusNotice = err instanceof Error ? err.message : 'Unable to unlock private key.'
    }
  }

  async function decryptSelectedMessage(): Promise<void> {
    if (!selectedMessage?.pgpArmor || !unlockedPrivateKey) {
      statusNotice = 'Unlock your OpenPGP private key in Security first.'
      return
    }
    try {
      const decrypted = await decryptArmoredMessage(selectedMessage.pgpArmor, unlockedPrivateKey)
      const targetId = selectedMessage.id
      messages = messages.map((item) =>
        item.id === targetId
          ? {
              ...item,
              textBody: decrypted.plaintext,
              preview: decrypted.plaintext.slice(0, 120),
              security: {
                encrypted: decrypted.encrypted,
                decrypted: true,
                signed: decrypted.signed,
                verified: decrypted.verified,
                keyFingerprint: decrypted.keyFingerprint,
              },
            }
          : item,
      )
      statusNotice = 'Message decrypted locally.'
    } catch (err) {
      statusNotice = err instanceof Error ? err.message : 'Decryption failed.'
    }
  }

  function exportSelectedEml(): void {
    if (!selectedMessage) return
    downloadFile(
      exportMessageToEml(selectedMessage),
      safeExportFilename(selectedMessage.subject, 'eml'),
      'message/rfc822',
    )
  }

  function exportAllMbox(): void {
    downloadFile(exportMessagesToMbox(messages), 'sesame-mail.mbox', 'application/mbox')
  }

  function openReply(): void {
    if (!selectedMessage) return
    composeReplyTo = selectedMessage.from.email
    composeSubject = selectedMessage.subject.startsWith('Re:')
      ? selectedMessage.subject
      : `Re: ${selectedMessage.subject}`
    composeOpen = true
  }

  function openCompose(): void {
    composeReplyTo = ''
    composeSubject = ''
    composeOpen = true
  }

  async function handleSendDraft(draft: {
    from: string
    to: string
    subject: string
    body: string
  }): Promise<void> {
    if (jmapClient) {
      try {
        await jmapClient.sendMessage({
          from: { name: 'Sesame Mail', email: draft.from },
          to: draft.to,
          subject: draft.subject,
          body: draft.body,
          sentMailboxId: mailboxIds.sent,
        })
      } catch (err) {
        statusNotice = err instanceof Error ? err.message : 'Failed to send message.'
        return
      }
    }
    const sent: MailMessage = {
      id: `msg-${randomHex(6)}`,
      mailbox: 'sent',
      unread: false,
      from: { name: 'Mira', email: draft.from },
      to: [{ name: draft.to, email: draft.to }],
      receivedAt: new Date().toISOString(),
      subject: draft.subject,
      preview: draft.body.slice(0, 100),
      textBody: draft.body,
      security: {
        encrypted: false,
        decrypted: true,
        signed: false,
        verified: false,
      },
    }
    messages = [sent, ...messages]
    composeOpen = false
    statusNotice = jmapClient ? 'Message sent.' : 'Message added to Sent (preview mode).'
  }

  onMount(() => {
    function onKeyDown(event: KeyboardEvent): void {
      if (
        event.key === '/' &&
        document.activeElement?.tagName !== 'INPUT' &&
        document.activeElement?.tagName !== 'TEXTAREA'
      ) {
        event.preventDefault()
        searchInputEl?.focus()
      }
    }
    window.addEventListener('keydown', onKeyDown)

    if (isLiveConfigured && window.location.pathname === '/callback') {
      authBusy = true
      const params = new URLSearchParams(window.location.search)
      window.history.replaceState({}, '', '/')
      const cfg = oidcConfig()
      void discoverOidcEndpoints(cfg.issuer)
        .then((endpoints) => completeAuthorizationCallback(cfg, params, fetch, window.sessionStorage, endpoints))
        .then(async (activeSession) => {
          await hydrateLiveWorkspace(activeSession)
          session = activeSession
        })
        .catch((err: unknown) => {
          jmapClient = null
          accountApi = null
          session = null
          authError = err instanceof Error ? err.message : 'Sign-in failed.'
        })
        .finally(() => {
          authBusy = false
        })
    }

    return () => window.removeEventListener('keydown', onKeyDown)
  })
</script>

{#if isPartialConfig}
  <main class="auth-shell">
    <div class="auth-card">
      <div class="auth-brand">
        <SesameMailMark size={44} />
        <h1>Sesame Mail</h1>
      </div>
      <p class="form-error" role="alert">
        Mail configuration is incomplete. Set OIDC issuer, JMAP URL, and Account API URL together.
      </p>
    </div>
  </main>
{:else if isLiveConfigured && !session}
  <main class="auth-shell">
    <div class="auth-card">
      <div class="auth-brand">
        <SesameMailMark size={44} />
        <h1>Sesame Mail</h1>
      </div>
      <p class="auth-copy">Sign in with your Sesame account to open your mailbox.</p>
      {#if authError}
        <p class="form-error" role="alert">{authError}</p>
      {/if}
      <button
        type="button"
        class="primary-button full-width"
        disabled={authBusy}
        onclick={() => void startLiveSignIn()}
      >
        {authBusy ? 'Signing in...' : 'Sign in with Sesame'}
      </button>
    </div>
  </main>
{:else}
  <div class="app-shell">
    <aside class="sidebar">
      <div class="brand">
        <SesameMailMark size={28} />
        <span class="brand-wordmark">Sesame Mail</span>
      </div>

      <nav aria-label="Mail navigation">
        <div class="nav-group">
          <button
            type="button"
            class="nav-item"
            class:active={activeView === 'inbox'}
            onclick={() => (activeView = 'inbox')}
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <polyline points="22 12 16 12 14 15 10 15 8 12 2 12" />
              <path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z" />
            </svg>
            <span>Inbox</span>
            {#if unreadInboxCount > 0}
              <span class="nav-count">{unreadInboxCount}</span>
            {/if}
          </button>

          <button
            type="button"
            class="nav-item"
            class:active={activeView === 'sent'}
            onclick={() => (activeView = 'sent')}
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <line x1="22" y1="2" x2="11" y2="13" />
              <polygon points="22 2 15 22 11 13 2 9 22 2" />
            </svg>
            <span>Sent</span>
          </button>

          <button
            type="button"
            class="nav-item"
            class:active={activeView === 'drafts'}
            onclick={() => (activeView = 'drafts')}
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M12 20h9" />
              <path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z" />
            </svg>
            <span>Drafts</span>
          </button>

          <button
            type="button"
            class="nav-item"
            class:active={activeView === 'archive'}
            onclick={() => (activeView = 'archive')}
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <rect width="20" height="5" x="2" y="3" rx="1" />
              <path d="M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8" />
              <path d="M10 12h4" />
            </svg>
            <span>Archive</span>
          </button>

          <button
            type="button"
            class="nav-item"
            class:active={activeView === 'trash'}
            onclick={() => (activeView = 'trash')}
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M3 6h18" />
              <path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6" />
              <path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2" />
            </svg>
            <span>Trash</span>
          </button>
        </div>

        <div class="nav-group">
          <p class="nav-label">Addresses</p>
          <button
            type="button"
            class="nav-item"
            class:active={activeView === 'aliases'}
            onclick={() => (activeView = 'aliases')}
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <circle cx="12" cy="12" r="4" />
              <path d="M16 8v5a3 3 0 0 0 6 0v-1a10 10 0 1 0-4 8" />
            </svg>
            <span>Aliases</span>
          </button>

          <button
            type="button"
            class="nav-item"
            class:active={activeView === 'domains'}
            onclick={() => (activeView = 'domains')}
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <circle cx="12" cy="12" r="10" />
              <path d="M2 12h20" />
              <path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z" />
            </svg>
            <span>Domains</span>
          </button>

          <button
            type="button"
            class="nav-item"
            class:active={activeView === 'security'}
            onclick={() => (activeView = 'security')}
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <rect width="18" height="11" x="3" y="11" rx="2" />
              <path d="M7 11V7a5 5 0 0 1 10 0v4" />
            </svg>
            <span>Security</span>
          </button>
        </div>
      </nav>

      <div class="sidebar-footer" title={accountAddress}>
        <span>{accountAddress}</span>
        {#if isDemoMode}
          <span class="preview-note">Preview</span>
        {/if}
      </div>
    </aside>

    <main class="workspace">
      <header class="view-header">
        <h1>{viewTitle(activeView)}</h1>
        <div class="header-actions">
          <div class="theme-toggle" role="group" aria-label="Theme">
            <button type="button" class:active={theme === 'light'} onclick={() => (theme = 'light')}>
              Light
            </button>
            <button type="button" class:active={theme === 'dark'} onclick={() => (theme = 'dark')}>
              Dark
            </button>
          </div>

          <button type="button" class="primary-button" onclick={openCompose}>Compose</button>
        </div>
      </header>

      {#if statusNotice}
        <p class="status-banner" role="status">{statusNotice}</p>
      {/if}

      {#if isMailView(activeView)}
        <section class="mail-layout" aria-label="Messages">
          <div class="list-panel">
            <label class="search-box">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <circle cx="11" cy="11" r="8" />
                <path d="m21 21-4.3-4.3" />
              </svg>
              <input
                bind:this={searchInputEl}
                type="search"
                bind:value={searchQuery}
                placeholder="Search mail"
                aria-label="Search mail"
              />
              <kbd>/</kbd>
            </label>

            <div class="message-list">
              {#each filteredMessages as msg (msg.id)}
                <button
                  type="button"
                  class="message-row"
                  class:selected={selectedMessage?.id === msg.id}
                  onclick={() => selectMessage(msg)}
                >
                  <div class="message-row-top">
                    {#if msg.unread}
                      <span class="unread-dot" aria-label="Unread"></span>
                    {/if}
                    <span class="message-sender">{msg.from.name}</span>
                    <span class="message-time">{formatTime(msg.receivedAt)}</span>
                  </div>
                  <div class="message-subject">{msg.subject}</div>
                  <div class="message-preview">{msg.preview}</div>
                </button>
              {:else}
                <div class="empty-state">
                  <p>No messages in this folder.</p>
                </div>
              {/each}
            </div>
          </div>

          <article class="reading-pane">
            {#if selectedMessage}
              <div class="reading-head">
                <h2>{selectedMessage.subject}</h2>
                <div class="toolbar">
                  <button type="button" class="icon-button" title="Reply" aria-label="Reply" onclick={openReply}>
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                      <polyline points="9 17 4 12 9 7" />
                      <path d="M20 18v-2a4 4 0 0 0-4-4H4" />
                    </svg>
                  </button>
                  <button
                    type="button"
                    class="icon-button"
                    title="Archive"
                    aria-label="Archive"
                    onclick={() => void moveSelected('archive')}
                  >
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                      <rect width="20" height="5" x="2" y="3" rx="1" />
                      <path d="M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8" />
                      <path d="M10 12h4" />
                    </svg>
                  </button>
                  <button
                    type="button"
                    class="icon-button"
                    title="Move to trash"
                    aria-label="Move to trash"
                    onclick={() => void moveSelected('trash')}
                  >
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                      <path d="M3 6h18" />
                      <path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6" />
                      <path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2" />
                    </svg>
                  </button>
                  <button
                    type="button"
                    class="icon-button"
                    title="Export EML"
                    aria-label="Export EML"
                    onclick={exportSelectedEml}
                  >
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                      <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                      <polyline points="7 10 12 15 17 10" />
                      <line x1="12" y1="15" x2="12" y2="3" />
                    </svg>
                  </button>
                </div>
              </div>

              <div class="reading-meta">
                <div class="avatar">{initials(selectedMessage.from.name)}</div>
                <div class="meta-lines">
                  <div class="meta-row">
                    <div class="meta-from">
                      <strong>{selectedMessage.from.name}</strong>
                      <span>{selectedMessage.from.email}</span>
                    </div>
                    <div class="meta-right">
                      {#if selectedMessage.security.encrypted && selectedMessage.security.decrypted}
                        <button
                          type="button"
                          class="lock-button"
                          class:open={showSecurityDetail}
                          aria-label="Encryption details"
                          onclick={() => (showSecurityDetail = !showSecurityDetail)}
                        >
                          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                            <rect width="18" height="11" x="3" y="11" rx="2" />
                            <path d="M7 11V7a5 5 0 0 1 10 0v4" />
                          </svg>
                        </button>
                      {/if}
                      <span>{formatTime(selectedMessage.receivedAt)}</span>
                    </div>
                  </div>

                  <div class="meta-row">
                    <div class="meta-to">
                      <span>To</span>
                      <code>{selectedMessage.to.map((r) => r.email).join(', ')}</code>
                    </div>
                    {#if selectedAlias}
                      <button
                        type="button"
                        class="inline-action"
                        onclick={() => void toggleAlias(selectedAlias.id)}
                      >
                        {selectedAlias.active ? 'Pause' : 'Resume'}
                      </button>
                    {/if}
                  </div>
                </div>
              </div>

              {#if showSecurityDetail && selectedMessage.security.encrypted && selectedMessage.security.decrypted}
                <div class="inset-panel security-detail">
                  <span>
                    {selectedMessage.security.verified ? 'Encrypted and signed' : 'Encrypted message'}
                  </span>
                  {#if selectedMessage.security.keyFingerprint}
                    <code>{selectedMessage.security.keyFingerprint}</code>
                  {/if}
                </div>
              {/if}

              {#if selectedMessage.pgpArmor && !selectedMessage.security.decrypted}
                <div class="inset-panel image-notice">
                  <span>Locked OpenPGP message</span>
                  <button
                    type="button"
                    class="inline-action"
                    onclick={() => void decryptSelectedMessage()}
                  >
                    Decrypt
                  </button>
                </div>
              {/if}

              {#if localParsed}
                <div class="inset-panel">
                  <div class="parser-head">
                    <strong>{localParsed.title}</strong>
                    <span>Local parser</span>
                  </div>
                  <div class="parser-grid">
                    {#each localParsed.fields as field (field.label)}
                      <div class="parser-field">
                        <span>{field.label}</span>
                        {#if field.mono}
                          <code>{field.value}</code>
                        {:else}
                          <strong>{field.value}</strong>
                        {/if}
                      </div>
                    {/each}
                  </div>
                </div>
              {/if}

              {#if sanitizedBody && sanitizedBody.blockedImageCount > 0 && showImagesForId !== selectedMessage.id}
                <div class="inset-panel image-notice">
                  <span>Remote images blocked to protect your IP address</span>
                  <button
                    type="button"
                    class="inline-action"
                    onclick={() => (showImagesForId = selectedMessage.id)}
                  >
                    Show images
                  </button>
                </div>
              {/if}

              <div class="reading-body">
                {#if selectedMessage.pgpArmor && !selectedMessage.security.decrypted}
                  <p>Unlock your private key in Security to decrypt this message locally.</p>
                {:else if sanitizedBody}
                  <SanitizedNodes
                    nodes={sanitizedBody.nodes}
                    showImages={showImagesForId === selectedMessage.id}
                  />
                {:else}
                  {#each selectedMessage.textBody.split('\n\n') as para, idx (idx)}
                    <p>{para}</p>
                  {/each}
                {/if}
              </div>

              <div class="reply-bar">
                <button type="button" class="secondary-button" onclick={openReply}>Reply</button>
                <button type="button" class="secondary-button" onclick={exportSelectedEml}>
                  Export EML
                </button>
              </div>
            {:else}
              <div class="empty-state">
                <p>Select a message to read.</p>
              </div>
            {/if}
          </article>
        </section>
      {:else if activeView === 'aliases'}
        <section class="settings-panel">
          <p class="section-label">Active and paused aliases</p>
          <div class="surface-list">
            {#each aliases as alias (alias.id)}
              <div class="list-row">
                <div>
                  <div class="row-code">{alias.address}</div>
                  <p class="row-note">{alias.note}</p>
                </div>
                <button
                  type="button"
                  class="switch"
                  class:on={alias.active}
                  aria-label={`Toggle ${alias.address}`}
                  aria-pressed={alias.active}
                  onclick={() => void toggleAlias(alias.id)}
                ></button>
              </div>
            {/each}

            <form class="inline-form" onsubmit={(e) => void handleCreateAlias(e)}>
              <input
                type="text"
                bind:value={newAliasLocalPart}
                placeholder="Alias prefix"
                aria-label="Alias prefix"
                required
              />
              <input
                type="text"
                bind:value={newAliasNote}
                placeholder="Site or note"
                aria-label="Site or note"
              />
              <button type="submit" class="primary-button">New alias</button>
            </form>
          </div>
        </section>
      {:else if activeView === 'domains'}
        <section class="settings-panel">
          <p class="section-label">Custom domains</p>
          <div class="surface-list">
            {#each domains as domain (domain.id)}
              <div class="list-row">
                <div>
                  <div class="row-code">{domain.domain}</div>
                  <p class="row-note">{domain.status === 'verified' ? 'Verified' : domain.verificationToken}</p>
                </div>
              </div>
            {/each}

            <form class="inline-form" onsubmit={(e) => void handleAddDomain(e)}>
              <input
                type="text"
                bind:value={newDomainName}
                placeholder="example.test"
                aria-label="Custom domain"
                required
              />
              <button type="submit" class="primary-button">Add domain</button>
            </form>
          </div>
        </section>
      {:else}
        <section class="settings-panel">
          <p class="section-label">OpenPGP key</p>
          <div class="surface-list">
            <div class="list-row">
              <div>
                <div class="row-code">{keyFingerprint || 'No key configured'}</div>
                <p class="row-note">
                  {#if keyPublished}
                    Public key published to your Sesame account and WKD.
                  {:else if isDemoMode}
                    Not published to a live account in preview mode.
                  {:else}
                    Generate a keypair to publish your public key for inbound encryption.
                  {/if}
                </p>
              </div>
            </div>
            <form class="inline-form" onsubmit={(e) => void handleGenerateKey(e)}>
              <input
                type="password"
                bind:value={keyPassphrase}
                placeholder="New key passphrase (12+ characters)"
                aria-label="New key passphrase"
                autocomplete="new-password"
                minlength={12}
                required
              />
              <button type="submit" class="primary-button">Generate and download key</button>
            </form>
            <form class="inline-form" onsubmit={(e) => void handleUnlockPrivateKey(e)}>
              <textarea
                bind:value={privateKeyInput}
                rows={3}
                placeholder="Paste armored private key to unlock in memory"
                aria-label="Armored private key"
                autocomplete="off"
                spellcheck="false"
                required
              ></textarea>
              <input
                type="password"
                bind:value={unlockPassphrase}
                placeholder="Key passphrase"
                aria-label="Unlock passphrase"
                autocomplete="off"
                required
              />
              <button type="submit" class="secondary-button">Unlock</button>
            </form>
          </div>

          <p class="section-label">IMAP and SMTP app passwords</p>
          <div class="surface-list">
            {#each appPasswords as pw (pw.id)}
              <div class="list-row">
                <div>
                  <div class="row-code">{pw.label}</div>
                  <p class="row-note">Created {pw.createdAt.slice(0, 10)}</p>
                </div>
                <button
                  type="button"
                  class="secondary-button"
                  onclick={() => void revokeAppPassword(pw.id)}
                >
                  Revoke
                </button>
              </div>
            {/each}
            <form class="inline-form" onsubmit={(e) => void handleCreateAppPassword(e)}>
              <input
                type="text"
                bind:value={newPasswordLabel}
                placeholder="Device or mail client"
                aria-label="App password label"
                required
              />
              <button type="submit" class="primary-button">Create password</button>
            </form>
          </div>

          <p class="section-label">Data export</p>
          <div class="surface-list">
            <div class="list-row">
              <div>
                <div class="row-code">Mbox archive</div>
                <p class="row-note">Download all messages in standard Mbox format.</p>
              </div>
              <button type="button" class="secondary-button" onclick={exportAllMbox}>
                Export Mbox
              </button>
            </div>
          </div>
        </section>
      {/if}
    </main>
  </div>

  {#if composeOpen}
    <ComposeModal
      {fromOptions}
      initialTo={composeReplyTo}
      initialSubject={composeSubject}
      onClose={() => (composeOpen = false)}
      onSend={(draft) => void handleSendDraft(draft)}
    />
  {/if}
{/if}
