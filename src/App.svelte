<script lang="ts">
  import type * as OpenPGP from 'openpgp'
  import { onMount, tick } from 'svelte'
  import AccountMenu from './lib/components/AccountMenu.svelte'
  import ComposeModal from './lib/components/ComposeModal.svelte'
  import SanitizedNodes from './lib/components/SanitizedNodes.svelte'
  import SesameMailMark from './lib/components/SesameMailMark.svelte'
  import { AccountApiError, MailAccountApi, type ServerMailPreferences } from './lib/accountApi'
  import { buildAccountLinks, formatStorage } from './lib/accountLinks'
  import {
    DEMO_ACCOUNT_ADDRESS,
    createDemoAliases,
    createDemoAppPasswords,
    createDemoDomains,
    createDemoMessages,
  } from './lib/demoData'
  import { exportMessageToEml, exportMessagesToMbox, safeExportFilename } from './lib/export'
  import { JmapClient, cleanIdentityInput, MAX_DISPLAY_NAME_LENGTH, MAX_SIGNATURE_LENGTH } from './lib/jmap'
  import {
    assertSafeEndpoint,
    buildAuthorizationRequest,
    buildEndSessionUrl,
    completeAuthorizationCallback,
    discoverOidcEndpoints,
    type OidcConfig,
    type OidcEndpoints,
    type OidcSession,
  } from './lib/oidc'
  import { parseMessageLocally } from './lib/parser'
  import {
    browserStorage,
    loadPreferences,
    resolveTheme,
    savePreferences,
    type MailPreferences,
    type ThemePreference,
  } from './lib/preferences'
  import {
    decryptArmoredMessage,
    formatFingerprint,
    generateLocalKeyPair,
    unlockPrivateKey,
  } from './lib/pgp'
  import { sanitizeEmailHtml } from './lib/sanitize'
  import { SessionGuard } from './lib/sessionGuard'
  import { navigateTo } from './lib/navigate'
  import { LocalSearchIndex } from './lib/search'
  import type {
    MailAlias,
    MailAppPassword,
    MailCustomDomain,
    MailMessage,
    MailboxRole,
  } from './lib/types'

  type NavView = MailboxRole | 'settings'
  type SettingsSection = 'general' | 'addresses' | 'encryption' | 'apps' | 'export' | 'account'

  const SETTINGS_SECTIONS: ReadonlyArray<{ id: SettingsSection; label: string }> = [
    { id: 'general', label: 'General' },
    { id: 'addresses', label: 'Addresses' },
    { id: 'encryption', label: 'Encryption' },
    { id: 'apps', label: 'Mail apps' },
    { id: 'export', label: 'Export' },
    { id: 'account', label: 'Account' },
  ]

  const FOLDERS: ReadonlyArray<{ id: MailboxRole; label: string }> = [
    { id: 'inbox', label: 'Inbox' },
    { id: 'sent', label: 'Sent' },
    { id: 'drafts', label: 'Drafts' },
    { id: 'archive', label: 'Archive' },
    { id: 'trash', label: 'Trash' },
  ]

  interface RuntimeConfig {
    oidcIssuer: string
    oidcClientId: string
    jmapUrl: string
    accountApiUrl: string
    accountOrigin: string
    mailDomain: string
  }

  function readRuntimeConfig(): RuntimeConfig {
    return {
      oidcIssuer: (import.meta.env.VITE_SESAME_OIDC_ISSUER ?? '').trim(),
      oidcClientId: (import.meta.env.VITE_SESAME_OIDC_CLIENT_ID ?? 'sesame-mail').trim(),
      jmapUrl: (import.meta.env.VITE_SESAME_JMAP_URL ?? '').trim(),
      accountApiUrl: (import.meta.env.VITE_SESAME_ACCOUNT_API_URL ?? '').trim(),
      accountOrigin: (import.meta.env.VITE_SESAME_ACCOUNT_ORIGIN ?? '').trim(),
      mailDomain: (import.meta.env.VITE_SESAME_MAIL_DOMAIN ?? 'mail.sesame.test').trim(),
    }
  }

  function resolveRegisterUrl(origin: string): string {
    if (!origin) return ''
    try {
      const safe = assertSafeEndpoint(origin)
      return new URL('/register', safe.origin).toString()
    } catch {
      return ''
    }
  }

  function suggestLocalPart(email?: string): string {
    if (!email) return ''
    const prefix = email.split('@')[0] ?? ''
    const cleaned = prefix
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, '')
      .replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '')
      .slice(0, 32)
    return cleaned.length >= 3 ? cleaned : ''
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
  const accountRegisterUrl = resolveRegisterUrl(runtime.accountOrigin)
  const accountLinks = buildAccountLinks(runtime.accountOrigin)
  const preferenceStorage = browserStorage()

  let session = $state<OidcSession | null>(null)
  let needsMailboxActivation = $state(false)
  let claimLocalPart = $state('')
  let claimPassphrase = $state('')
  let claimBusy = $state(false)
  let claimError = $state('')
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
  let settingsSection = $state<SettingsSection>('general')
  let settingsSectionOpen = $state(false)
  let navOpen = $state(false)
  let messageOpen = $state(false)
  let preferences = $state<MailPreferences>(loadPreferences(preferenceStorage))
  let prefersDark = $state(
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-color-scheme: dark)').matches
      : false,
  )
  let planTier = $state(isDemoMode ? 'free' : '')
  let quotaBytes = $state(isDemoMode ? 15_000_000_000 : 0)
  let usedBytes = $state(isDemoMode ? 2_140_000_000 : 0)
  let identityId = $state('')
  let displayName = $state(isDemoMode ? 'Mira Kalne' : '')
  let signature = $state('')
  let nameDraft = $state(isDemoMode ? 'Mira Kalne' : '')
  let signatureDraft = $state('')
  let identityBusy = $state(false)
  let identityError = $state('')
  let newAppPasswordSecret = $state('')
  let newAppPasswordLabel = $state('')
  let messages = $state<MailMessage[]>(isDemoMode ? createDemoMessages() : [])
  let aliases = $state<MailAlias[]>(isDemoMode ? createDemoAliases() : [])
  let domains = $state<MailCustomDomain[]>(isDemoMode ? createDemoDomains() : [])
  let appPasswords = $state<MailAppPassword[]>(isDemoMode ? createDemoAppPasswords() : [])
  let selectedId = $state<string>(isDemoMode ? 'msg-shipment-1' : '')
  let searchQuery = $state('')
  let showSecurityDetail = $state(false)
  let showImagesForId = $state<string | null>(null)
  let aliasPendingOff = $state('')
  let viewHeadingEl = $state<HTMLHeadingElement | null>(null)
  let navToggleEl = $state<HTMLButtonElement | null>(null)
  let sidebarEl = $state<HTMLElement | null>(null)
  let composeOpen = $state(false)
  let sending = $state(false)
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

  let oidcEndpoints: OidcEndpoints | null = null
  let serverPrefsVersion: number | null = null
  let prefsSaveChain: Promise<void> = Promise.resolve()
  let jmapClient: JmapClient | null = null
  let accountApi: MailAccountApi | null = null

  const searchIndex = new LocalSearchIndex()
  const guard = new SessionGuard()

  const resolvedTheme = $derived(resolveTheme(preferences.theme, prefersDark))
  const storageText = $derived(formatStorage(usedBytes, quotaBytes))

  $effect(() => {
    document.documentElement.setAttribute('data-theme', resolvedTheme)
  })

  $effect(() => {
    if (activeView !== 'settings' || settingsSection !== 'apps' || !settingsSectionOpen) {
      newAppPasswordSecret = ''
      newAppPasswordLabel = ''
    }
  })

  function updatePreferences(patch: Partial<MailPreferences>): void {
    const previous = preferences
    preferences = { ...preferences, ...patch }
    if (preferences.remoteImages === 'never') showImagesForId = null
    savePreferences(preferenceStorage, preferences)
    if (accountApi && ('remoteImages' in patch || 'smartCards' in patch)) {
      const api = accountApi
      const gen = guard.snapshot()
      prefsSaveChain = prefsSaveChain.then(() => saveServerPreferences(api, gen, previous))
    }
  }

  function applyServerPreferences(server: ServerMailPreferences): void {
    preferences = { ...preferences, remoteImages: server.remoteImages, smartCards: server.summaryCards }
    serverPrefsVersion = server.version
    if (preferences.remoteImages === 'never') showImagesForId = null
    savePreferences(preferenceStorage, preferences)
  }

  async function saveServerPreferences(api: MailAccountApi, gen: number, previous: MailPreferences): Promise<void> {
    if (!guard.isCurrent(gen)) return
    try {
      const version = serverPrefsVersion ?? (await api.getPreferences()).version
      if (!guard.isCurrent(gen)) return
      const saved = await api.updatePreferences({
        remoteImages: preferences.remoteImages,
        summaryCards: preferences.smartCards,
        version,
      })
      if (!guard.isCurrent(gen)) return
      serverPrefsVersion = saved.version
    } catch (err) {
      if (!guard.isCurrent(gen)) return
      const changedElsewhere = err instanceof AccountApiError && err.status === 409
      try {
        const fresh = await api.getPreferences()
        if (!guard.isCurrent(gen)) return
        applyServerPreferences(fresh)
        statusNotice = changedElsewhere
          ? 'Mail settings changed in another window, so they were reloaded.'
          : 'Mail settings could not be saved. Try again.'
        return
      } catch {
        if (!guard.isCurrent(gen)) return
        serverPrefsVersion = null
      }
      preferences = { ...preferences, remoteImages: previous.remoteImages, smartCards: previous.smartCards }
      savePreferences(preferenceStorage, preferences)
      statusNotice = 'Mail settings could not be saved. Try again.'
    }
  }

  async function focusAfterRender(selector: string): Promise<void> {
    await tick()
    document.querySelector<HTMLElement>(selector)?.focus()
  }

  async function restoreFocusIfLost(...selectors: string[]): Promise<void> {
    await tick()
    const active = document.activeElement
    if (active && active !== document.body && active.isConnected && (active as HTMLElement).offsetParent !== null) return
    for (const selector of selectors) {
      const target = document.querySelector<HTMLElement>(selector)
      if (target) {
        target.focus()
        return
      }
    }
  }

  function startTurnOffAlias(aliasId: string): void {
    aliasPendingOff = aliasId
    void focusAfterRender(`[data-alias-confirm="${CSS.escape(aliasId)}"] .secondary-button`)
  }

  function cancelTurnOffAlias(aliasId: string): void {
    aliasPendingOff = ''
    void focusAfterRender(`[data-alias-turn-off="${CSS.escape(aliasId)}"]`)
  }

  async function openNav(): Promise<void> {
    navOpen = true
    await tick()
    sidebarEl?.querySelector<HTMLElement>('.nav-item')?.focus()
  }

  function closeNav(): void {
    if (!navOpen) return
    navOpen = false
    navToggleEl?.focus()
  }

  async function openSettingsFromMenu(): Promise<void> {
    openSettings()
    await tick()
    viewHeadingEl?.focus()
  }

  function closeMessage(): void {
    const id = selectedId
    messageOpen = false
    void focusAfterRender(`[data-message-id="${CSS.escape(id)}"]`)
  }

  function closeSettingsSection(): void {
    settingsSectionOpen = false
    void focusAfterRender(`[data-settings-section="${settingsSection}"]`)
  }

  function setTheme(next: ThemePreference): void {
    updatePreferences({ theme: next })
  }

  function openFolder(folder: MailboxRole): void {
    activeView = folder
    messageOpen = false
    closeNav()
  }

  function openSettings(section?: SettingsSection): void {
    activeView = 'settings'
    if (section) settingsSection = section
    settingsSectionOpen = Boolean(section)
    closeNav()
  }

  function chooseSettingsSection(section: SettingsSection): void {
    settingsSection = section
    settingsSectionOpen = true
    void focusAfterRender('.settings-content .back-button')
  }

  function planLabel(tier: string): string {
    const clean = tier.trim()
    if (!clean) return ''
    return clean.charAt(0).toUpperCase() + clean.slice(1).replace(/[_-]+/g, ' ')
  }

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

  const fromOptions = $derived(
    Array.from(
      new Set([
        ...(accountAddress ? [accountAddress] : []),
        ...aliases.filter((a) => a.active).map((a) => a.address),
      ]),
    ),
  )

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
    if (view === 'settings') return 'Settings'
    return FOLDERS.find((folder) => folder.id === view)?.label ?? 'Inbox'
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
      scope: 'openid email products',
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
      navigateTo(req.url)
    } catch (err) {
      authError = err instanceof Error ? err.message : 'Unable to start sign-in.'
      authBusy = false
    }
  }

  async function hydrateLiveWorkspace(activeSession: OidcSession): Promise<void> {
    const gen = guard.snapshot()
    jmapClient = new JmapClient(runtime.jmapUrl, activeSession.accessToken)
    accountApi = new MailAccountApi(runtime.accountApiUrl, activeSession.accessToken)
    let profile
    try {
      profile = await accountApi.getMailbox()
      if (!guard.isCurrent(gen)) return
    } catch (err) {
      if (!guard.isCurrent(gen)) return
      if (err instanceof AccountApiError && (err.status === 404 || err.code === 'mail_not_found')) {
        needsMailboxActivation = true
        if (!claimLocalPart) {
          claimLocalPart = suggestLocalPart(activeSession.email)
        }
        return
      }
      throw err
    }
    needsMailboxActivation = false
    accountAddress = profile.primaryAddress
    aliases = Array.isArray(profile.aliases)
      ? profile.aliases.map((item) => ({ ...item, note: item.note ?? '' }))
      : []
    domains = Array.isArray(profile.customDomains) ? profile.customDomains : []
    planTier = typeof profile.planTier === 'string' ? profile.planTier : ''
    quotaBytes = typeof profile.quotaBytes === 'number' ? profile.quotaBytes : 0
    usedBytes = typeof profile.usedBytes === 'number' ? profile.usedBytes : 0
    if (profile.pgpFingerprint) {
      keyFingerprint = formatFingerprint(profile.pgpFingerprint)
      keyPublished = true
    }

    const [pwList, mailResult, identityResult, prefsResult] = await Promise.allSettled([
      accountApi.listAppPasswords(),
      jmapClient.fetchMessages(),
      jmapClient.getIdentities(),
      accountApi.getPreferences(),
    ])
    if (!guard.isCurrent(gen)) return
    if (prefsResult.status === 'fulfilled') {
      applyServerPreferences(prefsResult.value)
    } else {
      serverPrefsVersion = null
    }
    if (pwList.status === 'fulfilled') {
      appPasswords = Array.isArray(pwList.value.appPasswords) ? pwList.value.appPasswords : []
    }
    if (identityResult.status === 'fulfilled') {
      const primary = profile.primaryAddress.toLowerCase()
      const identity =
        identityResult.value.find((item) => item.email.toLowerCase() === primary) ?? identityResult.value[0]
      identityId = identity?.id ?? ''
      displayName = identity?.name ?? ''
      signature = identity?.textSignature ?? ''
      nameDraft = displayName
      signatureDraft = signature
    }
    if (mailResult.status === 'fulfilled') {
      mailboxIds = mailResult.value.mailboxIds
      messages = mailResult.value.messages
      selectedId = mailResult.value.messages[0]?.id ?? ''
      statusNotice = ''
    } else {
      messages = []
      selectedId = ''
      statusNotice =
        mailResult.reason instanceof Error
          ? mailResult.reason.message
          : 'Mail engine is syncing your mailbox.'
    }
  }

  async function handleClaimMailbox(event: SubmitEvent): Promise<void> {
    event.preventDefault()
    if (!session || !accountApi) return
    const localPart = claimLocalPart.trim().toLowerCase()
    if (!/^[a-z0-9][a-z0-9._-]{1,62}[a-z0-9]$/.test(localPart)) {
      claimError = 'Use 3 to 64 lowercase letters, digits, dots, underscores, or hyphens.'
      return
    }
    const passphrase = claimPassphrase.trim()
    if (passphrase.length > 0 && passphrase.length < 12) {
      claimError = 'Passphrase must be at least 12 characters, or leave it blank to set up later.'
      return
    }
    claimBusy = true
    claimError = ''
    let mailboxActivated = false
    let keyNotice = ''
    try {
      const activated = await accountApi.activateMailbox(localPart)
      mailboxActivated = true
      if (passphrase.length >= 12) {
        try {
          const pair = await generateLocalKeyPair('Sesame Mail', activated.primaryAddress, passphrase)
          const unlocked = await unlockPrivateKey(pair.privateKeyArmored, passphrase)
          downloadFile(pair.privateKeyArmored, 'sesame-mail-private-key.asc', 'application/pgp-keys')
          unlockedPrivateKey = unlocked
          keyFingerprint = formatFingerprint(pair.fingerprint)
          keyPublished = false
          await accountApi.registerPublicKey(pair.publicKeyArmored)
          keyPublished = true
        } catch (keyErr) {
          keyNotice =
            keyErr instanceof Error
              ? `Mailbox created, but OpenPGP key setup did not finish: ${keyErr.message}`
              : 'Mailbox created, but OpenPGP key setup did not finish. Publish your key in Settings under Encryption.'
        }
      }
      await hydrateLiveWorkspace(session)
      if (keyNotice) statusNotice = keyNotice
    } catch (err) {
      if (mailboxActivated) {
        needsMailboxActivation = false
        statusNotice = err instanceof Error ? err.message : 'Mailbox created, but sync is pending.'
      } else {
        claimError = err instanceof Error ? err.message : 'Unable to create mailbox.'
      }
    } finally {
      claimPassphrase = ''
      claimBusy = false
    }
  }

  function signOut(): void {
    let endSessionUrl: string | null = null
    try {
      endSessionUrl = oidcEndpoints
        ? buildEndSessionUrl(oidcEndpoints, {
            idToken: session?.idToken,
            clientId: runtime.oidcClientId,
            postLogoutRedirectUri: `${window.location.origin}/`,
          })
        : null
    } catch {
      endSessionUrl = null
    }
    signOutLive()
    if (endSessionUrl) navigateTo(endSessionUrl)
  }

  function signOutLive(): void {
    guard.invalidate()
    serverPrefsVersion = null
    prefsSaveChain = Promise.resolve()
    jmapClient = null
    accountApi = null
    session = null
    needsMailboxActivation = false
    accountAddress = ''
    aliases = []
    domains = []
    appPasswords = []
    messages = []
    selectedId = ''
    unlockedPrivateKey = null
    keyFingerprint = ''
    keyPublished = false
    claimPassphrase = ''
    keyPassphrase = ''
    privateKeyInput = ''
    unlockPassphrase = ''
    statusNotice = ''
    authError = ''
    identityId = ''
    displayName = ''
    signature = ''
    nameDraft = ''
    signatureDraft = ''
    newAppPasswordSecret = ''
    newAppPasswordLabel = ''
    planTier = ''
    quotaBytes = 0
    usedBytes = 0
    activeView = 'inbox'
    navOpen = false
    messageOpen = false
    settingsSectionOpen = false
    aliasPendingOff = ''
    showImagesForId = null
  }

  function selectMessage(msg: MailMessage): void {
    selectedId = msg.id
    messageOpen = true
    showSecurityDetail = false
    void focusAfterRender('.reading-pane .back-button')
    if (msg.unread) {
      messages = messages.map((item) =>
        item.id === msg.id ? { ...item, unread: false } : item,
      )
    }
  }

  async function moveSelected(target: MailboxRole): Promise<void> {
    if (!selectedMessage) return
    const targetId = selectedMessage.id
    const gen = guard.snapshot()
    if (jmapClient) {
      if (!mailboxIds[target]) {
        statusNotice = 'Destination mailbox is unavailable.'
        return
      }
      try {
        await jmapClient.moveToMailbox(targetId, mailboxIds[target])
      } catch (err) {
        if (!guard.isCurrent(gen)) return
        statusNotice = err instanceof Error ? err.message : 'Unable to move message.'
        return
      }
    }
    if (!guard.isCurrent(gen)) return
    messages = messages.map((item) =>
      item.id === targetId ? { ...item, mailbox: target } : item,
    )
    messageOpen = false
    statusNotice = target === 'archive' ? 'Message archived.' : 'Moved to trash.'
    void restoreFocusIfLost('.message-list .message-row', '.search-box input')
  }

  async function turnOffAlias(aliasId: string): Promise<void> {
    const existing = aliases.find((a) => a.id === aliasId)
    aliasPendingOff = ''
    if (!existing) return
    const gen = guard.snapshot()
    if (accountApi) {
      try {
        await accountApi.disableAlias(aliasId)
      } catch (err) {
        if (!guard.isCurrent(gen)) return
        statusNotice = err instanceof Error ? err.message : 'Unable to turn off this alias.'
        return
      }
    }
    if (!guard.isCurrent(gen)) return
    aliases = aliases.map((item) => (item.id === aliasId ? { ...item, active: false } : item))
    statusNotice = `${existing.address} is turned off.`
    void focusAfterRender(`[data-alias-row="${CSS.escape(aliasId)}"]`)
  }

  function askTurnOffAlias(aliasId: string): void {
    openSettings('addresses')
    startTurnOffAlias(aliasId)
  }

  async function handleCreateAlias(event: SubmitEvent): Promise<void> {
    event.preventDefault()
    const clean = newAliasLocalPart.trim().toLowerCase().replace(/[^a-z0-9._-]/g, '')
    if (!clean) return
    if (accountApi) {
      const gen = guard.snapshot()
      try {
        const created = await accountApi.createAlias(clean)
        if (!guard.isCurrent(gen)) return
        aliases = [created, ...aliases]
        newAliasLocalPart = ''
        newAliasNote = ''
        statusNotice = `Created ${created.address}.`
      } catch (err) {
        if (!guard.isCurrent(gen)) return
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
      const gen = guard.snapshot()
      try {
        const created = await accountApi.claimDomain(clean)
        if (!guard.isCurrent(gen)) return
        domains = [created, ...domains]
        newDomainName = ''
        statusNotice = `Added TXT record challenge for ${clean}.`
      } catch (err) {
        if (!guard.isCurrent(gen)) return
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
      const gen = guard.snapshot()
      try {
        const created = await accountApi.createAppPassword(label)
        if (!guard.isCurrent(gen)) return
        appPasswords = [
          { id: created.id, label: created.label, createdAt: created.createdAt },
          ...appPasswords,
        ]
        newPasswordLabel = ''
        newAppPasswordSecret = created.secret
        newAppPasswordLabel = label
      } catch (err) {
        if (!guard.isCurrent(gen)) return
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
    newAppPasswordSecret = `preview-${randomHex(8)}`
    newAppPasswordLabel = label
  }

  async function revokeAppPassword(id: string): Promise<void> {
    const gen = guard.snapshot()
    if (accountApi) {
      try {
        await accountApi.revokeAppPassword(id)
      } catch (err) {
        if (!guard.isCurrent(gen)) return
        statusNotice = err instanceof Error ? err.message : 'Unable to revoke app password.'
        return
      }
    }
    if (!guard.isCurrent(gen)) return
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
    const gen = guard.snapshot()
    try {
      const targetEmail = accountAddress || DEMO_ACCOUNT_ADDRESS
      const pair = await generateLocalKeyPair('Sesame Mail', targetEmail, keyPassphrase)
      const unlocked = await unlockPrivateKey(pair.privateKeyArmored, keyPassphrase)
      if (!guard.isCurrent(gen)) return
      unlockedPrivateKey = unlocked
      downloadFile(pair.privateKeyArmored, 'sesame-mail-private-key.asc', 'application/pgp-keys')
      keyFingerprint = formatFingerprint(pair.fingerprint)
      keyPublished = false
      keyPassphrase = ''
      if (accountApi) {
        await accountApi.registerPublicKey(pair.publicKeyArmored)
        if (!guard.isCurrent(gen)) return
        keyPublished = true
        statusNotice = 'Your key is ready. The private key backup has downloaded and the public key is published.'
      } else {
        statusNotice = 'Keypair generated and private key backup downloaded locally (preview only).'
      }
    } catch (err) {
      if (!guard.isCurrent(gen)) return
      statusNotice = err instanceof Error ? err.message : 'Key generation failed.'
    }
  }

  async function handleUnlockPrivateKey(event: SubmitEvent): Promise<void> {
    event.preventDefault()
    const gen = guard.snapshot()
    try {
      const unlocked = await unlockPrivateKey(privateKeyInput, unlockPassphrase)
      if (!guard.isCurrent(gen)) return
      unlockedPrivateKey = unlocked
      privateKeyInput = ''
      unlockPassphrase = ''
      statusNotice = 'Private key unlocked in memory for this session.'
    } catch (err) {
      if (!guard.isCurrent(gen)) return
      statusNotice = err instanceof Error ? err.message : 'Unable to unlock private key.'
    }
  }

  async function decryptSelectedMessage(): Promise<void> {
    if (!selectedMessage?.pgpArmor || !unlockedPrivateKey) {
      statusNotice = 'Unlock your OpenPGP private key in Settings under Encryption first.'
      return
    }
    const gen = guard.snapshot()
    const targetId = selectedMessage.id
    try {
      const decrypted = await decryptArmoredMessage(selectedMessage.pgpArmor, unlockedPrivateKey)
      if (!guard.isCurrent(gen)) return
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
      if (!guard.isCurrent(gen)) return
      statusNotice = err instanceof Error ? err.message : 'Decryption failed.'
    }
  }

  async function handleSaveIdentity(event: SubmitEvent): Promise<void> {
    event.preventDefault()
    identityError = ''
    let clean: { name: string; textSignature: string }
    try {
      clean = cleanIdentityInput({ name: nameDraft, textSignature: signatureDraft })
    } catch (err) {
      identityError = err instanceof Error ? err.message : 'Unable to save.'
      return
    }
    if (jmapClient) {
      if (!identityId) {
        identityError = 'No sending identity is available for this mailbox yet.'
        return
      }
      const gen = guard.snapshot()
      identityBusy = true
      try {
        await jmapClient.updateIdentity(identityId, clean)
      } catch (err) {
        if (guard.isCurrent(gen)) identityError = err instanceof Error ? err.message : 'Unable to save.'
        return
      } finally {
        identityBusy = false
      }
      if (!guard.isCurrent(gen)) return
    }
    displayName = clean.name
    signature = clean.textSignature
    nameDraft = clean.name
    signatureDraft = clean.textSignature
    statusNotice = 'Name and signature saved.'
  }

  async function copyAppPassword(): Promise<void> {
    if (!newAppPasswordSecret) return
    const gen = guard.snapshot()
    try {
      await navigator.clipboard.writeText(newAppPasswordSecret)
      if (guard.isCurrent(gen)) statusNotice = 'App password copied.'
    } catch {
      if (guard.isCurrent(gen)) statusNotice = 'Copy failed. Select the password and copy it by hand.'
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

  async function refreshLiveMessages(): Promise<void> {
    if (!jmapClient) return
    const gen = guard.snapshot()
    try {
      const refreshed = await jmapClient.fetchMessages()
      if (!guard.isCurrent(gen)) return
      mailboxIds = refreshed.mailboxIds
      messages = refreshed.messages
      if (!messages.some((m) => m.id === selectedId)) {
        selectedId = refreshed.messages[0]?.id ?? ''
      }
      statusNotice = ''
    } catch (err) {
      if (!guard.isCurrent(gen)) return
      statusNotice = err instanceof Error ? err.message : 'Unable to refresh mailbox.'
    }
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
    if (sending) return
    if (jmapClient) {
      const client = jmapClient
      const gen = guard.snapshot()
      sending = true
      try {
        await client.sendMessage({
          from: { name: displayName, email: draft.from },
          to: draft.to,
          subject: draft.subject,
          body: draft.body,
          sentMailboxId: mailboxIds.sent,
        })
      } catch (err) {
        if (guard.isCurrent(gen)) statusNotice = err instanceof Error ? err.message : 'Failed to send message.'
        return
      } finally {
        sending = false
      }
      if (!guard.isCurrent(gen)) return
      composeOpen = false
      statusNotice = 'Message sent.'
      try {
        const refreshed = await client.fetchMessages()
        if (!guard.isCurrent(gen)) return
        mailboxIds = refreshed.mailboxIds
        messages = refreshed.messages
        selectedId = refreshed.messages[0]?.id ?? ''
      } catch {
        if (guard.isCurrent(gen)) statusNotice = 'Message sent. Refresh to see it in Sent.'
      }
      return
    }
    const sent: MailMessage = {
      id: `msg-${randomHex(6)}`,
      mailbox: 'sent',
      unread: false,
      from: { name: displayName || draft.from, email: draft.from },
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
        return
      }
      if (event.key === 'Escape' && navOpen) {
        closeNav()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    const darkQuery =
      typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-color-scheme: dark)') : null
    function onSchemeChange(event: MediaQueryListEvent): void {
      prefersDark = event.matches
    }
    darkQuery?.addEventListener('change', onSchemeChange)
    const wideQuery = typeof window.matchMedia === 'function' ? window.matchMedia('(min-width: 861px)') : null
    function onWidthChange(event: MediaQueryListEvent): void {
      if (event.matches) navOpen = false
    }
    wideQuery?.addEventListener('change', onWidthChange)

    if (isLiveConfigured && window.location.pathname === '/callback') {
      authBusy = true
      const params = new URLSearchParams(window.location.search)
      window.history.replaceState({}, '', '/')
      const cfg = oidcConfig()
      void discoverOidcEndpoints(cfg.issuer)
        .then((endpoints) => {
          oidcEndpoints = endpoints
          return completeAuthorizationCallback(cfg, params, fetch, window.sessionStorage, endpoints)
        })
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

    return () => {
      window.removeEventListener('keydown', onKeyDown)
      darkQuery?.removeEventListener('change', onSchemeChange)
      wideQuery?.removeEventListener('change', onWidthChange)
    }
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
      <p class="auth-copy">Sign in with your Sesame account to open your mailbox, or create a new Sesame account.</p>
      {#if authError}
        <p class="form-error" role="alert">{authError}</p>
      {/if}
      <div class="auth-actions">
        <button
          type="button"
          class="primary-button full-width"
          disabled={authBusy}
          onclick={() => void startLiveSignIn()}
        >
          {authBusy ? 'Signing in...' : 'Sign in with Sesame'}
        </button>
        {#if accountRegisterUrl}
          <a class="secondary-button secondary-link full-width" href={accountRegisterUrl}>
            Create Sesame account
          </a>
        {/if}
      </div>
    </div>
  </main>
{:else if isLiveConfigured && session && needsMailboxActivation}
  <main class="auth-shell">
    <div class="auth-card">
      <div class="auth-brand">
        <SesameMailMark size={44} />
        <h1>Claim your address</h1>
      </div>
      <p class="auth-copy">
        Signed in as {session.email ?? 'your Sesame account'}. Choose your Sesame Mail address to activate your mailbox.
      </p>
      <form class="compose-form" onsubmit={(e) => void handleClaimMailbox(e)}>
        <label class="field">
          <span>Mailbox address</span>
          <div class="handle-input">
            <input
              type="text"
              bind:value={claimLocalPart}
              placeholder="yourname"
              autocomplete="username"
              autocapitalize="none"
              spellcheck="false"
              required
              disabled={claimBusy}
            />
            <span class="handle-domain">@{runtime.mailDomain}</span>
          </div>
        </label>
        <label class="field">
          <span>Passphrase for a new encryption key, if you want one now</span>
          <input
            type="password"
            bind:value={claimPassphrase}
            placeholder="12+ characters to create your encryption key now"
            autocomplete="new-password"
            disabled={claimBusy}
          />
        </label>
        {#if claimError}
          <p class="form-error" role="alert">{claimError}</p>
        {/if}
        <div class="auth-actions">
          <button type="submit" class="primary-button full-width" disabled={claimBusy}>
            {claimBusy ? 'Creating mailbox...' : 'Create mailbox'}
          </button>
          <button
            type="button"
            class="secondary-button full-width"
            disabled={claimBusy}
            onclick={signOut}
          >
            Sign out
          </button>
        </div>
      </form>
    </div>
  </main>
{:else}
  {#snippet folderIcon(id: MailboxRole)}
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      {#if id === 'inbox'}
        <polyline points="22 12 16 12 14 15 10 15 8 12 2 12" />
        <path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z" />
      {:else if id === 'sent'}
        <line x1="22" y1="2" x2="11" y2="13" />
        <polygon points="22 2 15 22 11 13 2 9 22 2" />
      {:else if id === 'drafts'}
        <path d="M12 20h9" />
        <path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z" />
      {:else if id === 'archive'}
        <rect width="20" height="5" x="2" y="3" rx="1" />
        <path d="M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8" />
        <path d="M10 12h4" />
      {:else}
        <path d="M3 6h18" />
        <path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6" />
        <path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2" />
      {/if}
    </svg>
  {/snippet}

  {#snippet accountMenu(compact: boolean)}
    <AccountMenu
      name={displayName}
      address={accountAddress}
      storage={storageText}
      links={accountLinks}
      theme={preferences.theme}
      placement={compact ? 'down' : 'up'}
      {compact}
      onThemeChange={setTheme}
      onOpenSettings={() => void openSettingsFromMenu()}
      onSignOut={session ? signOut : undefined}
    />
  {/snippet}

  <div class="app-shell" class:nav-open={navOpen}>
    <header class="mobile-bar" inert={navOpen}>
      <button
        bind:this={navToggleEl}
        type="button"
        class="icon-button"
        aria-label="Folders and settings"
        aria-expanded={navOpen}
        aria-controls="mail-sidebar"
        onclick={() => void openNav()}
      >
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M4 6h16" />
          <path d="M4 12h16" />
          <path d="M4 18h16" />
        </svg>
      </button>
      <div class="mobile-brand">
        <SesameMailMark size={24} />
        <span class="brand-wordmark">Sesame Mail</span>
      </div>
      {@render accountMenu(true)}
    </header>

    {#if navOpen}
      <button type="button" class="nav-scrim" tabindex="-1" aria-label="Close folders" onclick={closeNav}></button>
    {/if}

    <aside class="sidebar" id="mail-sidebar" bind:this={sidebarEl}>
      <div class="brand">
        <SesameMailMark size={28} />
        <span class="brand-wordmark">Sesame Mail</span>
      </div>

      <nav aria-label="Mail folders">
        <div class="nav-group">
          {#each FOLDERS as folder (folder.id)}
            <button
              type="button"
              class="nav-item"
              class:active={activeView === folder.id}
              aria-current={activeView === folder.id ? 'page' : undefined}
              onclick={() => openFolder(folder.id)}
            >
              {@render folderIcon(folder.id)}
              <span>{folder.label}</span>
              {#if folder.id === 'inbox' && unreadInboxCount > 0}
                <span class="nav-count" aria-label={`${unreadInboxCount} unread`}>{unreadInboxCount}</span>
              {/if}
            </button>
          {/each}
        </div>
      </nav>

      <div class="sidebar-bottom">
        <button
          type="button"
          class="nav-item"
          class:active={activeView === 'settings'}
          aria-current={activeView === 'settings' ? 'page' : undefined}
          onclick={() => openSettings()}
        >
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M20 7h-9" />
            <path d="M14 17H5" />
            <circle cx="17" cy="17" r="3" />
            <circle cx="7" cy="7" r="3" />
          </svg>
          <span>Settings</span>
        </button>
        {#if isDemoMode}
          <p class="sidebar-status">This preview uses sample mail.</p>
        {/if}
        <div class="sidebar-account">
          {@render accountMenu(false)}
        </div>
      </div>
    </aside>

    <main class="workspace" inert={navOpen}>
      <header class="view-header">
        <h1 bind:this={viewHeadingEl} tabindex="-1">{viewTitle(activeView)}</h1>
        <div class="header-actions">
          {#if session && activeView !== 'settings'}
            <button type="button" class="secondary-button" onclick={() => void refreshLiveMessages()}>
              Refresh
            </button>
          {/if}
          <button type="button" class="primary-button" onclick={openCompose}>Compose</button>
        </div>
      </header>

      {#if statusNotice}
        <p class="status-banner" role="status">{statusNotice}</p>
      {/if}

      {#if isMailView(activeView)}
        <section class="mail-layout" class:message-open={messageOpen && selectedMessage} aria-label="Messages">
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
                  data-message-id={msg.id}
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
              <button type="button" class="back-button" onclick={closeMessage}>
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <path d="m15 18-6-6 6-6" />
                </svg>
                {viewTitle(activeView)}
              </button>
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
                    {#if selectedAlias?.active}
                      <button
                        type="button"
                        class="inline-action"
                        onclick={() => askTurnOffAlias(selectedAlias.id)}
                      >
                        Turn off alias
                      </button>
                    {:else if selectedAlias}
                      <span class="row-note">This alias is turned off.</span>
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
                  <span>This message is encrypted.</span>
                  <button
                    type="button"
                    class="inline-action"
                    onclick={() => void decryptSelectedMessage()}
                  >
                    Decrypt
                  </button>
                </div>
              {/if}

              {#if localParsed && preferences.smartCards}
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

              {#if preferences.remoteImages === 'ask' && sanitizedBody && sanitizedBody.blockedImageCount > 0 && showImagesForId !== selectedMessage.id}
                <div class="inset-panel image-notice">
                  <span>Remote images are blocked so the sender cannot see your IP address.</span>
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
                  <p>Unlock your private key in Settings under Encryption to decrypt this message.</p>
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
      {:else}
        <section class="settings-layout" class:section-open={settingsSectionOpen} aria-label="Settings">
          <nav class="settings-nav" aria-label="Settings sections">
            {#each SETTINGS_SECTIONS as section (section.id)}
              <button
                type="button"
                data-settings-section={section.id}
                class:active={settingsSection === section.id}
                aria-current={settingsSection === section.id ? 'page' : undefined}
                onclick={() => chooseSettingsSection(section.id)}
              >
                {section.label}
              </button>
            {/each}
          </nav>

          <div class="settings-content">
            <button type="button" class="back-button" onclick={closeSettingsSection}>
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="m15 18-6-6 6-6" />
              </svg>
              Settings
            </button>

            {#if settingsSection === 'general'}
              <h2 class="settings-title">General</h2>
              <div class="surface-list">
                <div class="list-row">
                  <div>
                    <div class="row-title" id="pref-theme">Theme</div>
                    <p class="row-note">System follows your device.</p>
                  </div>
                  <div class="segmented" role="radiogroup" aria-labelledby="pref-theme">
                    {#each [['system', 'System'], ['light', 'Light'], ['dark', 'Dark']] as [id, label] (id)}
                      <label class:selected={preferences.theme === id}>
                        <input
                          type="radio"
                          name="pref-theme"
                          value={id}
                          checked={preferences.theme === id}
                          onchange={() => setTheme(id as ThemePreference)}
                        />
                        <span>{label}</span>
                      </label>
                    {/each}
                  </div>
                </div>
                <div class="list-row">
                  <div>
                    <div class="row-title" id="pref-images">Remote images</div>
                    <p class="row-note">Loading them tells the sender your IP address.</p>
                  </div>
                  <div class="segmented" role="radiogroup" aria-labelledby="pref-images">
                    {#each [['ask', 'Ask'], ['never', 'Never load']] as [id, label] (id)}
                      <label class:selected={preferences.remoteImages === id}>
                        <input
                          type="radio"
                          name="pref-images"
                          value={id}
                          checked={preferences.remoteImages === id}
                          onchange={() => updatePreferences({ remoteImages: id as 'ask' | 'never' })}
                        />
                        <span>{label}</span>
                      </label>
                    {/each}
                  </div>
                </div>
                <div class="list-row">
                  <div>
                    <div class="row-title" id="pref-cards">Summary cards</div>
                    <p class="row-note">Tracking codes, totals and dates appear above the message.</p>
                  </div>
                  <button
                    type="button"
                    class="switch"
                    class:on={preferences.smartCards}
                    role="switch"
                    aria-checked={preferences.smartCards}
                    aria-labelledby="pref-cards"
                    onclick={() => updatePreferences({ smartCards: !preferences.smartCards })}
                  ></button>
                </div>
              </div>
            {:else if settingsSection === 'addresses'}
              <h2 class="settings-title">Addresses</h2>
              <div class="surface-list">
                <div class="list-row">
                  <div>
                    <div class="row-title">Your address</div>
                    <p class="row-code">{accountAddress}</p>
                  </div>
                </div>
                <form class="stacked-form" onsubmit={(e) => void handleSaveIdentity(e)}>
                  <label class="field">
                    <span>Name shown to people you write to</span>
                    <input type="text" bind:value={nameDraft} maxlength={MAX_DISPLAY_NAME_LENGTH} autocomplete="name" />
                  </label>
                  <label class="field">
                    <span>Signature</span>
                    <textarea rows={3} bind:value={signatureDraft} maxlength={MAX_SIGNATURE_LENGTH}></textarea>
                  </label>
                  {#if identityError}
                    <p class="form-error" role="alert">{identityError}</p>
                  {/if}
                  <div class="form-actions">
                    <button type="submit" class="primary-button" disabled={identityBusy}>
                      {identityBusy ? 'Saving...' : 'Save'}
                    </button>
                  </div>
                </form>
              </div>

              <h3 class="section-label">Aliases</h3>
              <div class="surface-list">
                {#each aliases as alias (alias.id)}
                  <div class="list-row" data-alias-row={alias.id} tabindex="-1">
                    <div>
                      <div class="row-code">{alias.address}</div>
                      {#if alias.note}<p class="row-note">{alias.note}</p>{/if}
                    </div>
                    {#if !alias.active}
                      <span class="row-value">Off</span>
                    {:else if aliasPendingOff !== alias.id}
                      <button
                        type="button"
                        class="secondary-button"
                        aria-label={`Turn off ${alias.address}`}
                        data-alias-turn-off={alias.id}
                        onclick={() => startTurnOffAlias(alias.id)}
                      >
                        Turn off
                      </button>
                    {/if}
                  </div>
                  {#if alias.active && aliasPendingOff === alias.id}
                    <div
                      class="list-row"
                      role="group"
                      aria-label={`Turn off ${alias.address}`}
                      aria-describedby={`alias-warning-${alias.id}`}
                      data-alias-confirm={alias.id}
                    >
                      <p class="row-note" id={`alias-warning-${alias.id}`}>Mail sent to this alias will stop arriving. You cannot turn it back on.</p>
                      <div class="row-actions">
                        <button type="button" class="secondary-button" onclick={() => cancelTurnOffAlias(alias.id)}>Cancel</button>
                        <button type="button" class="danger-button" onclick={() => void turnOffAlias(alias.id)}>
                          Turn off
                        </button>
                      </div>
                    </div>
                  {/if}
                {:else}
                  <p class="list-empty">No aliases yet.</p>
                {/each}
                <form class="inline-form" onsubmit={(e) => void handleCreateAlias(e)}>
                  <input type="text" bind:value={newAliasLocalPart} placeholder="Alias prefix" aria-label="Alias prefix" required />
                  <input type="text" bind:value={newAliasNote} placeholder="Site or note" aria-label="Site or note" />
                  <button type="submit" class="secondary-button">New alias</button>
                </form>
              </div>

              <h3 class="section-label">Custom domains</h3>
              <div class="surface-list">
                {#each domains as domain (domain.id)}
                  <div class="list-row">
                    <div>
                      <div class="row-code">{domain.domain}</div>
                      {#if domain.status === 'verified'}
                        <p class="row-note">Verified</p>
                      {:else}
                        <p class="row-note">Add this TXT record to your DNS:</p>
                        <p class="row-code row-wrap">{domain.verificationToken}</p>
                      {/if}
                    </div>
                  </div>
                {:else}
                  <p class="list-empty">No custom domains.</p>
                {/each}
                <form class="inline-form" onsubmit={(e) => void handleAddDomain(e)}>
                  <input type="text" bind:value={newDomainName} placeholder="example.test" aria-label="Custom domain" required />
                  <button type="submit" class="secondary-button">Add domain</button>
                </form>
              </div>
            {:else if settingsSection === 'encryption'}
              <h2 class="settings-title">Encryption</h2>
              <div class="surface-list">
                <div class="list-row">
                  <div>
                    <div class="row-title">OpenPGP key</div>
                    <p class="row-code row-wrap">{keyFingerprint || 'No key yet'}</p>
                    <p class="row-note">
                      {#if keyPublished}
                        Published, so people can send you encrypted mail.
                      {:else if isDemoMode}
                        Preview mode does not publish keys.
                      {:else}
                        Create a key to receive encrypted mail.
                      {/if}
                    </p>
                  </div>
                </div>
                <form class="inline-form" onsubmit={(e) => void handleGenerateKey(e)}>
                  <input
                    type="password"
                    bind:value={keyPassphrase}
                    placeholder="New key passphrase, 12 or more characters"
                    aria-label="New key passphrase"
                    autocomplete="new-password"
                    minlength={12}
                    required
                  />
                  <button type="submit" class="primary-button">Create and download key</button>
                </form>
              </div>

              <h3 class="section-label">Unlock your key on this device</h3>
              <div class="surface-list">
                <div class="list-row">
                  <p class="row-note">
                    {unlockedPrivateKey ? 'Your key is unlocked until you close this tab.' : 'Your key is locked. Paste your private key to read encrypted mail.'}
                  </p>
                </div>
                <form class="inline-form" onsubmit={(e) => void handleUnlockPrivateKey(e)}>
                  <textarea
                    bind:value={privateKeyInput}
                    rows={3}
                    placeholder="Paste armored private key"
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
            {:else if settingsSection === 'apps'}
              <h2 class="settings-title">Mail apps</h2>
              <p class="settings-intro">Use an app password to read and send mail from another app over IMAP and SMTP.</p>
              <div class="surface-list">
                {#if newAppPasswordSecret}
                  <div class="list-row new-secret">
                    <div>
                      <div class="row-title">Password for {newAppPasswordLabel}</div>
                      <p class="row-code row-wrap">{newAppPasswordSecret}</p>
                      <p class="row-note">Copy it now. It is not shown again.</p>
                    </div>
                    <div class="row-actions">
                      <button type="button" class="secondary-button" onclick={() => void copyAppPassword()}>Copy</button>
                      <button type="button" class="secondary-button" onclick={() => { newAppPasswordSecret = ''; newAppPasswordLabel = '' }}>Done</button>
                    </div>
                  </div>
                {/if}
                {#each appPasswords as pw (pw.id)}
                  <div class="list-row">
                    <div>
                      <div class="row-title">{pw.label}</div>
                      <p class="row-note">Created {pw.createdAt.slice(0, 10)}</p>
                    </div>
                    <button type="button" class="secondary-button" onclick={() => void revokeAppPassword(pw.id)}>
                      Revoke
                    </button>
                  </div>
                {:else}
                  <p class="list-empty">No app passwords.</p>
                {/each}
                <form class="inline-form" onsubmit={(e) => void handleCreateAppPassword(e)}>
                  <input type="text" bind:value={newPasswordLabel} placeholder="App or device name" aria-label="App password label" required />
                  <button type="submit" class="primary-button">Create password</button>
                </form>
              </div>
            {:else if settingsSection === 'export'}
              <h2 class="settings-title">Export</h2>
              <div class="surface-list">
                <div class="list-row">
                  <div>
                    <div class="row-title">Export all mail</div>
                    <p class="row-note">This downloads every message as one Mbox file.</p>
                  </div>
                  <button type="button" class="primary-button" onclick={exportAllMbox}>Export</button>
                </div>
              </div>
            {:else}
              <h2 class="settings-title">Account</h2>
              {#if planTier || storageText}
              <div class="surface-list">
                {#if planTier}
                  <div class="list-row">
                    <div class="row-title">Plan</div>
                    <span class="row-value">{planLabel(planTier)}</span>
                  </div>
                {/if}
                {#if storageText}
                  <div class="list-row">
                    <div class="row-title">Storage</div>
                    <span class="row-value">{storageText}</span>
                  </div>
                {/if}
              </div>
              {/if}
              {#if accountLinks}
                <h3 class="section-label">On your Sesame account</h3>
                <div class="surface-list link-list">
                  {#each [[accountLinks.security, 'Password and passkeys'], [accountLinks.sessions, 'Signed-in devices'], [accountLinks.plan, 'Plan and billing'], [accountLinks.notifications, 'Email notifications']] as [href, label] (label)}
                    <a class="list-row" {href} target="_blank" rel="noopener noreferrer">
                      <span class="row-title">{label}</span>
                      <svg class="external-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                        <path d="M7 17 17 7" />
                        <path d="M8 7h9v9" />
                      </svg>
                    </a>
                  {/each}
                </div>
              {/if}
            {/if}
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
      {signature}
      {sending}
      onClose={() => (composeOpen = false)}
      onSend={(draft) => void handleSendDraft(draft)}
    />
  {/if}
{/if}
