<script lang="ts">
  import type * as OpenPGP from 'openpgp'
  import { onMount, tick, untrack } from 'svelte'
  import AccountMenu from './lib/components/AccountMenu.svelte'
  import ActionMenu, { type ActionIcon, type MenuAction } from './lib/components/ActionMenu.svelte'
  import ComposeDock from './lib/components/ComposeDock.svelte'
  import MessageList from './lib/components/MessageList.svelte'
  import Composer from './lib/components/Composer.svelte'
  import MessageBody from './lib/components/MessageBody.svelte'
  import Select from './lib/components/Select.svelte'
  import SelectionBar from './lib/components/SelectionBar.svelte'
  import SesameMailMark from './lib/components/SesameMailMark.svelte'
  import StorageView from './lib/components/StorageView.svelte'
  import RulesSettings from './lib/components/RulesSettings.svelte'
  import Toast from './lib/components/Toast.svelte'
  import { collectContacts } from './lib/contacts'
  import { COPY_LEFT_MESSAGE, DraftManager, formatSendTime, partlyCanceledMessage } from './lib/drafts.svelte'
  import { NoticeCenter } from './lib/notices.svelte'
  import { slidingSelection } from './lib/slidingSelection'
  import { settleOn, turning, unfold } from './lib/motion'
  import { AccountApiError, MailAccountApi, type SealedKeyBackup, type ServerMailPreferences } from './lib/accountApi'
  import { buildAccountLinks, formatBytes, formatStorage } from './lib/accountLinks'
  import {
    DEMO_ACCOUNT_ADDRESS,
    DEMO_MAILBOXES,
    withDemoMailboxIds,
    createDemoAliases,
    createDemoAppPasswords,
    createDemoMessages,
    createDemoScheduled,
    createDemoStorage,
  } from './lib/demoData'
  import { collectEncryptedArmor, exportMessageToEml, exportMessagesToMbox, leftOutMessage, safeExportFilename } from './lib/export'
  import {
    JmapClient,
    cleanIdentityInput,
    MAX_DISPLAY_NAME_LENGTH,
    MAX_SIGNATURE_LENGTH,
    SEND_LATER_LIMIT_SECONDS,
    type MailIdentity,
    type ScheduledSend,
  } from './lib/jmap'
  import {
    assertSafeEndpoint,
    buildAuthorizationRequest,
    buildEndSessionUrl,
    completeAuthorizationCallback,
    renewAccess,
    discoverOidcEndpoints,
    MAIL_OIDC_SCOPE,
    type OidcConfig,
    type OidcEndpoints,
    type OidcSession,
  } from './lib/oidc'
  import { parseMessageLocally } from './lib/parser'
  import { findCode } from './lib/codes'
  import { structuredCard } from './lib/structuredData'
  import { MAX_CALENDAR_BYTES, calendarCard } from './lib/calendarCard'
  import { linkMismatch } from './lib/linkClean'
  import { isAutomated, isNewsletter, listName, trustedSenderDomain, unsubscribeOptions, type UnsubscribeOptions } from './lib/mailHeaders'
  import {
    browserStorage,
    clampListWidth,
    loadPreferences,
    resolveTheme,
    savePreferences,
    LIST_WIDTH_MAX,
    LIST_WIDTH_MIN,
    UNDO_SEND_CHOICES,
    type ComposeMode,
    type MailPreferences,
    type ThemePreference,
  } from './lib/preferences'
  import {
    decryptBytes,
    formatFingerprint,
    generateLocalKeyPair,
    exportOpenKey,
    importOpenKey,
    lockKey as lockWithPassphrase,
    unlockPrivateKey,
  } from './lib/pgp'
  import { lockMessages, openSealedDraftMessage, revealSubject, sameEncryptedSource, sealStoredMessage, readEncryptedMessage, type E2eeContext, type OpenedMessage } from './lib/e2ee'
  import { formatPinMark, parsePinMark, type PinMarks, type PinStoreState } from './lib/keyPins'
  import { KEY_NOT_PUBLISHED_MESSAGE, KeySession, MAILBOX_NOT_READY_MESSAGE, normalizeFingerprint, type PinCarryStore } from './lib/keySession'
  import { parseMime, type MimeBody } from './lib/mime'
  import { FileVault } from './lib/fileVault'
  import { forgetDeviceKey, hasDeviceKey, openDeviceKey, saveDeviceKey } from './lib/deviceKey'
  import { LiveTokens } from './lib/liveTokens'
  import { OpenKeyStore, TAB_RETURN_MS, TAB_SEEN_EVERY_MS, type KeepKey } from './lib/openKey'
  import { OpenTabs, type TabNews } from './lib/openTabs'
  import { SvelteMap } from 'svelte/reactivity'
  import { PREVIEW_MAX_BYTES, PreviewReader, previewSource, previewText, type OpenedPreview } from './lib/previews'
  import { backupMatches, openKeyBackup, sealKeyBackup, type KeyBackupState } from './lib/keyBackup'
  import KeyUnlock from './lib/components/KeyUnlock.svelte'
  import NewKeyForm from './lib/components/NewKeyForm.svelte'
  import { lookupWkdKey } from './lib/wkd'
  import { readRuntimeConfig } from './lib/runtimeConfig'
  import { DEMO_CHANGED_ADDRESS, createDemoEncryption, createDemoPinApi, demoWkdLookup } from './lib/demoData'
  import { MAX_INLINE_IMAGE_BYTES, buildMessage } from './lib/messageDocument'
  import { SessionGuard } from './lib/sessionGuard'
  import { navigateTo, replaceWith } from './lib/navigate'
  import { MailSearchIndex, folderMatcher, messageMatches, parseQuery } from './lib/search'
  import { MailStore } from './lib/mailStore'
  import { MailWorkspace } from './lib/workspace'
  import { MailActions, WakeTimer, type MoveResult } from './lib/actions'
  import { MailNotifier, browserNotifyDeps } from './lib/notify'
  import { MAX_BLOCKED_SENDERS, blockedNotice, cleanBlockEntry } from './lib/serverSettings'
  import { MAX_FOLDER_NAME, conversationRows, hasFiles, isTypingTarget, passesFilter, rangeIds, replyAllRecipients, shortcutFor, snoozeChoices, wakeTime, type ConversationRow, type MailFilter, type Shortcut } from './lib/organise'
  import Dialog from './lib/components/Dialog.svelte'
  import type {
    FolderRole,
    MailAlias,
    MailAppPassword,
    MailCustomDomain,
    MailFolder,
    MailMessage,
  } from './lib/types'

  type SmartView = 'people' | 'codes' | 'newsletters' | 'packages' | 'receipts' | 'alias'
  type NavView = 'folder' | SmartView | 'scheduled' | 'settings'
  type ListRow = { id: string; row: ConversationRow }
  type MailDialog =
    | { kind: 'folder'; mode: 'create' | 'rename'; folderId: string; name: string; error: string; busy: boolean }
    | { kind: 'deleteFolder'; folderId: string; name: string; messages: number; error: string; busy: boolean }
    | { kind: 'forever'; ids: string[]; busy: boolean }
    | { kind: 'block'; email: string; domain: string; choice: 'address' | 'domain'; ids: string[]; foreign: string | null; blocked: string[]; checked: boolean; error: string; busy: boolean }
    | { kind: 'snooze'; ids: string[]; from: string; at: string; error: string; busy: boolean }
    | { kind: 'move'; ids: string[] }
    | { kind: 'help' }
    | { kind: 'unsubscribe'; id: string; options: UnsubscribeOptions; name: string; error: string; busy: boolean }
    | { kind: 'link'; href: string; shown: string; real: string }
  type SettingsSection = 'general' | 'compose' | 'rules' | 'addresses' | 'encryption' | 'apps' | 'storage' | 'export' | 'account'

  const SETTINGS_SECTIONS: ReadonlyArray<{ id: SettingsSection; label: string; icon: string }> = [
    { id: 'general', label: 'General', icon: 'M20 7h-9M14 17H5M17 20a3 3 0 1 0 0-6 3 3 0 0 0 0 6ZM7 10a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z' },
    { id: 'compose', label: 'Compose', icon: 'M12 20h9M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z' },
    { id: 'rules', label: 'Rules', icon: 'M3 5h18l-7 8v6l-4 2v-8Z' },
    { id: 'addresses', label: 'Addresses', icon: 'M16 12a4 4 0 1 1-8 0 4 4 0 0 1 8 0Zm0 0v1.5a2.5 2.5 0 0 0 5 0V12a9 9 0 1 0-3.5 7.1' },
    { id: 'encryption', label: 'Encryption', icon: 'M5 11h14v10H5zM8 11V7a4 4 0 0 1 8 0v4' },
    { id: 'apps', label: 'Mail apps', icon: 'M4 5h16v11H4zM8 20h8M12 16v4' },
    { id: 'storage', label: 'Storage', icon: 'M4 7c0-1.7 3.6-3 8-3s8 1.3 8 3-3.6 3-8 3-8-1.3-8-3Zm0 0v10c0 1.7 3.6 3 8 3s8-1.3 8-3V7M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3' },
    { id: 'export', label: 'Export', icon: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M7 10l5 5 5-5M12 15V3' },
    { id: 'account', label: 'Account', icon: 'M20 21a8 8 0 1 0-16 0M12 13a4 4 0 1 0 0-8 4 4 0 0 0 0 8Z' },
  ]

  const ROLE_LABELS: Record<Exclude<FolderRole, 'folder'>, string> = {
    inbox: 'Inbox',
    snoozed: 'Snoozed',
    sent: 'Sent',
    drafts: 'Drafts',
    archive: 'Archive',
    junk: 'Junk',
    trash: 'Trash',
  }

  function folderLabel(folder: MailFolder): string {
    return folder.role === 'folder' ? folder.name : ROLE_LABELS[folder.role]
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

  function randomHex(byteCount: number): string {
    const bytes = new Uint8Array(byteCount)
    crypto.getRandomValues(bytes)
    return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
  }

  const runtime = readRuntimeConfig(import.meta.env)
  const hasAnyLiveEnv = Boolean(runtime.oidcIssuer || runtime.jmapUrl || runtime.accountApiUrl)
  const isLiveConfigured = Boolean(runtime.oidcIssuer && runtime.jmapUrl && runtime.accountApiUrl)
  const isPartialConfig = hasAnyLiveEnv && !isLiveConfigured
  const isDemoMode = !hasAnyLiveEnv
  const accountRegisterUrl = resolveRegisterUrl(runtime.accountOrigin)
  const accountLinks = buildAccountLinks(runtime.accountOrigin)
  const preferenceStorage = browserStorage()

  let session = $state<OidcSession | null>(null)
  let needsMailboxActivation = $state(false)
  let claimNeedsUsername = $state(false)
  let claimBusy = $state(false)
  let claimError = $state('')
  let accountAddress = $state(isDemoMode ? DEMO_ACCOUNT_ADDRESS : '')
  let authBusy = $state(false)
  let signedOut = $state(false)
  let authError = $state('')

  let activeView = $state<NavView>('folder')
  let activeFolderId = $state('')
  let activeAliasId = $state('')
  let aliasesOpen = $state(false)
  let sendCaps = $state({ futureRelease: isDemoMode, sendLaterLimitSeconds: SEND_LATER_LIMIT_SECONDS, uploads: isDemoMode })
  let settingsSection = $state<SettingsSection>('general')
  let settingsSectionOpen = $state(false)
  let navOpen = $state(false)
  const MAIL_FILTERS: ReadonlyArray<{ value: MailFilter; label: string; icon: ActionIcon }> = [
    { value: 'all', label: 'All mail', icon: 'inbox' },
    { value: 'unread', label: 'Unread', icon: 'unread' },
    { value: 'starred', label: 'Starred', icon: 'star' },
    { value: 'files', label: 'With files', icon: 'attach' },
  ]
  const WIDE_LAYOUT = '(min-width: 861px)'
  let messageOpen = $state(false)
  let wideLayout = $state(typeof window === 'undefined' || typeof window.matchMedia !== 'function' || window.matchMedia(WIDE_LAYOUT).matches)
  const readingShown = $derived(wideLayout || messageOpen)
  let preferences = $state<MailPreferences>(loadPreferences(preferenceStorage))
  let prefersDark = $state(
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-color-scheme: dark)').matches
      : false,
  )
  let planTier = $state(isDemoMode ? 'free' : '')
  let billingOn = $state(false)
  let quotaBytes = $state(isDemoMode ? 15_000_000_000 : 0)
  let usedBytes = $state(isDemoMode ? 2_140_000_000 : 0)
  let identityId = $state('')
  let identities = $state<MailIdentity[]>([])
  let alertNote = $state('')
  const notifier = new MailNotifier(browserNotifyDeps())
  let displayName = $state(isDemoMode ? 'Mira Kalne' : '')
  let signature = $state('')
  let nameDraft = $state(isDemoMode ? 'Mira Kalne' : '')
  let signatureDraft = $state('')
  let identityBusy = $state(false)
  let identityError = $state('')
  let newAppPasswordSecret = $state('')
  let newAppPasswordLabel = $state('')
  const store = new MailStore({ localCounts: isDemoMode })
  const searchIndex = new MailSearchIndex()
  let messages = $state.raw<MailMessage[]>([])
  let folders = $state.raw<MailFolder[]>([])
  let storeVersion = $state(0)
  let sessionExpired = $state(false)
  store.subscribe((change) => {
    searchIndex.apply(change, (id) => store.get(id))
    if (change.upserted.length) {
      const changed = change.upserted.map((id) => store.get(id)).filter((message): message is MailMessage => Boolean(message))
      notifier.consider(changed, store.ids.inbox, preferences.notifications)
    }
    messages = store.list()
    folders = store.folders
    storeVersion += 1
  })
  if (isDemoMode) {
    store.setMailboxes(DEMO_MAILBOXES)
    store.upsert(withDemoMailboxIds(createDemoMessages()))
  }
  const workspace = new MailWorkspace({
    store,
    origin: jmapOrigin(runtime.jmapUrl),
    onSessionEnded: sessionEnded,
    visible: () => typeof document === 'undefined' || document.visibilityState !== 'hidden',
    afterSync: () => {
      const snoozed = store.ids.snoozed
      if (!snoozed) return
      void workspace
        .loadFolderMail(snoozed)
        .then(() => actions.wakeDue())
        .catch(() => undefined)
        .finally(() => wakeTimer.arm())
    },
  })
  const actions = new MailActions({
    store,
    client: () => jmapClient,
    markKeyword: (ids, keyword, on) => workspace.markKeyword(ids, keyword, on),
    refresh: () => workspace.refresh(),
    local: isDemoMode,
  })
  const wakeTimer = new WakeTimer(() => actions.nextWake(), () => actions.wakeDue())
  let checked = $state.raw<Set<string>>(new Set())
  let selectMode = $state(false)
  let mailFilter = $state<MailFilter>('all')
  let listedInFilter = $state.raw(new Set<string>())
  let checkAnchor = ''
  let mailDialog = $state<MailDialog | null>(null)
  let aliases = $state<MailAlias[]>(isDemoMode ? createDemoAliases() : [])
  let domains = $state.raw<MailCustomDomain[]>([])
  let appPasswords = $state<MailAppPassword[]>(isDemoMode ? createDemoAppPasswords() : [])
  let selectedId = $state<string>(isDemoMode ? 'msg-shipment-1' : '')
  let searchQuery = $state('')
  let showSecurityDetail = $state(false)
  let imagesShownFor = $state.raw<ReadonlySet<string>>(new Set())
  let aliasPendingOff = $state('')
  let viewHeadingEl = $state<HTMLHeadingElement | null>(null)
  let navToggleEl = $state<HTMLButtonElement | null>(null)
  let sidebarEl = $state<HTMLElement | null>(null)
  let listDragging = $state(false)
  let newAliasLocalPart = $state('')
  let newAliasNote = $state('')
  let newPasswordLabel = $state('')
  const openKeys = new OpenKeyStore()
  let openTabs: OpenTabs | null = null
  let liveTokens: LiveTokens | null = null
  let finishingSignIn = false
  let unlockForm = $state<{ focus: () => void } | null>(null)
  let reopeningKey = $state(false)
  let replacingKey = $state(false)
  let openingMessage = $state('')
  let openedAttempt = ''
  let openProblem = $state('')
  let deviceKeyStored = $state(false)
  let keyBackup = $state<KeyBackupState>('none')
  let sealedBackup = $state.raw<SealedKeyBackup | null>(null)
  let useKeyFile = $state(false)
  let addingBackup = $state(false)
  let confirmBackupOff = $state(false)
  let changingBackup = $state(false)
  const hasLockedCopy = $derived(deviceKeyStored || keyBackup === 'saved')
  const passphraseIsEnough = $derived(hasLockedCopy && !useKeyFile)
  const findingKey = $derived(reopeningKey || (keyBackup === 'loading' && !deviceKeyStored))
  let unlockedPrivateKey = $state.raw<OpenPGP.PrivateKey | null>(null)
  let e2eeContext = $state.raw<E2eeContext | null>(null)
  let pinState = $state<PinStoreState | 'none'>('none')
  let pinCarry = $state(false)
  let pinCopyHeld = $state(false)
  let confirmPinReset = $state(false)
  const decryptedFiles = new FileVault()
  let keyFingerprint = $state(
    isDemoMode ? '9D4A 2B11 C80E 7742 5F10 A2C9 6E33 1B88 4F8A 91C2' : '',
  )
  let keyPublished = $state(false)
  let searchInputEl = $state<HTMLInputElement | null>(null)
  const demoStorage = isDemoMode ? createDemoStorage() : null
  let scheduled = $state<ScheduledSend[]>(isDemoMode ? createDemoScheduled() : [])
  let cancelingScheduled = $state<string[]>([])
  let scheduledLoadSeq = 0

  let oidcEndpoints: OidcEndpoints | null = null
  let serverPrefsVersion: number | null = null
  let serverHasComposePrefs = false
  let prefsSaveChain: Promise<void> = Promise.resolve()
  let jmapClient = $state.raw<JmapClient | null>(null)
  let accountApi: MailAccountApi | null = null

  const guard = new SessionGuard()
  const notices = new NoticeCenter()
  const drafts: DraftManager = new DraftManager({
    client: () => jmapClient,
    mailboxIds: () => store.ids,
    displayName: (from) => isDemoMode ? displayName : identityFor(from)?.name ?? '',
    signature: (from) => isDemoMode ? signature : identityFor(from)?.textSignature ?? null,
    defaultFrom: () => accountAddress || fromOptions[0] || '',
    undoSeconds: () => preferences.undoSendSeconds,
    canHold: () => sendCaps.futureRelease && preferences.undoSendSeconds <= sendCaps.sendLaterLimitSeconds,
    composeExpanded: () => preferences.composeMode === 'expanded',
    notices,
    guard,
    local: {
      upsertDraft(message) {
        store.replace(placedLocally(message))
      },
      remove(id) {
        store.removeLocal([id])
      },
      addSent(message) {
        store.replace(placedLocally(message))
      },
    },
    afterSend: () => refreshLiveMessages(true),
    e2ee: {
      context: () => keySession.context,
      isCurrent: (gen) => keySession.isCurrent(gen),
      canSubmit: (gen) => keySession.canSubmit(gen),
      sealKey: () => keySession.sealKey(accountAddress),
      hasKey: () => (e2eeContext ? e2eeContext.ownUsable : Boolean(keyFingerprint)),
    },
  })

  const pinMarks: PinMarks = {
    read(account) {
      try {
        return parsePinMark(window.localStorage.getItem(`sesame-mail:pin-seq:${account}`))
      } catch {
        return parsePinMark(null)
      }
    },
    write(account, mark) {
      try {
        window.localStorage.setItem(`sesame-mail:pin-seq:${account}`, formatPinMark(mark))
      } catch {
        return
      }
    },
  }
  const pinCarries: PinCarryStore = {
    read: (account) => window.localStorage.getItem(`sesame-mail:pin-carry:${account}`),
    write: (account, sealed) => window.localStorage.setItem(`sesame-mail:pin-carry:${account}`, sealed),
    clear: (account) => window.localStorage.removeItem(`sesame-mail:pin-carry:${account}`),
  }
  const demoPinApi = isDemoMode ? createDemoPinApi() : null
  const keySession: KeySession = new KeySession({
    pinApi: () => accountApi ?? demoPinApi,
    marks: pinMarks,
    carries: pinCarries,
    published: fetchPublishedFingerprint,
    lookup: (address, signal) => {
      const baseUrl = runtime.accountApiUrl
      return isDemoMode || !baseUrl ? demoWkdLookup(address) : lookupWkdKey(baseUrl, address, { signal })
    },
    ownAddresses,
    drafts,
    clearDecrypted,
    changed: syncKeySession,
    preview: isDemoMode,
  })

  async function fetchPublishedFingerprint(): Promise<string | null> {
    const api = accountApi
    if (!api) throw new Error(MAILBOX_NOT_READY_MESSAGE)
    const gen = guard.snapshot()
    const fingerprint = (await api.getMailbox()).pgpFingerprint ?? null
    if (fingerprint && guard.isCurrent(gen) && api === accountApi) {
      keyFingerprint = formatFingerprint(fingerprint)
      keyPublished = true
    }
    return fingerprint
  }

  let cacheKey: OpenPGP.PrivateKey | null = null

  function syncCacheKey(): void {
    const key = keySession.phase === 'open' ? keySession.key : null
    if (key === cacheKey) return
    cacheKey = key
    if (key && workspace.sync) void workspace.openCache(key)
    else if (!key) workspace.closeCache()
  }

  function syncKeySession(): void {
    const open = keySession.phase === 'open'
    syncCacheKey()
    unlockedPrivateKey = open ? keySession.key : null
    e2eeContext = open ? keySession.context : null
    pinState = keySession.pinState
    pinCarry = keySession.carryPending
    pinCopyHeld = keySession.holdsCopy
    confirmPinReset = false
    drafts.refreshAll()
  }

  async function activateKey(unlocked: OpenPGP.PrivateKey, account: string): Promise<'open' | 'superseded' | 'failed'> {
    const gen = guard.snapshot()
    try {
      return await keySession.activate(unlocked, { account })
    } catch (err) {
      if (!guard.isCurrent(gen)) return 'superseded'
      notices.showError(err instanceof Error ? err.message : 'Your key could not be unlocked.')
      return 'failed'
    }
  }

  async function retryPins(): Promise<void> {
    const gen = guard.snapshot()
    try {
      await keySession.retry()
    } catch (err) {
      if (guard.isCurrent(gen)) notices.showError(err instanceof Error ? err.message : 'Saved keys could not be moved.')
    }
  }

  async function startPinsOver(): Promise<void> {
    confirmPinReset = false
    const gen = guard.snapshot()
    try {
      await keySession.startOver()
    } catch (err) {
      if (guard.isCurrent(gen)) notices.showError(err instanceof Error ? err.message : 'Saved keys could not be reset.')
    }
  }

  async function useServerPins(): Promise<void> {
    const gen = guard.snapshot()
    try {
      await keySession.acceptServerCopy()
    } catch (err) {
      if (guard.isCurrent(gen)) notices.showError(err instanceof Error ? err.message : 'Saved keys could not be loaded.')
    }
  }

  function clearDecrypted(): void {
    decryptedFiles.clear()
    previewReader.clear()
    openedPreviews.clear()
    store.patchAll((message) => lockMessages([message])[0])
    workspace.closeCache()
  }

  function jmapOrigin(url: string): string {
    try {
      return new URL(url).origin
    } catch {
      return ''
    }
  }

  function placedLocally(message: MailMessage): MailMessage {
    if (message.mailboxIds?.length || message.mailbox === 'folder') return message
    const id = store.ids[message.mailbox]
    return id ? { ...message, mailboxIds: [id] } : message
  }

  function sessionEnded(): void {
    sessionExpired = true
    notices.showError('Your session ended. Sign in again to get new mail.')
  }

  async function lockKey(): Promise<void> {
    openTabs?.tell('locked')
    if (await lockThisTab()) notices.show('Mail locked.')
  }

  async function lockThisTab(): Promise<boolean> {
    void openKeys.clear()
    if (!(await keySession.lock())) return false
    showSecurityDetail = false
    return true
  }

  function heardFromAnotherTab(news: TabNews): void {
    if (news === 'locked') {
      void lockThisTab()
      return
    }
    if (!session && !finishingSignIn) return
    rememberSignedOut()
    signOutLive()
    authBusy = false
  }

  const NEW_KEY_NOT_UNLOCKED_MESSAGE = "Your new key is ready but couldn't be unlocked here. Enter its passphrase to try again."
  const resolvedTheme = $derived(resolveTheme(preferences.theme, prefersDark))
  const pinNote = $derived(
    pinState === 'rollback'
      ? confirmPinReset
        ? 'Keys saved after the server copy will be lost, and the next key for those people will be trusted without asking.'
        : 'The saved keys on the server are older than the last copy this browser saw, so end-to-end encryption is off.'
      : pinState === 'unreadable' && pinCarry
        ? "Saved keys from your previous key haven't moved to this key yet, so end-to-end encryption is off."
        : pinState === 'unreadable'
        ? confirmPinReset
          ? 'Your saved keys will be lost, and the next key for each person will be trusted without asking.'
          : "Saved keys can't be read with this key, so end-to-end encryption is off."
        : 'Saved keys could not be loaded, so end-to-end encryption is off.',
  )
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

  let preferencesStored = true

  function storePreferences(next: MailPreferences): void {
    preferences = next
    preferencesStored = savePreferences(preferenceStorage, next)
  }

  function sharedLock(): Pick<MailPreferences, 'lockOnClose'> {
    return { lockOnClose: (preferenceStorage && preferencesStored ? loadPreferences(preferenceStorage) : preferences).lockOnClose }
  }

  function updatePreferences(patch: Partial<MailPreferences>): void {
    const previous = preferences
    storePreferences({ ...preferences, ...sharedLock(), ...patch })
    if (preferences.remoteImages === 'never') imagesShownFor = new Set()
    if (accountApi && ('remoteImages' in patch || 'smartCards' in patch || 'composeMode' in patch || 'undoSendSeconds' in patch)) {
      const api = accountApi
      const gen = guard.snapshot()
      prefsSaveChain = prefsSaveChain.then(() => saveServerPreferences(api, gen, previous))
    }
  }

  function applyServerPreferences(server: ServerMailPreferences): void {
    storePreferences({
      ...preferences,
      ...sharedLock(),
      remoteImages: server.remoteImages,
      smartCards: server.summaryCards,
      composeMode: server.composeMode ?? preferences.composeMode,
      undoSendSeconds: server.undoSendSeconds ?? preferences.undoSendSeconds,
    })
    serverHasComposePrefs = server.composeMode !== undefined && server.undoSendSeconds !== undefined
    serverPrefsVersion = server.version
    if (preferences.remoteImages === 'never') imagesShownFor = new Set()
  }

  async function saveServerPreferences(api: MailAccountApi, gen: number, previous: MailPreferences): Promise<void> {
    if (!guard.isCurrent(gen)) return
    try {
      let version = serverPrefsVersion
      if (version === null) {
        const current = await api.getPreferences()
        if (!guard.isCurrent(gen)) return
        serverHasComposePrefs = current.composeMode !== undefined && current.undoSendSeconds !== undefined
        version = current.version
      }
      const saved = await api.updatePreferences({
        remoteImages: preferences.remoteImages,
        summaryCards: preferences.smartCards,
        ...(serverHasComposePrefs ? { composeMode: preferences.composeMode, undoSendSeconds: preferences.undoSendSeconds } : {}),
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
        if (changedElsewhere) notices.show('Mail settings changed in another window, so they were reloaded.')
        else notices.showError('Mail settings could not be saved. Try again.')
        return
      } catch {
        if (!guard.isCurrent(gen)) return
        serverPrefsVersion = null
      }
      storePreferences({
        ...preferences,
        ...sharedLock(),
        remoteImages: previous.remoteImages,
        smartCards: previous.smartCards,
        composeMode: previous.composeMode,
        undoSendSeconds: previous.undoSendSeconds,
      })
      notices.showError('Mail settings could not be saved. Try again.')
    }
  }

  async function focusAfterRender(selector: string): Promise<void> {
    await tick()
    document.querySelector<HTMLElement>(selector)?.focus()
  }

  function hasFocus(): boolean {
    const active = document.activeElement
    return active instanceof HTMLElement && active !== document.body && active.isConnected && active.offsetParent !== null
  }

  async function returnToList(): Promise<void> {
    await tick()
    if (hasFocus()) return
    const list = document.querySelector('.message-list')
    const top = list?.getBoundingClientRect().top ?? 0
    const rows = [...(list?.querySelectorAll<HTMLElement>('[data-row]:not([inert]) .message-row') ?? [])]
    const target = rows.find((row) => row.getBoundingClientRect().top >= top) ?? rows[0]
    if (target) target.focus({ preventScroll: true })
    else document.querySelector<HTMLElement>('.search-box input')?.focus()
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

  async function openUnlock(): Promise<void> {
    openSettings('encryption')
    await tick()
    unlockForm?.focus()
  }

  async function openSettingsFromMenu(): Promise<void> {
    openSettings()
    await tick()
    viewHeadingEl?.focus()
  }

  let messageList = $state<{ reveal: (index: number) => void }>()

  async function focusSelectedRow(): Promise<void> {
    await tick()
    messageList?.reveal(rowIndex())
    await focusAfterRender('.message-row[aria-current="true"]')
  }

  function clearSearch(): void {
    searchQuery = ''
    clearChecks()
    searchInputEl?.focus()
  }

  function closeMessage(): void {
    messageOpen = false
    void focusSelectedRow()
  }

  function closeSettingsSection(): void {
    settingsSectionOpen = false
    void focusAfterRender(`[data-settings-section="${settingsSection}"]`)
  }

  function setTheme(next: ThemePreference): void {
    updatePreferences({ theme: next })
  }

  function openFolder(folder: SmartView | 'scheduled', aliasId = ''): void {
    showEverything()
    activeView = folder
    activeAliasId = folder === 'alias' ? aliasId : ''
    messageOpen = false
    closeNav()
  }

  function openMailFolder(folderId: string): void {
    showEverything()
    activeView = 'folder'
    activeFolderId = folderId
    activeAliasId = ''
    messageOpen = false
    closeNav()
    void workspace.openFolder(folderId)
  }

  function openCompose(): void {
    closeNav()
    drafts.openNew()
  }

  function setListWidth(next: number, persist: boolean): void {
    const width = clampListWidth(next)
    preferences = { ...preferences, listWidth: width }
    if (persist) storePreferences({ ...preferences, ...sharedLock() })
  }

  function splitterKeydown(event: KeyboardEvent): void {
    const step = event.shiftKey ? 48 : 16
    let next: number | null = null
    if (event.key === 'ArrowLeft') next = preferences.listWidth - step
    else if (event.key === 'ArrowRight') next = preferences.listWidth + step
    else if (event.key === 'Home') next = LIST_WIDTH_MIN
    else if (event.key === 'End') next = LIST_WIDTH_MAX
    if (next === null) return
    event.preventDefault()
    setListWidth(next, true)
  }

  function splitterPointerdown(event: PointerEvent): void {
    if (event.button !== 0) return
    const target = event.currentTarget as HTMLElement
    const layout = target.closest('.mail-layout')
    if (!layout) return
    const left = layout.getBoundingClientRect().left
    target.setPointerCapture?.(event.pointerId)
    listDragging = true
    const move = (moveEvent: PointerEvent): void => setListWidth(moveEvent.clientX - left, false)
    const up = (): void => {
      listDragging = false
      target.removeEventListener('pointermove', move)
      target.removeEventListener('pointerup', up)
      target.removeEventListener('pointercancel', up)
      storePreferences({ ...preferences, ...sharedLock() })
    }
    target.addEventListener('pointermove', move)
    target.addEventListener('pointerup', up)
    target.addEventListener('pointercancel', up)
  }

  function toggleSidebar(): void {
    storePreferences({ ...preferences, ...sharedLock(), sidebarCollapsed: !preferences.sidebarCollapsed })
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

  const messageKinds = $derived(
    new Map(
      messages
        .filter((message) => message.security.decrypted && message.mailbox !== 'trash' && message.mailbox !== 'drafts')
        .flatMap((message) => {
          const parsed = parseMessageLocally(message.from.name, message.subject, message.textBody)
          return parsed ? [[message.id, parsed.kind] as const] : []
        }),
    ),
  )

  const smartFacts = new WeakMap<MailMessage, { person: boolean; newsletter: boolean; code: boolean }>()

  function factsOf(message: MailMessage): { person: boolean; newsletter: boolean; code: boolean } {
    const known = smartFacts.get(message)
    if (known) return known
    const listed = message.mailbox !== 'trash' && message.mailbox !== 'drafts' && message.mailbox !== 'sent' && message.mailbox !== 'junk' && !message.draft
    const newsletter = listed && isNewsletter(message.headers)
    const facts = {
      newsletter,
      person: listed && !newsletter && !isAutomated(message.headers, message.from),
      code: listed && Boolean(findCode(message.subject, message.security.decrypted ? message.textBody || message.preview : '')),
    }
    smartFacts.set(message, facts)
    return facts
  }

  const aliasCounts = $derived(
    messages.reduce<Record<string, number>>((counts, message) => {
      const id = message.deliveredToAliasId
      if (id && message.mailbox !== 'trash' && message.mailbox !== 'sent' && message.mailbox !== 'drafts') {
        counts[id] = (counts[id] ?? 0) + 1
      }
      return counts
    }, {}),
  )

  const aliasesWithMail = $derived(aliases.filter((alias) => (aliasCounts[alias.id] ?? 0) > 0))

  const currentFolderId = $derived.by(() => {
    void storeVersion
    return folders.some((folder) => folder.id === activeFolderId) ? activeFolderId : store.ids.inbox || folders[0]?.id || ''
  })
  const currentFolder = $derived(folders.find((folder) => folder.id === currentFolderId) ?? null)

  function inView(message: MailMessage, view: NavView, cutoff: number): boolean {
    if (view === 'packages') return messageKinds.get(message.id) === 'shipment'
    if (view === 'receipts') return messageKinds.get(message.id) === 'receipt'
    if (view === 'people') return factsOf(message).person
    if (view === 'codes') return factsOf(message).code
    if (view === 'newsletters') return factsOf(message).newsletter
    if (view === 'alias') {
      return message.deliveredToAliasId === activeAliasId && message.mailbox !== 'trash' && message.mailbox !== 'sent' && message.mailbox !== 'drafts'
    }
    if (!message.mailboxIds?.includes(currentFolderId)) return false
    const time = Date.parse(message.receivedAt)
    return !Number.isFinite(time) || time >= cutoff
  }

  const viewCounts = $derived({
    packages: messages.filter((m) => messageKinds.get(m.id) === 'shipment').length,
    receipts: messages.filter((m) => messageKinds.get(m.id) === 'receipt').length,
    codes: messages.filter((m) => factsOf(m).code).length,
  })

  function folderCount(folder: MailFolder): { value: number; label: string; strong: boolean } | null {
    void storeVersion
    if (folder.role === 'drafts' || folder.role === 'snoozed') {
      const total = store.totalCount(folder.id)
      return total > 0 ? { value: total, label: `${total} ${folder.role === 'drafts' ? 'drafts' : 'snoozed'}`, strong: false } : null
    }
    if (folder.role === 'sent' || folder.role === 'trash' || folder.role === 'archive') return null
    const unread = store.unreadCount(folder.id)
    return unread > 0 ? { value: unread, label: `${unread} unread`, strong: folder.role === 'inbox' } : null
  }

  const parsedSearch = $derived(parseQuery(searchQuery))
  const searching = $derived(!parsedSearch.empty || parsedSearch.impossible)
  const folderScoped = $derived(activeView === 'folder' && !searching)

  const searchOutcome = $derived.by(() => {
    void storeVersion
    if (!searching) return null
    const query = parsedSearch
    const inFolders = folderMatcher(query, folders, [store.ids.trash, store.ids.junk])
    return searchIndex.search(query, (id) => {
      const message = store.get(id)
      return Boolean(message && inFolders(message) && messageMatches(query, message))
    })
  })

  const searchNote = $derived.by(() => {
    void storeVersion
    if (parsedSearch.error) return parsedSearch.error
    if (!searching) return ''
    const notes: string[] = []
    if (!workspace.everyFolderLoaded()) notes.push('Older mail is still loading.')
    if (searchOutcome?.unreadableBodies) notes.push(unlockedPrivateKey ? 'Encrypted mail is searched inside after you open it.' : 'Unlock your mail to search inside encrypted mail.')
    return notes.join(' ')
  })

  const filteredMessages = $derived.by(() => {
    void storeVersion
    if (searchOutcome) return messages.filter((m) => searchOutcome.ids.has(m.id))
    const view: NavView = isMailView(activeView) ? activeView : 'folder'
    const cutoff = view === 'folder' ? workspace.cutoff(currentFolderId) : Number.NEGATIVE_INFINITY
    return messages.filter((m) => inView(m, view, cutoff))
  })

  const folderHasMore = $derived.by(() => {
    void storeVersion
    return activeView === 'folder' && !searching && !workspace.folderComplete(currentFolderId)
  })

  const storageRatio = $derived(quotaBytes > 0 ? Math.min(1, usedBytes / quotaBytes) : 0)

  function singleRow(message: MailMessage): ConversationRow {
    return {
      key: `m:${message.id}`,
      latest: message,
      ids: [message.id],
      count: 1,
      unread: message.unread ? 1 : 0,
      flagged: message.keywords?.includes('$flagged') ?? false,
      hasAttachment: hasFiles(message),
    }
  }

  const viewRows = $derived.by((): ListRow[] => {
    void storeVersion
    if (activeView === 'folder' && !searching && currentFolder?.role !== 'drafts') {
      const shown = new Set(filteredMessages.map((message) => message.id))
      return conversationRows(messages, currentFolderId, { trash: store.ids.trash, junk: store.ids.junk })
        .filter((row) => shown.has(row.latest.id))
        .map((row) => ({ id: row.key, row }))
    }
    return filteredMessages.map((message) => ({ id: `m:${message.id}`, row: singleRow(message) }))
  })

  const listRows = $derived(
    mailFilter === 'all' ? viewRows : viewRows.filter(({ id, row }) => listedInFilter.has(id) || (passesFilter(row, mailFilter) && listedInFilter.add(id))),
  )
  const pickedRows = $derived(listRows.filter((item) => checked.has(item.id)))
  const selecting = $derived(selectMode || pickedRows.length > 0)
  const everyRowPicked = $derived(pickedRows.length > 0 && pickedRows.length === listRows.length)

  const olderMailComing = $derived.by(() => {
    void storeVersion
    return folderScoped ? folderHasMore : !workspace.everyFolderLoaded()
  })

  const filterOptions = $derived(
    MAIL_FILTERS.map((option) => ({
      ...option,
      count: `${viewRows.filter(({ row }) => passesFilter(row, option.value)).length}${olderMailComing ? '+' : ''}`,
    })),
  )

  const selectedMessage = $derived.by(() => {
    const listed = filteredMessages.find((m) => m.id === selectedId)
    if (listed) return listed
    const member = selectedId ? messages.find((m) => m.id === selectedId) : undefined
    if (member?.threadId && listRows.some((item) => item.row.latest.threadId === member.threadId)) return member
    return listRows[0]?.row.latest ?? null
  })

  const readingId = $derived(selectedMessage?.id)
  let readingPane = $state<HTMLElement>()

  $effect(() => {
    void readingId
    if (readingPane) readingPane.scrollTop = 0
  })

  const selectedStarred = $derived(selectedMessage?.keywords?.includes('$flagged') ?? false)

  function hiddenFolder(message: MailMessage): boolean {
    const hidden = [store.ids.trash, store.ids.junk].filter((id) => id && id !== currentFolderId)
    return message.mailboxIds?.some((box) => hidden.includes(box)) ?? false
  }

  const threadMessages = $derived.by(() => {
    void storeVersion
    const thread = selectedMessage?.threadId
    if (!thread) return []
    return messages
      .filter((message) => message.threadId === thread && message.mailbox !== 'drafts' && !hiddenFolder(message))
      .sort((a, b) => Date.parse(a.receivedAt) - Date.parse(b.receivedAt) || (a.id < b.id ? -1 : 1))
  })

  const shownHtml = $derived(selectedMessage?.security.decrypted ? selectedMessage.htmlBody : undefined)
  const messagePage = $derived.by(() => {
    void readingId
    return shownHtml ? buildMessage(shownHtml) : null
  })
  const attachedFiles = $derived.by(() => {
    const files = selectedMessage?.decryptedAttachments ?? []
    const inside = new Set(messagePage?.images.map(({ source }) => source.kind === 'attached' ? source.id : ''))
    const placed = files.filter((file) => file.type.startsWith('image/') && !!file.contentId && inside.delete(file.contentId))
    return { listed: files.filter((file) => !placed.includes(file)), placed }
  })

  async function attachedImage(contentId: string): Promise<Uint8Array | null> {
    const message = selectedMessage
    const opened = message?.decryptedAttachments?.find((file) => file.contentId === contentId)
    if (opened) return decryptedFiles.get(opened.id) ?? null
    const stored = message?.attachments?.find((file) => file.contentId === contentId)
    if (!stored?.blobId || !jmapClient) return null
    return jmapClient.downloadBlob(stored.blobId, MAX_INLINE_IMAGE_BYTES, stored.name, stored.type)
  }

  const localParsed = $derived.by(() => {
    if (!selectedMessage || !selectedMessage.security.decrypted) return null
    const structured = structuredCard(selectedMessage.htmlBody)
    if (structured) return structured
    const invite = selectedMessage.decryptedAttachments?.find((file) => (file.type === 'text/calendar' || /\.ics$/i.test(file.name)) && file.size <= MAX_CALENDAR_BYTES)
    const inviteBytes = invite ? decryptedFiles.get(invite.id) : undefined
    const calendar = inviteBytes ? calendarCard(new TextDecoder().decode(inviteBytes)) : null
    if (calendar) return calendar
    return parseMessageLocally(
      selectedMessage.from.name,
      selectedMessage.subject,
      selectedMessage.textBody,
    )
  })

  const messageCode = $derived.by(() => {
    if (!selectedMessage || selectedMessage.mailbox === 'drafts' || selectedMessage.mailbox === 'sent') return null
    return findCode(selectedMessage.subject, selectedMessage.security.decrypted ? selectedMessage.textBody : '')
  })

  const codeSender = $derived(selectedMessage ? trustedSenderDomain(selectedMessage.headers, runtime.mailHostname, selectedMessage.from) : null)

  const unsubscribe = $derived(
    selectedMessage && selectedMessage.mailbox !== 'sent' && selectedMessage.mailbox !== 'drafts' && selectedMessage.mailbox !== 'junk' ? unsubscribeOptions(selectedMessage.headers) : null,
  )

  function hostOf(url: string): string {
    try {
      return new URL(url).hostname
    } catch {
      return ''
    }
  }

  async function copyCode(): Promise<void> {
    const code = messageCode
    if (!code) return
    try {
      await navigator.clipboard.writeText(code.copy)
      notices.show('Code copied.')
    } catch {
      notices.showError('Could not copy the code.')
    }
  }

  function askUnsubscribe(): void {
    const message = selectedMessage
    const options = unsubscribe
    if (!message || !options) return
    mailDialog = { kind: 'unsubscribe', id: message.id, options, name: listName(message.headers, message.from), error: '', busy: false }
  }

  async function confirmUnsubscribe(): Promise<void> {
    const current = mailDialog
    if (current?.kind !== 'unsubscribe' || current.busy) return
    const { oneClick, page, mailto } = current.options
    if (oneClick) {
      if (!accountApi) {
        mailDialog = null
        notices.show('Unsubscribe request sent.')
        return
      }
      const gen = guard.snapshot()
      current.busy = true
      try {
        await accountApi.oneClickUnsubscribe(oneClick)
      } catch (err) {
        if (guard.isCurrent(gen) && mailDialog === current) {
          current.error = err instanceof AccountApiError && err.code === 'too_many_attempts' ? 'Too many requests. Try again later.' : 'The sender did not accept the request.'
          current.busy = false
        }
        return
      }
      if (!guard.isCurrent(gen)) return
      if (mailDialog === current) mailDialog = null
      notices.show('Unsubscribe request sent.')
      return
    }
    mailDialog = null
    if (page) {
      window.open(page, '_blank', 'noopener,noreferrer')
      return
    }
    if (mailto) {
      const draft = drafts.openNew({ to: [mailto.to], subject: mailto.subject })
      if (mailto.body) drafts.update(draft.key, { plain: true, plainText: mailto.body })
    }
  }

  function checkLink(event: MouseEvent): void {
    const target = event.composedPath()[0]
    const anchor = target instanceof Element ? target.closest('a[href]') : null
    if (!(anchor instanceof HTMLAnchorElement)) return
    const mismatch = linkMismatch(anchor.textContent ?? '', anchor.href)
    if (!mismatch) return
    event.preventDefault()
    mailDialog = { kind: 'link', href: anchor.href, shown: mismatch.shown, real: mismatch.real }
  }

  function checkMiddleClick(event: MouseEvent): void {
    if (event.button === 1) checkLink(event)
  }

  function openCheckedLink(): void {
    const current = mailDialog
    if (current?.kind !== 'link') return
    mailDialog = null
    window.open(current.href, '_blank', 'noopener,noreferrer')
  }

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

  const contacts = $derived(collectContacts(messages, fromOptions))
  const inlineDraft = $derived(
    selectedMessage ? (drafts.visible.find((draft) => draft.host === 'inline' && draft.replyToId === selectedMessage.id) ?? null) : null,
  )

  $effect(() => {
    const current = selectedId
    untrack(() => {
      for (const draft of drafts.visible) {
        if (draft.host === 'inline' && draft.replyToId !== current) drafts.setLayout(draft.key, { host: 'dock', state: 'minimised' })
      }
    })
  })

  function emptyText(view: NavView): string {
    if (searching) return 'No messages match your search.'
    if (mailFilter === 'all' ? folderHasMore : olderMailComing) return 'Loading mail.'
    if (mailFilter === 'unread') return 'No unread mail.'
    if (mailFilter === 'starred') return 'No starred mail.'
    if (mailFilter === 'files') return 'No mail with files.'
    if (view === 'people') return 'Mail from people shows up here.'
    if (view === 'codes') return 'Sign-in and verification codes show up here.'
    if (view === 'newsletters') return 'Newsletters and mailing lists show up here.'
    if (view === 'packages') return 'Shipping updates show up here.'
    if (view === 'receipts') return 'Receipts and order confirmations show up here.'
    if (view === 'alias') return 'No mail to this alias yet.'
    if (currentFolder?.role === 'drafts') return 'No drafts.'
    return 'No messages in this folder.'
  }

  function isMailView(view: NavView): view is 'folder' | SmartView {
    return view !== 'settings' && view !== 'scheduled'
  }

  function viewTitle(view: NavView): string {
    if (view === 'settings') return 'Settings'
    if (view === 'scheduled') return 'Scheduled'
    if (view === 'people') return 'People'
    if (view === 'codes') return 'Codes'
    if (view === 'newsletters') return 'Newsletters'
    if (view === 'packages') return 'Packages'
    if (view === 'receipts') return 'Receipts'
    if (view === 'alias') return aliases.find((alias) => alias.id === activeAliasId)?.note || 'Alias'
    return currentFolder ? folderLabel(currentFolder) : 'Inbox'
  }

  let today = $state(new Date())

  $effect(() => {
    const midnight = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1)
    const timer = window.setTimeout(() => { today = new Date() }, midnight.getTime() - Date.now())
    return () => window.clearTimeout(timer)
  })

  function formatTime(iso: string, full = false): string {
    const parsed = new Date(iso)
    if (Number.isNaN(parsed.getTime())) return iso
    if (full) return parsed.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
    if (parsed.toDateString() === today.toDateString()) {
      return parsed.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
    }
    return parsed.toLocaleDateString(undefined, {
      month: 'short', day: 'numeric', year: parsed.getFullYear() === today.getFullYear() ? undefined : 'numeric',
    })
  }

  function oidcConfig(): OidcConfig {
    return {
      issuer: runtime.oidcIssuer,
      clientId: runtime.oidcClientId,
      redirectUri: `${window.location.origin}/callback`,
      scope: MAIL_OIDC_SCOPE,
    }
  }

  const SIGNED_OUT_ITEM = 'sesame-mail.signed-out'

  function rememberSignedOut(): void {
    signedOut = true
    try {
      window.sessionStorage.setItem(SIGNED_OUT_ITEM, '1')
    } catch {
      return
    }
  }

  function wasSignedOut(): boolean {
    try {
      return window.sessionStorage.getItem(SIGNED_OUT_ITEM) !== null
    } catch {
      return true
    }
  }

  function forgetSignedOut(): void {
    signedOut = false
    try {
      window.sessionStorage.removeItem(SIGNED_OUT_ITEM)
    } catch {
      return
    }
  }

  async function startLiveSignIn(go: (url: string) => void = navigateTo): Promise<void> {
    if (!isLiveConfigured) return
    authBusy = true
    authError = ''
    forgetSignedOut()
    try {
      const cfg = oidcConfig()
      const endpoints = await discoverOidcEndpoints(cfg.issuer)
      const req = await buildAuthorizationRequest(cfg, window.sessionStorage, endpoints)
      go(req.url)
    } catch (err) {
      authError = err instanceof Error ? err.message : 'Unable to start sign-in.'
      authBusy = false
    }
  }

  async function hydrateLiveWorkspace(tokens: LiveTokens): Promise<void> {
    const gen = guard.snapshot()
    jmapClient = new JmapClient(runtime.jmapUrl, tokens)
    accountApi = new MailAccountApi(runtime.accountApiUrl, tokens)
    let profile
    try {
      profile = await accountApi.getMailbox()
      if (!guard.isCurrent(gen)) return
    } catch (err) {
      if (!guard.isCurrent(gen)) return
      if (err instanceof AccountApiError && (err.status === 404 || err.code === 'mail_not_found')) {
        needsMailboxActivation = true
        claimNeedsUsername = false
        return
      }
      throw err
    }
    needsMailboxActivation = false
    accountAddress = profile.primaryAddress
    void refreshDeviceKey()
    aliases = Array.isArray(profile.aliases)
      ? profile.aliases.map((item) => ({ ...item, note: item.note ?? '' }))
      : []
    domains = Array.isArray(profile.customDomains) ? profile.customDomains : []
    planTier = typeof profile.planTier === 'string' ? profile.planTier : ''
    billingOn = profile.billing === true
    quotaBytes = typeof profile.quotaBytes === 'number' ? profile.quotaBytes : 0
    usedBytes = typeof profile.usedBytes === 'number' ? profile.usedBytes : 0
    if (profile.pgpFingerprint) {
      keyFingerprint = formatFingerprint(profile.pgpFingerprint)
      keyPublished = true
      void loadKeyBackup()
    }

    const [pwList, mailResult, identityResult, prefsResult] = await Promise.allSettled([
      accountApi.listAppPasswords(),
      workspace.start(jmapClient, profile.primaryAddress),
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
      identities = identityResult.value
      identityId = identity?.id ?? ''
      displayName = identity?.name ?? ''
      signature = identity?.textSignature ?? ''
      nameDraft = displayName
      signatureDraft = signature
    }
    if (mailResult.status === 'fulfilled') {
      sessionExpired = false
      notifier.start(accountAddress, store.list())
      selectedId = filteredMessages[0]?.id ?? ''
      cacheKey = null
      syncCacheKey()
      const client = jmapClient
      tidySent(client)
    } else {
      selectedId = ''
      notices.showError(
        mailResult.reason instanceof Error ? mailResult.reason.message : 'Mail engine is syncing your mailbox.',
      )
    }
    void reopenKey(profile.primaryAddress)
    try {
      const caps = await jmapClient.capabilities()
      if (!guard.isCurrent(gen)) return
      sendCaps = caps
      void loadScheduled()
    } catch {
      if (guard.isCurrent(gen)) sendCaps = { futureRelease: false, sendLaterLimitSeconds: 0, uploads: false }
    }
  }

  async function handleClaimMailbox(passphrase: string): Promise<boolean> {
    const tokens = liveTokens
    if (!session || !accountApi || !tokens) return false
    claimBusy = true
    claimError = ''
    const api = accountApi
    const gen = guard.snapshot()
    let mailboxActivated = false
    let keyNotice = ''
    try {
      const activated = await api.activateMailbox()
      if (!guard.isCurrent(gen)) return false
      mailboxActivated = true
      accountAddress = activated.primaryAddress
      try {
        const pair = await generateLocalKeyPair('Sesame Mail', activated.primaryAddress, passphrase)
        const unlocked = await unlockPrivateKey(pair.privateKeyArmored, passphrase)
        if (!guard.isCurrent(gen)) return false
        downloadFile(pair.privateKeyArmored, 'sesame-mail-private-key.asc', 'application/pgp-keys')
        await api.registerPublicKey(pair.publicKeyArmored)
        if (!guard.isCurrent(gen)) return false
        keyFingerprint = formatFingerprint(pair.fingerprint)
        keyPublished = true
        void activateKey(unlocked, activated.primaryAddress).then((result) => {
          if (result === 'open') keepOpenKey(unlocked, activated.primaryAddress)
        })
        await keepLockedKey(activated.primaryAddress, pair.privateKeyArmored, passphrase, gen)
        if (!guard.isCurrent(gen)) return false
        const backedUp = await saveKeyBackup(activated.primaryAddress, pair.privateKeyArmored, passphrase)
        if (!guard.isCurrent(gen)) return false
        if (!backedUp) keyNotice = BACKUP_NOT_SAVED_MESSAGE
      } catch (keyErr) {
        if (!guard.isCurrent(gen)) return false
        keyNotice = `Your mailbox is open, but your key isn't ready. Create it in Settings under Encryption. ${keyErr instanceof Error ? keyErr.message : ''}`.trim()
      }
      await hydrateLiveWorkspace(tokens)
      if (keyNotice) notices.showError(keyNotice)
      return true
    } catch (err) {
      if (!guard.isCurrent(gen)) return false
      if (mailboxActivated) {
        needsMailboxActivation = false
        notices.showError(err instanceof Error ? err.message : 'Mailbox created, but sync is pending.')
      } else if (err instanceof AccountApiError && err.code === 'username_required') {
        claimNeedsUsername = true
        claimError = ''
      } else {
        claimError = err instanceof Error ? err.message : 'Unable to create mailbox.'
      }
    } finally {
      claimBusy = false
    }
    return false
  }

  const SIGN_OUT_WAIT_MS = 1000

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
    rememberSignedOut()
    openTabs?.tell('signed-out')
    const erased = signOutLive()
    if (!endSessionUrl) return
    const target = endSessionUrl
    void Promise.race([erased, new Promise((resolve) => setTimeout(resolve, SIGN_OUT_WAIT_MS))]).then(() => navigateTo(target))
  }

  function signOutLive(): Promise<unknown> {
    const signedOutAccount = accountAddress
    const erased = Promise.all([
      signedOutAccount && preferenceStorage ? forgetDeviceKey(preferenceStorage, signedOutAccount) : undefined,
      openKeys.clear(),
    ])
    deviceKeyStored = false
    keyBackup = 'none'
    sealedBackup = null
    useKeyFile = false
    addingBackup = false
    confirmBackupOff = false
    changingBackup = false
    reopeningKey = false
    replacingKey = false
    openingMessage = ''
    openedAttempt = ''
    guard.invalidate()
    serverPrefsVersion = null
    prefsSaveChain = Promise.resolve()
    jmapClient = null
    accountApi = null
    liveTokens?.close()
    liveTokens = null
    session = null
    needsMailboxActivation = false
    accountAddress = ''
    aliases = []
    domains = []
    appPasswords = []
    cacheKey = null
    wakeTimer.stop()
    notifier.stop()
    void workspace.signOut()
    sessionExpired = false
    scheduled = []
    cancelingScheduled = []
    scheduledLoadSeq += 1
    selectedId = ''
    showEverything()
    keySession.close()
    keyFingerprint = ''
    keyPublished = false
    notices.reset()
    drafts.reset()
    sendCaps = { futureRelease: false, sendLaterLimitSeconds: 0, uploads: false }
    activeAliasId = ''
    authError = ''
    identityId = ''
    identities = []
    alertNote = ''
    displayName = ''
    signature = ''
    nameDraft = ''
    signatureDraft = ''
    newAppPasswordSecret = ''
    newAppPasswordLabel = ''
    planTier = ''
    billingOn = false
    quotaBytes = 0
    usedBytes = 0
    activeView = 'folder'
    activeFolderId = ''
    navOpen = false
    messageOpen = false
    settingsSectionOpen = false
    aliasPendingOff = ''
    imagesShownFor = new Set()
    return erased
  }

  function selectMessage(msg: MailMessage): void {
    if (msg.mailbox === 'drafts') void openDraft(msg)
    else showMessage(msg)
  }

  async function openDraft(msg: MailMessage): Promise<void> {
    if (drafts.visible.some((draft) => draft.serverId === msg.id)) {
      drafts.openExisting(msg)
      return
    }
    const loaded = await withText(msg)
    if (!loaded) return
    if (loaded.mailbox !== 'drafts') return
    if (loaded.pgpArmor || loaded.pgpBlobId) await openSealedDraft(loaded)
    else drafts.openExisting(loaded)
  }

  async function withText(msg: MailMessage): Promise<MailMessage | null> {
    if (msg.bodyLoaded || msg.pgpArmor || msg.pgpBlobId || !jmapClient) return msg
    const gen = guard.snapshot()
    const keyGen = e2eeContext?.gen
    await workspace.loadBodies([msg.id])
    if (!guard.isCurrent(gen) || (keyGen !== undefined && e2eeContext?.gen !== keyGen)) return null
    const loaded = store.get(msg.id)
    if (loaded?.bodyLoaded) return loaded
    notices.showError("Couldn't load this message. Try again.")
    return null
  }

  function showMessage(msg: MailMessage): void {
    if (selectedId !== msg.id) openedAttempt = ''
    selectedId = msg.id
    messageOpen = true
    showSecurityDetail = false
    void focusAfterRender('.reading-pane .back-button')
    if (!msg.bodyLoaded) void workspace.loadBodies([msg.id])
    if (msg.unread) void markRead(msg.id)
  }

  async function markRead(id: string): Promise<void> {
    if (!jmapClient) {
      store.patch(id, (item) => ({ ...item, unread: false }))
      return
    }
    const gen = guard.snapshot()
    const failed = await workspace.markSeen([id], true)
    if (failed.length && guard.isCurrent(gen)) notices.showError("Couldn't mark the message as read.")
  }

  function moveNotice(targetId: string): string {
    const folder = folders.find((item) => item.id === targetId)
    if (folder?.role === 'archive') return 'Archived'
    if (folder?.role === 'trash') return 'Moved to Trash'
    return `Moved to ${folder ? folderLabel(folder) : 'folder'}`
  }

  async function moveMessage(messageId: string, targetId: string, fromId?: string): Promise<boolean> {
    const gen = guard.snapshot()
    if (!targetId || !folders.some((folder) => folder.id === targetId)) {
      notices.showError('Destination mailbox is unavailable.')
      return false
    }
    if (jmapClient) {
      try {
        await jmapClient.moveToMailbox(messageId, targetId)
      } catch (err) {
        if (guard.isCurrent(gen)) notices.showError(err instanceof Error ? err.message : 'Unable to move message.')
        return false
      }
    }
    if (!guard.isCurrent(gen)) return false
    store.moveLocal(messageId, targetId)
    if (fromId) {
      notices.show(moveNotice(targetId), {
        action: {
          label: 'Undo',
          run: () => {
            void moveMessage(messageId, fromId).then((moved) => {
              if (moved) notices.show('Moved back.')
            })
          },
        },
      })
    }
    return true
  }

  function plural(count: number, one: string, many: string): string {
    return `${count} ${count === 1 ? one : many}`
  }

  function errorText(err: unknown, fallback: string): string {
    return err instanceof Error && err.message ? err.message : fallback
  }

  function inCurrentFolder(ids: string[]): string[] {
    if (!folderScoped) return ids
    return ids.filter((id) => store.get(id)?.mailboxIds?.includes(currentFolderId))
  }

  function moveFrom(): string | undefined {
    return folderScoped ? currentFolderId : undefined
  }

  function checkedIds(scope: 'all' | 'folder'): string[] {
    const ids = pickedRows.flatMap((item) => item.row.ids)
    return scope === 'folder' ? inCurrentFolder(ids) : ids
  }

  function openIds(scope: 'all' | 'folder'): string[] {
    if (!selectedMessage) return []
    if (scope === 'all') return [selectedMessage.id]
    const conversation = threadMessages.length > 1 ? threadMessages.map((message) => message.id) : [selectedMessage.id]
    const inFolder = inCurrentFolder(conversation)
    return inFolder.length ? inFolder : [selectedMessage.id]
  }

  function uncheckAll(): void {
    checkAnchor = ''
    checked = new Set()
  }

  function clearChecks(): void {
    uncheckAll()
    selectMode = false
  }

  function chooseFilter(next: MailFilter): void {
    const open = viewRows.find(({ row }) => selectedMessage && row.ids.includes(selectedMessage.id))
    clearChecks()
    if (!open || !passesFilter(open.row, next)) {
      const match = viewRows.find(({ row }) => passesFilter(row, next))?.row.latest
      selectedId = match?.id ?? ''
      if (match && !match.bodyLoaded) void workspace.loadBodies([match.id])
    }
    listedInFilter = new Set()
    mailFilter = next
  }

  function showEverything(): void {
    clearChecks()
    mailFilter = 'all'
  }

  async function leaveSelecting(): Promise<void> {
    const first = document.querySelector<HTMLInputElement>('.message-list .row-check:checked')
    clearChecks()
    await tick()
    if (first?.isConnected && getComputedStyle(first).visibility !== 'hidden') first.focus()
    else document.querySelector<HTMLElement>('.select-button')?.focus()
  }

  function toggleCheck(item: ListRow, event: MouseEvent): void {
    const on = !checked.has(item.id)
    const keys = event.shiftKey && checkAnchor ? rangeIds(listRows.map((entry) => entry.id), checkAnchor, item.id) : [item.id]
    const kept = [...checked].filter((key) => !keys.includes(key))
    checked = new Set(on ? [...kept, ...keys] : kept)
    checkAnchor = checked.size ? item.id : ''
    if (on) void keepRowInView(item.row.latest.id)
  }

  function toggleAll(): void {
    selectMode = true
    checkAnchor = ''
    checked = new Set(everyRowPicked ? [] : listRows.map((item) => item.id))
  }

  async function keepRowInView(id: string): Promise<void> {
    await tick()
    document.querySelector(`.message-row[data-message-id="${CSS.escape(id)}"]`)?.scrollIntoView?.({ block: 'nearest' })
  }

  function openMessageActions(message: MailMessage): MenuAction[] {
    const junk = isJunkView(openIds('folder'))
    return [
      { label: 'Mark as unread', icon: 'unread', run: () => markUnread([message.id]) },
      { label: 'Move to folder', icon: 'move', run: () => openMoveDialog(openIds('folder')) },
      { label: 'Snooze', icon: 'snooze', run: () => openSnooze(openIds('folder')) },
      { label: junk ? 'Not spam' : 'Report spam', icon: junk ? 'inbox' : 'spam', run: () => void reportJunk(openIds('folder'), !junk) },
      ...(jmapClient || isDemoMode ? [{ label: 'Block sender', icon: 'block' as const, run: () => openBlockDialog(message, openIds('folder')) }] : []),
      { label: 'Export EML', icon: 'export', run: () => void exportSelectedEml() },
    ]
  }

  function checkedActions(): Array<MenuAction & { title: string }> {
    const inTrash = inTrashScope(checkedIds('folder'))
    const anyUnread = checkedIds('all').some((id) => store.get(id)?.unread)
    return [
      { title: 'Archive', label: 'Archive selected', icon: 'archive', run: () => void archive(checkedIds('folder')) },
      { title: inTrash ? 'Delete forever' : 'Move to trash', label: inTrash ? 'Delete selected forever' : 'Move selected to trash', icon: 'trash', run: () => void remove(checkedIds('folder')) },
      anyUnread
        ? { title: 'Mark as read', label: 'Mark selected as read', icon: 'read', run: () => void setFlag(checkedIds('all'), '$seen', true) }
        : { title: 'Mark as unread', label: 'Mark selected as unread', icon: 'unread', run: () => markUnread(checkedIds('all')) },
      { title: 'Move to folder', label: 'Move selected to folder', icon: 'move', run: () => openMoveDialog(checkedIds('folder')) },
    ]
  }

  function moreCheckedActions(): MenuAction[] {
    const junk = isJunkView(checkedIds('folder'))
    const allStarred = checkedIds('all').every((id) => store.get(id)?.keywords?.includes('$flagged'))
    return [
      { label: allStarred ? 'Remove star' : 'Star', icon: allStarred ? 'starred' : 'star', run: () => void setFlag(checkedIds('all'), '$flagged', !allStarred) },
      { label: 'Snooze', icon: 'snooze', run: () => openSnooze(checkedIds('folder')) },
      { label: junk ? 'Not spam' : 'Report spam', icon: junk ? 'inbox' : 'spam', run: () => void reportJunk(checkedIds('folder'), !junk) },
    ]
  }

  function openRow(item: ListRow, event?: MouseEvent): void {
    if (event && (selecting || (event.shiftKey && checkAnchor))) {
      toggleCheck(item, event)
      return
    }
    const message = item.row.latest
    selectMessage(message)
    if (message.mailbox === 'drafts') return
    if (message.threadId && jmapClient) void workspace.loadThread(message.threadId)
    const others = item.row.ids.filter((id) => id !== message.id && store.get(id)?.unread)
    if (others.length) void actions.setKeyword(others, '$seen', true)
  }

  function leaveMessage(ids: string[], openId: string): void {
    if (!openId || !ids.includes(openId)) return
    messageOpen = false
    void returnToList()
  }

  function settleMove(result: MoveResult, title: string): void {
    clearChecks()
    void returnToList()
    if (result.failed.length) notices.showError(`${plural(result.failed.length, 'message', 'messages')} could not be moved.`)
    if (!result.moved.length) return
    notices.show(title, {
      action: {
        label: 'Undo',
        run: () => {
          void undoMove(result)
        },
      },
    })
  }

  async function undoMove(result: MoveResult): Promise<void> {
    const gen = guard.snapshot()
    try {
      const back = await actions.undoMove(result)
      if (!guard.isCurrent(gen)) return
      if (back.failed.length) notices.showError(`${plural(back.failed.length, 'message', 'messages')} could not be moved back.`)
      else if (back.moved.length) notices.show('Moved back.')
    } catch (err) {
      if (guard.isCurrent(gen)) notices.showError(errorText(err, 'Unable to move messages back.'))
    }
  }

  async function moveTo(ids: string[], target: string | (() => Promise<string>)): Promise<void> {
    if (!ids.length) return
    const openId = selectedMessage?.id ?? ''
    const gen = guard.snapshot()
    try {
      const targetId = typeof target === 'string' ? target : await target()
      if (!targetId || !folders.some((folder) => folder.id === targetId)) {
        notices.showError('Destination mailbox is unavailable.')
        return
      }
      const result = await actions.move(ids, targetId, moveFrom())
      if (!guard.isCurrent(gen)) return
      leaveMessage(result.moved, openId)
      settleMove(result, moveNotice(targetId))
    } catch (err) {
      if (guard.isCurrent(gen)) notices.showError(errorText(err, 'Unable to move messages.'))
    }
  }

  function archive(ids: string[]): Promise<void> {
    return moveTo(ids, () => actions.roleFolder('archive'))
  }

  function remove(ids: string[]): Promise<void> | void {
    if (!ids.length) return
    if (inTrashScope(ids)) {
      mailDialog = { kind: 'forever', ids, busy: false }
      return
    }
    return moveTo(ids, store.ids.trash)
  }

  async function deleteForever(): Promise<void> {
    const current = mailDialog
    if (current?.kind !== 'forever') return
    const openId = selectedMessage?.id ?? ''
    current.busy = true
    const gen = guard.snapshot()
    try {
      const result = await actions.destroyForever(current.ids)
      if (!guard.isCurrent(gen)) return
      mailDialog = null
      clearChecks()
      leaveMessage(result.destroyed, openId)
      void returnToList()
      if (result.failed.length) notices.showError(`${plural(result.failed.length, 'message', 'messages')} could not be deleted.`)
      else notices.show(result.destroyed.length === 1 ? 'Deleted forever.' : `${result.destroyed.length} messages deleted forever.`)
    } catch (err) {
      if (!guard.isCurrent(gen)) return
      current.busy = false
      notices.showError(errorText(err, 'Unable to delete messages.'))
    }
  }

  async function reportJunk(ids: string[], toJunk: boolean): Promise<void> {
    if (!ids.length) return
    const openId = selectedMessage?.id ?? ''
    const gen = guard.snapshot()
    try {
      const result = await actions.junk(ids, toJunk)
      if (!guard.isCurrent(gen)) return
      leaveMessage(result.moved, openId)
      settleMove(result, toJunk ? 'Reported as spam' : 'Moved to Inbox')
    } catch (err) {
      if (guard.isCurrent(gen)) notices.showError(errorText(err, 'Unable to move messages.'))
    }
  }

  async function setFlag(ids: string[], keyword: '$seen' | '$flagged', on: boolean): Promise<void> {
    if (!ids.length) return
    const gen = guard.snapshot()
    try {
      const failed = await actions.setKeyword(ids, keyword, on)
      if (!guard.isCurrent(gen)) return
      if (failed.length) notices.showError(`${plural(failed.length, 'message', 'messages')} could not be changed.`)
    } catch (err) {
      if (guard.isCurrent(gen)) notices.showError(errorText(err, 'Unable to change messages.'))
    }
  }

  function markUnread(ids: string[]): void {
    const openId = selectedMessage?.id ?? ''
    void setFlag(ids, '$seen', false)
    leaveMessage(ids, openId)
  }

  function allIn(ids: string[], box: string | undefined): boolean {
    if (!box || !ids.length) return false
    return ids.every((id) => Boolean(store.get(id)?.mailboxIds?.includes(box)))
  }

  function inTrashScope(ids: string[]): boolean {
    return folderScoped ? Boolean(store.ids.trash) && currentFolderId === store.ids.trash : allIn(ids, store.ids.trash)
  }

  function isJunkView(ids: string[]): boolean {
    return folderScoped ? Boolean(store.ids.junk) && currentFolderId === store.ids.junk : allIn(ids, store.ids.junk)
  }

  function snoozeLabel(at: Date): string {
    return at.toLocaleString(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' })
  }

  function openSnooze(ids: string[]): void {
    if (!ids.length) return
    const from = folderScoped ? currentFolderId : (store.get(ids[0])?.mailboxIds?.[0] ?? '')
    mailDialog = { kind: 'snooze', ids, from, at: '', error: '', busy: false }
  }

  async function snoozeUntil(at: Date): Promise<void> {
    const current = mailDialog
    if (current?.kind !== 'snooze') return
    const openId = selectedMessage?.id ?? ''
    if (Number.isNaN(at.getTime())) {
      current.error = 'Pick a date and time.'
      return
    }
    current.busy = true
    const gen = guard.snapshot()
    try {
      const result = await actions.snooze(current.ids, at, current.from)
      if (!guard.isCurrent(gen)) return
      mailDialog = null
      leaveMessage(result.moved, openId)
      settleMove(result, `Snoozed until ${snoozeLabel(at)}`)
      wakeTimer.arm()
    } catch (err) {
      if (!guard.isCurrent(gen)) return
      current.busy = false
      current.error = errorText(err, 'Unable to snooze.')
    }
  }

  function openMoveDialog(ids: string[]): void {
    if (ids.length) mailDialog = { kind: 'move', ids }
  }

  function identityFor(from: string): MailIdentity | undefined {
    const wanted = from.trim().toLowerCase()
    return identities.find((item) => item.email.toLowerCase() === wanted)
  }

  function primaryIdentityId(): string {
    const primary = accountAddress.toLowerCase()
    return (identities.find((item) => item.email.toLowerCase() === primary) ?? identities[0])?.id ?? ''
  }

  function chooseIdentity(id: string): void {
    const identity = identities.find((item) => item.id === id)
    if (!identity) return
    identityId = id
    nameDraft = identity.name
    signatureDraft = identity.textSignature
    identityError = ''
  }

  function ruleFolders(): Array<{ id: string; name: string }> {
    return folders.filter((folder) => folder.role !== 'drafts' && folder.role !== 'sent' && folder.role !== 'snoozed').map((folder) => ({ id: folder.id, name: folderLabel(folder) }))
  }

  async function toggleAlerts(): Promise<void> {
    alertNote = ''
    if (preferences.notifications) {
      updatePreferences({ notifications: false })
      return
    }
    const permission = await notifier.enable()
    if (permission === 'granted') updatePreferences({ notifications: true })
    else if (permission === 'denied') alertNote = 'Alerts are blocked in your browser settings for this site.'
    else if (permission === 'unsupported') alertNote = 'This browser cannot show alerts.'
  }

  function openBlockDialog(message: MailMessage, ids: string[]): void {
    const email = message.from.email.trim().toLowerCase()
    const at = email.lastIndexOf('@')
    const own = new Set([accountAddress, ...identities.map((item) => item.email)].map((item) => item.slice(item.lastIndexOf('@') + 1).toLowerCase()))
    const domain = at > 0 && !own.has(email.slice(at + 1)) ? email.slice(at + 1) : ''
    const client = jmapClient
    mailDialog = { kind: 'block', email, domain, choice: 'address', ids, foreign: null, blocked: [], checked: !client, error: '', busy: false }
    const dialog = mailDialog
    if (!client) return
    const gen = guard.snapshot()
    void client
      .getServerSettings()
      .then((snapshot) => {
        if (!guard.isCurrent(gen) || mailDialog !== dialog || dialog.kind !== 'block') return
        dialog.foreign = snapshot.foreignScript
        dialog.blocked = snapshot.blocked.map((item) => item.address.toLowerCase())
        dialog.checked = true
      })
      .catch(() => {
        if (guard.isCurrent(gen) && mailDialog === dialog && dialog.kind === 'block') dialog.error = 'Could not check your filters. Close this and try again.'
      })
  }

  async function blockSender(): Promise<void> {
    const current = mailDialog
    if (current?.kind !== 'block' || current.busy || !current.checked) return
    let entry: string
    try {
      entry = cleanBlockEntry(current.choice === 'domain' ? `@${current.domain}` : current.email)
    } catch (err) {
      current.error = err instanceof Error ? err.message : 'Could not block.'
      return
    }
    if (current.blocked.includes(entry)) {
      current.error = 'That sender is already blocked.'
      return
    }
    if (current.blocked.length >= MAX_BLOCKED_SENDERS) {
      current.error = `You can block up to ${MAX_BLOCKED_SENDERS} senders.`
      return
    }
    const client = jmapClient
    if (!client) {
      mailDialog = null
      return
    }
    const gen = guard.snapshot()
    current.busy = true
    try {
      await client.blockSender(entry)
    } catch (err) {
      if (guard.isCurrent(gen) && mailDialog === current) {
        current.error = err instanceof Error ? err.message : 'Could not block.'
        current.busy = false
      }
      return
    }
    if (!guard.isCurrent(gen)) return
    mailDialog = null
    notices.show(blockedNotice(entry))
    if (current.ids.length && !isJunkView(current.ids)) await reportJunk(current.ids, true)
  }

  function moveTargets(): MailFolder[] {
    return folders.filter((folder) => folder.id !== currentFolderId && folder.role !== 'drafts' && folder.role !== 'sent' && folder.role !== 'snoozed' && folder.role !== 'junk')
  }

  function openFolderDialog(mode: 'create' | 'rename', folder?: MailFolder): void {
    mailDialog = { kind: 'folder', mode, folderId: folder?.id ?? '', name: folder?.name ?? '', error: '', busy: false }
  }

  async function saveFolder(event: SubmitEvent): Promise<void> {
    event.preventDefault()
    const current = mailDialog
    if (current?.kind !== 'folder' || current.busy) return
    current.busy = true
    current.error = ''
    const gen = guard.snapshot()
    try {
      if (current.mode === 'create') {
        const id = await actions.createFolder(current.name.trim())
        if (!guard.isCurrent(gen)) return
        mailDialog = null
        if (folders.some((folder) => folder.id === id)) openMailFolder(id)
      } else {
        await actions.renameFolder(current.folderId, current.name.trim())
        if (!guard.isCurrent(gen)) return
        mailDialog = null
      }
    } catch (err) {
      if (!guard.isCurrent(gen)) return
      current.busy = false
      current.error = errorText(err, 'The folder could not be saved.')
    }
  }

  function openDeleteFolder(folder: MailFolder): void {
    try {
      const plan = actions.folderDeletePlan(folder.id)
      if (plan.subfolders) {
        notices.showError('Delete or move its subfolders first.')
        return
      }
      mailDialog = { kind: 'deleteFolder', folderId: folder.id, name: folder.name, messages: plan.messages, error: '', busy: false }
    } catch (err) {
      notices.showError(errorText(err, 'The folder could not be deleted.'))
    }
  }

  async function confirmDeleteFolder(): Promise<void> {
    const current = mailDialog
    if (current?.kind !== 'deleteFolder' || current.busy) return
    current.busy = true
    current.error = ''
    const gen = guard.snapshot()
    try {
      await actions.deleteFolder(current.folderId, current.messages)
      if (!guard.isCurrent(gen)) return
      mailDialog = null
      if (activeFolderId === current.folderId) openMailFolder(store.ids.inbox)
      notices.show('Folder deleted.')
    } catch (err) {
      if (!guard.isCurrent(gen)) return
      current.busy = false
      current.error = errorText(err, 'The folder could not be deleted.')
    }
  }

  function replyAllTo(message: MailMessage): void {
    const recipients = replyAllRecipients(message, [...ownAddresses()])
    if (!recipients.to.length && !recipients.cc.length) {
      void replyTo(message)
      return
    }
    void replyTo(message, { to: recipients.to, cc: recipients.cc })
    if (recipients.dropped) notices.showError(`Reply all is limited to 50 recipients. ${plural(recipients.dropped, 'address was', 'addresses were')} left out.`)
  }

  async function forward(selected: MailMessage): Promise<void> {
    const message = await withText(selected)
    if (!message) return
    const files = (message.decryptedAttachments ?? []).flatMap((file) => {
      const bytes = decryptedFiles.get(file.id)
      return bytes ? [{ name: file.name, type: file.type, bytes }] : []
    })
    drafts.openForward(message, replyFrom(message), files)
  }

  function rowIndex(): number {
    if (!selectedMessage) return -1
    return listRows.findIndex((item) => item.row.ids.includes(selectedMessage.id))
  }

  function stepRow(delta: number): void {
    if (!listRows.length) return
    const index = rowIndex()
    const next = listRows[Math.min(listRows.length - 1, Math.max(0, index < 0 ? 0 : index + delta))]
    selectedId = next.row.latest.id
    void focusSelectedRow()
  }

  function runShortcut(shortcut: Shortcut): void {
    const message = selectedMessage
    const listed = isMailView(activeView)
    if (shortcut === 'compose') return openCompose()
    if (shortcut === 'search') return void searchInputEl?.focus()
    if (shortcut === 'help') {
      mailDialog = { kind: 'help' }
      return
    }
    if (!listed) return
    if (shortcut === 'next') return stepRow(1)
    if (shortcut === 'previous') return stepRow(-1)
    const current = listRows[rowIndex()]
    if (shortcut === 'select') {
      if (current) toggleCheck(current, new MouseEvent('click'))
      return
    }
    if (shortcut === 'open') {
      if (current && !selecting) openRow(current)
      return
    }
    if (selecting && !pickedRows.length) return
    const folderIds = selecting ? checkedIds('folder') : openIds('folder')
    const allIds = selecting ? checkedIds('all') : openIds('all')
    if (shortcut === 'archive') return void archive(folderIds)
    if (shortcut === 'delete') return void remove(folderIds)
    if (shortcut === 'spam') return void reportJunk(folderIds, !isJunkView(folderIds))
    if (shortcut === 'star') {
      const on = !allIds.every((id) => store.get(id)?.keywords?.includes('$flagged'))
      return void setFlag(allIds, '$flagged', on)
    }
    if (shortcut === 'toggleRead') {
      const unread = allIds.some((id) => store.get(id)?.unread)
      if (unread) return void setFlag(allIds, '$seen', true)
      return markUnread(allIds)
    }
    if (selecting || !message || message.mailbox === 'drafts') return
    if (shortcut === 'reply') return void replyTo(message)
    if (shortcut === 'replyAll') return replyAllTo(message)
    if (shortcut === 'forward') return void forward(message)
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
        notices.showError(err instanceof Error ? err.message : 'Unable to turn off this alias.')
        return
      }
    }
    if (!guard.isCurrent(gen)) return
    aliases = aliases.map((item) => (item.id === aliasId ? { ...item, active: false } : item))
    notices.show(`${existing.address} is turned off.`)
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
        notices.show(`Created ${created.address}.`)
      } catch (err) {
        if (!guard.isCurrent(gen)) return
        notices.showError(err instanceof Error ? err.message : 'Unable to create alias.')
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
    notices.show(`Created preview alias ${created.address}.`)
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
        notices.showError(err instanceof Error ? err.message : 'Unable to create app password.')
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
        notices.showError(err instanceof Error ? err.message : 'Unable to revoke app password.')
        return
      }
    }
    if (!guard.isCurrent(gen)) return
    appPasswords = appPasswords.filter((p) => p.id !== id)
    notices.show('App password revoked.')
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

  async function createKey(passphrase: string): Promise<boolean> {
    const gen = guard.snapshot()
    const account = isDemoMode ? DEMO_ACCOUNT_ADDRESS : accountAddress
    if (!account) {
      notices.showError(MAILBOX_NOT_READY_MESSAGE)
      return false
    }
    try {
      const pair = await generateLocalKeyPair('Sesame Mail', account, passphrase)
      const unlocked = await unlockPrivateKey(pair.privateKeyArmored, passphrase)
      if (!guard.isCurrent(gen)) return false
      downloadFile(pair.privateKeyArmored, 'sesame-mail-private-key.asc', 'application/pgp-keys')
      const api = accountApi
      if (api) {
        await keySession.stageSwitch(unlocked)
        if (!guard.isCurrent(gen)) return false
        await api.registerPublicKey(pair.publicKeyArmored)
        if (!guard.isCurrent(gen)) return false
        keyFingerprint = formatFingerprint(pair.fingerprint)
        keyPublished = true
        await openKeys.clear()
        await keepLockedKey(account, pair.privateKeyArmored, passphrase, gen)
        if (!guard.isCurrent(gen)) return false
        const result = await activateKey(unlocked, account)
        if (!guard.isCurrent(gen)) return false
        const backedUp = await saveKeyBackup(account, pair.privateKeyArmored, passphrase)
        if (!guard.isCurrent(gen)) return false
        replacingKey = false
        if (result === 'failed') {
          await keySession.lock()
          await keySession.stageSwitch(unlocked)
          if (guard.isCurrent(gen)) notices.showError(backedUp ? NEW_KEY_NOT_UNLOCKED_MESSAGE : `${NEW_KEY_NOT_UNLOCKED_MESSAGE} It isn't saved for other devices yet.`)
          return true
        }
        if (result === 'open') {
          keepOpenKey(unlocked, account)
          if (backedUp) notices.show('Your key is ready. Keep the downloaded file somewhere safe.')
          else notices.showError(BACKUP_NOT_SAVED_MESSAGE)
        }
      } else {
        keyFingerprint = formatFingerprint(pair.fingerprint)
        replacingKey = false
        void activateKey(unlocked, account)
        notices.show('Your key is ready. This preview does not publish it.')
      }
      return true
    } catch (err) {
      if (!guard.isCurrent(gen)) return false
      notices.showError(err instanceof Error ? err.message : 'Your key could not be made. Try again.')
      return false
    }
  }

  function keyAccount(): string {
    return isDemoMode ? DEMO_ACCOUNT_ADDRESS : accountAddress
  }

  async function refreshDeviceKey(): Promise<void> {
    const account = keyAccount()
    const gen = guard.snapshot()
    const stored = preferenceStorage ? await hasDeviceKey(preferenceStorage, account) : false
    if (guard.isCurrent(gen) && account === keyAccount()) deviceKeyStored = stored
  }

  async function chooseKeySource(file: boolean): Promise<void> {
    useKeyFile = file
    await tick()
    unlockForm?.focus()
  }

  const BACKUP_NOT_SAVED_MESSAGE = "Your key works here, but it isn't saved for other devices yet. Turn that on in Settings under Encryption."

  function showBackup(backup: SealedKeyBackup): void {
    sealedBackup = backup
    keyBackup = backupMatches(backup, keyFingerprint) ? 'saved' : 'missing'
  }

  async function loadKeyBackup(): Promise<void> {
    const api = accountApi
    if (!api) return
    const gen = guard.snapshot()
    keyBackup = 'loading'
    try {
      const backup = await api.getKeyBackup()
      if (guard.isCurrent(gen) && keyBackup === 'loading') showBackup(backup)
    } catch {
      if (guard.isCurrent(gen) && keyBackup === 'loading') keyBackup = 'failed'
    }
  }

  async function saveKeyBackup(account: string, lockedKey: string, passphrase: string): Promise<boolean> {
    const api = accountApi
    if (!api) return false
    const gen = guard.snapshot()
    const fingerprint = normalizeFingerprint(keyFingerprint)
    keyBackup = 'missing'
    try {
      const sealed = await sealKeyBackup(lockedKey, account, fingerprint, passphrase)
      if (!guard.isCurrent(gen)) return false
      const { version } = await api.getKeyBackup()
      if (!guard.isCurrent(gen)) return false
      const saved = await api.putKeyBackup(version, fingerprint, sealed)
      if (!guard.isCurrent(gen)) return false
      showBackup(saved)
      return backupMatches(saved, fingerprint)
    } catch {
      return false
    }
  }

  async function turnBackupOn(passphrase: string): Promise<boolean> {
    const key = unlockedPrivateKey
    const account = keyAccount()
    const gen = guard.snapshot()
    if (!key) {
      notices.showError('Unlock your mail first.')
      return false
    }
    const locked = await lockWithPassphrase(key, passphrase).catch(() => '')
    if (!guard.isCurrent(gen)) return false
    if (!locked || keySession.key !== key || !(await saveKeyBackup(account, locked, passphrase))) {
      if (guard.isCurrent(gen)) notices.showError("That didn't save. Try again.")
      return false
    }
    await keepLockedKey(account, locked, passphrase, gen)
    if (!guard.isCurrent(gen)) return false
    addingBackup = false
    notices.show('Saved. This passphrase now opens your mail on any device. Your downloaded key file keeps its old one.')
    return true
  }

  async function turnBackupOff(): Promise<void> {
    const api = accountApi
    if (!api || !sealedBackup || changingBackup) return
    const gen = guard.snapshot()
    changingBackup = true
    try {
      const removed = await api.removeKeyBackup(sealedBackup.version)
      if (!guard.isCurrent(gen)) return
      showBackup(removed)
      confirmBackupOff = false
      notices.show('Removed from your account.')
    } catch {
      if (!guard.isCurrent(gen)) return
      notices.showError("That didn't work. Try again.")
      void loadKeyBackup()
    } finally {
      if (guard.isCurrent(gen)) changingBackup = false
    }
  }

  function keepOpenKey(key: OpenPGP.PrivateKey, account: string): void {
    if (isDemoMode || keySession.key !== key) return
    void openKeys.save(account, key.getFingerprint(), exportOpenKey(key), keepsKeyIn())
  }

  async function keepLockedKey(account: string, armored: string, passphrase: string, gen: number): Promise<void> {
    if (!preferenceStorage) return
    const saved = await saveDeviceKey(preferenceStorage, account, armored, passphrase).catch(() => false)
    if (!guard.isCurrent(gen)) {
      if (accountAddress !== account) await forgetDeviceKey(preferenceStorage, account)
      return
    }
    deviceKeyStored = saved
  }

  const KEPT_KEY_CHANGED_MESSAGE = 'The kept key changed.'

  async function reopenKey(account: string): Promise<void> {
    if (!keyPublished) {
      void openKeys.clear()
      return
    }
    const gen = guard.snapshot()
    const token = openKeys.token
    const untouched = (): boolean => guard.isCurrent(gen) && token === openKeys.token && keySession.phase === 'locked'
    reopeningKey = true
    try {
      const armored = await openKeys.load(account, keyFingerprint, keepsKeyIn())
      if (!armored || !untouched()) return
      const key = await importOpenKey(armored)
      if (!untouched()) return
      if (normalizeFingerprint(key.getFingerprint()) !== normalizeFingerprint(keyFingerprint)) throw new Error(KEPT_KEY_CHANGED_MESSAGE)
      await keySession.activate(key, { account })
    } catch (err) {
      if (guard.isCurrent(gen) && token === openKeys.token && err instanceof Error && [KEPT_KEY_CHANGED_MESSAGE, KEY_NOT_PUBLISHED_MESSAGE].includes(err.message)) void openKeys.clear()
    } finally {
      if (guard.isCurrent(gen)) reopeningKey = false
    }
  }

  function locksOnClose(): boolean {
    return preferences.lockOnClose || (preferenceStorage !== null && loadPreferences(preferenceStorage).lockOnClose)
  }

  function keepsKeyIn(): KeepKey {
    return locksOnClose() ? 'tab' : 'browser'
  }

  function setLockOnClose(on: boolean): void {
    updatePreferences({ lockOnClose: on })
    void openKeys.clear()
    if (unlockedPrivateKey) keepOpenKey(unlockedPrivateKey, keyAccount())
  }

  function unlockProblem(err: unknown): string {
    const message = err instanceof Error ? err.message : ''
    if (/incorrect key passphrase/i.test(message)) return 'Wrong passphrase.'
    if (/passphrase-protected/i.test(message)) return "This key file has no passphrase, so Sesame can't use it. Choose the file you downloaded from Sesame."
    if (/misformed|armor|packet|parsing|openpgp/i.test(message)) return 'This key file is damaged. Try another copy.'
    return message || "Your key couldn't be unlocked. Try again."
  }

  const ACCOUNT_KEY_UNCHECKED_MESSAGE = "That passphrase doesn't open the key in this browser, and we couldn't check your account. Try again later."
  const KEY_REPLACED_MESSAGE = 'Your key was replaced on another device. Enter the passphrase you chose there.'

  async function isPublishedKey(armored: string, passphrase: string): Promise<boolean> {
    const key = await unlockPrivateKey(armored, passphrase)
    return !keyFingerprint || normalizeFingerprint(key.getFingerprint()) === normalizeFingerprint(keyFingerprint)
  }

  async function unlockKey(armored: string | null, passphrase: string): Promise<string> {
    const gen = guard.snapshot()
    const account = keyAccount()
    try {
      let locked = armored
      let keepLocked = armored !== null
      if (locked === null) {
        const onDevice = preferenceStorage ? await openDeviceKey(preferenceStorage, account, passphrase) : null
        if (!guard.isCurrent(gen)) return ''
        const replaced = onDevice !== null && !(await isPublishedKey(onDevice, passphrase))
        if (!guard.isCurrent(gen)) return ''
        const backup = keyBackup === 'saved' ? sealedBackup?.sealed : null
        const inAccount = backup && (onDevice === null || replaced) ? await openKeyBackup(backup, account, keyFingerprint, passphrase) : null
        if (!guard.isCurrent(gen)) return ''
        if (backup && replaced && !inAccount) return KEY_REPLACED_MESSAGE
        locked = inAccount ?? onDevice
        keepLocked = inAccount !== null
        if (!locked) return keyBackup === 'failed' ? ACCOUNT_KEY_UNCHECKED_MESSAGE : 'Wrong passphrase.'
      }
      const unlocked = await unlockPrivateKey(locked, passphrase)
      if (!guard.isCurrent(gen)) return ''
      if ((await keySession.activate(unlocked, { account })) !== 'open' || !guard.isCurrent(gen)) return ''
      keepOpenKey(unlocked, account)
      if (keepLocked) await keepLockedKey(account, locked, passphrase, gen)
      if (!guard.isCurrent(gen)) return ''
      useKeyFile = false
      if (armored !== null && keyBackup === 'missing') notices.show('To skip the key file next time, turn on Open on other devices in Settings under Encryption.')
      return ''
    } catch (err) {
      return guard.isCurrent(gen) ? unlockProblem(err) : ''
    }
  }

  function ownAddresses(): Set<string> {
    return new Set([accountAddress, ...fromOptions].filter(Boolean).map((item) => item.toLowerCase()))
  }

  async function downloadArmor(message: MailMessage): Promise<{ context: E2eeContext; armored: string } | null> {
    const context = e2eeContext
    if (!context) {
      notices.showError('Unlock your mail first.')
      return null
    }
    const armored = message.pgpArmor ?? (message.pgpBlobId && jmapClient ? await jmapClient.downloadEncrypted(message.pgpBlobId) : null)
    if (e2eeContext?.gen !== context.gen) return null
    if (!armored) {
      notices.showError('The encrypted message could not be downloaded.')
      return null
    }
    return { context, armored }
  }

  async function openEncrypted(message: MailMessage): Promise<{ opened: OpenedMessage; body: MimeBody; sentCopy: boolean } | null> {
    const found = await downloadArmor(message)
    if (!found) return null
    const { context, armored } = found
    return readEncryptedMessage(context, armored, message.from.email, ownAddresses(), () => e2eeContext?.gen === context.gen)
  }

  const openedPreviews = new SvelteMap<string, OpenedPreview>()
  const previewReader = new PreviewReader<MailMessage>(readPreview, (id, preview) => openedPreviews.set(id, preview))
  let shownMessages = $state.raw<MailMessage[]>([])

  async function readPreview(message: MailMessage): Promise<{ text: string; subject?: string } | null> {
    const key = e2eeContext?.ownKey
    if (!key) return null
    const armored = message.pgpArmor ?? (message.pgpBlobId && jmapClient ? await jmapClient.downloadPreview(message.pgpBlobId, PREVIEW_MAX_BYTES) : null)
    if (!armored || e2eeContext?.ownKey !== key) return null
    try {
      const body = parseMime((await decryptBytes(armored, key)).data)
      return { text: previewText(body), subject: revealSubject({ subject: message.subject }, body.protectedSubject).subject }
    } catch {
      return null
    }
  }

  function previewOf(message: MailMessage): { subject: string; preview: string } {
    const opened = message.security.decrypted ? undefined : openedPreviews.get(message.id)
    if (!opened || opened.source !== previewSource(message)) return message
    return { subject: opened.subject ?? message.subject, preview: opened.text || message.preview }
  }

  $effect(() => {
    const messages = shownMessages.filter((message) => message.id !== selectedMessage?.id)
    if (e2eeContext && pinState !== 'loading') untrack(() => previewReader.want(messages))
  })

  function openingProblem(err: unknown): string {
    const reason = err instanceof Error ? err.message : ''
    if (/no decryption key packets|session key decryption failed/i.test(reason)) return "This message was locked with a different key, so it can't open."
    if (/modification detected/i.test(reason)) return "This message was changed or damaged, so it wasn't opened."
    return "This message couldn't be opened."
  }

  async function decryptSelectedMessage(): Promise<void> {
    const message = selectedMessage
    if (!message || !(message.pgpArmor || message.pgpBlobId)) return
    const gen = guard.snapshot()
    const keyGen = e2eeContext?.gen
    const targetId = message.id
    openingMessage = targetId
    openProblem = ''
    try {
      const read = await openEncrypted(message)
      if (!read || !guard.isCurrent(gen) || e2eeContext?.gen !== keyGen) return
      const current = store.get(targetId)
      if (!current || !sameEncryptedSource(current, message)) return
      const { opened, body, sentCopy } = read
      decryptedFiles.dropPrefix(`${targetId}:`)
      const files = body.attachments.map((att, index) => {
        const id = `${targetId}:${index}`
        decryptedFiles.set(id, att.bytes)
        return { id, name: att.name, type: att.type, size: att.bytes.byteLength, ...(att.contentId ? { contentId: att.contentId } : {}) }
      })
      store.patch(targetId, (item) =>
        sameEncryptedSource(item, message)
          ? {
              ...revealSubject(item, body.protectedSubject),
              bodyLoaded: true,
              textBody: body.text,
              htmlBody: body.html || undefined,
              preview: previewText(body),
              decryptedAttachments: files.length ? files : undefined,
              security: {
                encrypted: true,
                decrypted: true,
                signed: opened.signed,
                verified: opened.verified,
                keyFingerprint: opened.fingerprint ? formatFingerprint(opened.fingerprint) : undefined,
                keyChanged: opened.sender?.status === 'changed',
                sentCopy,
              },
            }
          : item,
      )
    } catch (err) {
      if (!guard.isCurrent(gen) || selectedId !== targetId) return
      openProblem = openingProblem(err)
    } finally {
      if (openingMessage === targetId) openingMessage = ''
    }
  }

  const messageLocked = $derived(Boolean(selectedMessage && (selectedMessage.pgpArmor || selectedMessage.pgpBlobId) && !selectedMessage.security.decrypted))

  $effect(() => {
    const message = selectedMessage
    const context = e2eeContext
    if (!message || !context || !messageLocked || activeView === 'settings' || pinState === 'loading') return
    const attempt = `${context.gen}:${message.id}`
    if (attempt === openedAttempt) return
    openedAttempt = attempt
    untrack(() => void decryptSelectedMessage())
  })

  async function openSealedDraft(message: MailMessage): Promise<void> {
    const gen = guard.snapshot()
    const keyGen = e2eeContext?.gen
    try {
      const found = await downloadArmor(message)
      if (!found || !guard.isCurrent(gen)) return
      const { context, armored } = found
      const result = await openSealedDraftMessage(context, armored, () => e2eeContext?.gen === context.gen, ownAddresses())
      if (!result || !guard.isCurrent(gen) || e2eeContext?.gen !== keyGen) return
      if (result.kind === 'draft') {
        drafts.openSealed(message, result.draft)
        return
      }
      if (result.kind === 'own-message') {
        showMessage(message)
        notices.show("This message can't be edited. Copy its text into a new message to send it again.")
        return
      }
      notices.showError("This draft isn't signed by your key, so it wasn't opened.")
    } catch {
      if (guard.isCurrent(gen)) notices.showError('This draft could not be decrypted with your key.')
    }
  }

  function saveDecryptedFile(id: string, name: string, type: string): void {
    const data = decryptedFiles.get(id)
    if (!data) return
    const url = URL.createObjectURL(new Blob([data as BlobPart], { type: type || 'application/octet-stream' }))
    const link = document.createElement('a')
    link.href = url
    link.download = name
    link.click()
    window.setTimeout(() => URL.revokeObjectURL(url), 1000)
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
    identities = identities.map((item) => (item.id === identityId ? { ...item, name: clean.name, textSignature: clean.textSignature } : item))
    if (!jmapClient || identityId === primaryIdentityId()) {
      displayName = clean.name
      signature = clean.textSignature
    }
    nameDraft = clean.name
    signatureDraft = clean.textSignature
    notices.show('Name and signature saved.')
  }

  async function copyAppPassword(): Promise<void> {
    if (!newAppPasswordSecret) return
    const gen = guard.snapshot()
    try {
      await navigator.clipboard.writeText(newAppPasswordSecret)
      if (guard.isCurrent(gen)) notices.show('App password copied.')
    } catch {
      if (guard.isCurrent(gen)) notices.showError('Copy failed. Select the password and copy it by hand.')
    }
  }

  function encryptedArmor(list: MailMessage[]): ReturnType<typeof collectEncryptedArmor> {
    const client = jmapClient
    return collectEncryptedArmor(list, (blobId) => (client ? client.downloadEncrypted(blobId) : Promise.resolve(null)))
  }

  async function exportSelectedEml(): Promise<void> {
    const gen = guard.snapshot()
    const message = selectedMessage && (await withText(selectedMessage))
    if (!message || !guard.isCurrent(gen)) return
    const { armor, missing } = await encryptedArmor([message])
    if (!guard.isCurrent(gen)) return
    if (missing.size) {
      notices.showError("Couldn't download the encrypted message.")
      return
    }
    downloadFile(exportMessageToEml(message, armor), safeExportFilename(message.subject, 'eml'), 'message/rfc822')
  }

  async function exportAllMbox(): Promise<void> {
    const gen = guard.snapshot()
    if (jmapClient) {
      notices.show('Getting all your mail ready to export.')
      await workspace.loadEverything()
      if (!guard.isCurrent(gen)) return
    }
    const list = store.list()
    const { armor, missing } = await encryptedArmor(list)
    if (!guard.isCurrent(gen)) return
    downloadFile(exportMessagesToMbox(list.filter((item) => !missing.has(item.id)), armor), 'sesame-mail.mbox', 'application/mbox')
    if (missing.size) notices.showError(leftOutMessage(missing.size))
  }

  let finishingCopies = false

  function tidySent(client: JmapClient): void {
    void client.cleanupBccCopies().catch(() => undefined)
    if (finishingCopies) return
    finishingCopies = true
    const gen = guard.snapshot()
    void client
      .finishSentCopies({
        mailboxes: { drafts: store.ids.drafts, sent: store.ids.sent, trash: store.ids.trash },
        sealer: async () => {
          const result = await keySession.sealKey(accountAddress)
          if (result.state !== 'ready') return null
          return {
            fingerprint: result.key.publicKey.getFingerprint(),
            seal: async (message) => (guard.isCurrent(gen) ? sealStoredMessage(result.key, message) : null),
          }
        },
        isOpen: (emailId) => drafts.visible.some((draft) => draft.serverId === emailId),
      })
      .then((finished) => (finished && guard.isCurrent(gen) ? refreshLiveMessages(true) : undefined))
      .catch(() => undefined)
      .finally(() => (finishingCopies = false))
  }

  async function refreshLiveMessages(quiet = false): Promise<void> {
    if (!jmapClient) return
    const client = jmapClient
    const gen = guard.snapshot()
    try {
      await workspace.refresh()
      if (!guard.isCurrent(gen)) return
      tidySent(client)
    } catch (err) {
      if (!guard.isCurrent(gen) || quiet || sessionExpired) return
      notices.showError(err instanceof Error ? err.message : 'Unable to refresh mailbox.')
    }
    await loadScheduled()
  }

  let refreshing = $state(false)

  async function refreshByHand(): Promise<void> {
    if (refreshing) return
    refreshing = true
    try {
      await refreshLiveMessages()
    } finally {
      refreshing = false
    }
  }

  async function loadScheduled(): Promise<void> {
    if (!jmapClient || !sendCaps.futureRelease || sessionExpired) return
    const client = jmapClient
    const gen = guard.snapshot()
    const seq = ++scheduledLoadSeq
    try {
      const list = await client.scheduledSends()
      if (guard.isCurrent(gen) && seq === scheduledLoadSeq) scheduled = list.filter((item) => !cancelingScheduled.includes(item.submissionId))
    } catch {
      if (guard.isCurrent(gen) && activeView === 'scheduled') notices.showError('Scheduled mail could not be loaded.')
    }
  }

  async function cancelScheduled(item: ScheduledSend): Promise<void> {
    if (cancelingScheduled.includes(item.submissionId)) return
    if (!jmapClient) {
      scheduled = scheduled.filter((entry) => entry.submissionId !== item.submissionId)
      notices.show('Moved to Drafts.')
      return
    }
    const client = jmapClient
    const gen = guard.snapshot()
    cancelingScheduled = [...cancelingScheduled, item.submissionId]
    try {
      const outcome = await client.cancelGroup({
        submissionIds: item.submissionIds,
        mainSubmissionId: item.mainSubmissionId,
        emailId: item.emailId,
        copyEmailIds: item.copyEmailIds,
        copyOf: item.copyOf,
        draftsMailboxId: store.ids.drafts,
        sentMailboxId: store.ids.sent,
        trashMailboxId: store.ids.trash,
      })
      if (!guard.isCurrent(gen)) return
      scheduled = scheduled.filter((entry) => entry.submissionId !== item.submissionId)
      if (outcome.status === 'already-sent') notices.show('Already sent.')
      else if (outcome.status === 'partly-sent') {
        notices.showError(partlyCanceledMessage(outcome.notCanceled.flatMap((id) => item.submissionRecipients[item.submissionIds.indexOf(id)] ?? [])))
      }
      else if (outcome.status === 'canceled-in-sent') notices.show('Canceled. The message is in Sent.')
      else notices.show(outcome.emailId === null ? 'Canceled.' : 'Moved to Drafts.')
      if (outcome.copyLeft) notices.showError(COPY_LEFT_MESSAGE)
      await refreshLiveMessages(true)
    } catch (err) {
      if (guard.isCurrent(gen)) notices.showError(err instanceof Error ? err.message : 'The message could not be held back.')
    } finally {
      if (guard.isCurrent(gen)) cancelingScheduled = cancelingScheduled.filter((id) => id !== item.submissionId)
    }
  }

  function scheduledTime(iso: string): string {
    const date = new Date(iso)
    return Number.isNaN(date.getTime()) ? '' : formatSendTime(date)
  }

  function replyFrom(message: MailMessage): string {
    const aliasFrom = message.deliveredToAliasId
      ? aliases.find((alias) => alias.id === message.deliveredToAliasId && alias.active)?.address
      : undefined
    return aliasFrom && fromOptions.includes(aliasFrom) ? aliasFrom : accountAddress || fromOptions[0] || ''
  }

  async function replyTo(selected: MailMessage, recipients?: { to: string[]; cc: string[] }): Promise<void> {
    const message = await withText(selected)
    if (!message || selectedMessage?.id !== message.id) return
    const draft = drafts.openReply(message, replyFrom(message), recipients)
    void focusAfterRender(`[data-composer="${CSS.escape(draft.key)}"] .editor`)
  }

  onMount(() => {
    function onBeforeUnload(event: BeforeUnloadEvent): void {
      if (!drafts.hasPendingSends && !drafts.hasUnsavedAttachments) return
      event.preventDefault()
    }
    window.addEventListener('beforeunload', onBeforeUnload)
    function onKeyDown(event: KeyboardEvent): void {
      if (event.key === 'Escape' && navOpen) {
        closeNav()
        return
      }
      if (event.key === 'Escape' && !event.defaultPrevented && selecting && !mailDialog && isMailView(activeView) && !isTypingTarget(event.target)) {
        event.preventDefault()
        void leaveSelecting()
        return
      }
      if (!session && !isDemoMode) return
      const [origin] = event.composedPath()
      const target = origin instanceof Element ? origin : document.activeElement
      const shortcut = shortcutFor(
        { key: event.key, ctrlKey: event.ctrlKey, metaKey: event.metaKey, altKey: event.altKey, target, isComposing: event.isComposing, defaultPrevented: event.defaultPrevented },
        mailDialog !== null || navOpen || activeView === 'settings' || document.querySelector('[role="menu"]') !== null,
      )
      if (!shortcut) return
      event.preventDefault()
      runShortcut(shortcut)
    }
    window.addEventListener('keydown', onKeyDown)
    openTabs = new OpenTabs(heardFromAnotherTab)
    let leftAt = 0
    const markOpen = (): void => openKeys.stillOpen()
    function onPageHide(): void {
      leftAt = Date.now()
      markOpen()
    }
    function onPageShow(event: PageTransitionEvent): void {
      if (event.persisted && locksOnClose() && Math.abs(Date.now() - leftAt) > TAB_RETURN_MS) void lockThisTab()
    }
    const openMarker = setInterval(markOpen, TAB_SEEN_EVERY_MS)
    window.addEventListener('pagehide', onPageHide)
    window.addEventListener('pageshow', onPageShow)
    if (isDemoMode) {
      void refreshDeviceKey()
      void createDemoEncryption().then(async (demo) => {
        store.upsert(withDemoMailboxIds([demo.message]))
        await activateKey(demo.ownKey, DEMO_ACCOUNT_ADDRESS)
        await keySession.context?.pins.pin(DEMO_CHANGED_ADDRESS, demo.oldChangedFingerprint, undefined)
      }).catch(() => undefined)
    }
    const darkQuery =
      typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-color-scheme: dark)') : null
    function onSchemeChange(event: MediaQueryListEvent): void {
      prefersDark = event.matches
    }
    darkQuery?.addEventListener('change', onSchemeChange)
    const wideQuery = typeof window.matchMedia === 'function' ? window.matchMedia(WIDE_LAYOUT) : null
    function onWidthChange(event: MediaQueryListEvent): void {
      wideLayout = event.matches
      if (event.matches) navOpen = false
    }
    wideQuery?.addEventListener('change', onWidthChange)
    function onVisibility(): void {
      workspace.visibilityChanged()
    }
    document.addEventListener('visibilitychange', onVisibility)

    if (isLiveConfigured && window.location.pathname === '/callback') {
      authBusy = true
      finishingSignIn = true
      const gen = guard.snapshot()
      const params = new URLSearchParams(window.location.search)
      window.history.replaceState({}, '', '/')
      const cfg = oidcConfig()
      void discoverOidcEndpoints(cfg.issuer)
        .then((endpoints) => {
          oidcEndpoints = endpoints
          return completeAuthorizationCallback(cfg, params, fetch, window.sessionStorage, endpoints)
        })
        .then(async (activeSession) => {
          const endpoints = oidcEndpoints
          if (!endpoints || !guard.isCurrent(gen)) return
          const tokens = new LiveTokens(activeSession, (refreshToken) => renewAccess(cfg, endpoints, refreshToken))
          liveTokens = tokens
          await hydrateLiveWorkspace(tokens)
          if (guard.isCurrent(gen)) session = activeSession
        })
        .catch((err: unknown) => {
          if (!guard.isCurrent(gen)) return
          liveTokens?.close()
          liveTokens = null
          jmapClient = null
          accountApi = null
          session = null
          authError = err instanceof Error ? err.message : 'Sign-in failed.'
        })
        .finally(() => {
          finishingSignIn = false
          authBusy = false
        })
    } else if (isLiveConfigured) {
      if (wasSignedOut()) signedOut = true
      else void startLiveSignIn(replaceWith)
    }

    return () => {
      window.removeEventListener('beforeunload', onBeforeUnload)
      window.removeEventListener('keydown', onKeyDown)
      openTabs?.close()
      window.removeEventListener('pagehide', onPageHide)
      window.removeEventListener('pageshow', onPageShow)
      clearInterval(openMarker)
      darkQuery?.removeEventListener('change', onSchemeChange)
      wideQuery?.removeEventListener('change', onWidthChange)
      document.removeEventListener('visibilitychange', onVisibility)
      wakeTimer.stop()
      notifier.stop()
      workspace.stop()
    }
  })
</script>

{#if isPartialConfig}
  <main class="auth-shell">
    <div class="auth-card">
      <div class="auth-brand">
        <SesameMailMark size={48} />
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
        <SesameMailMark size={48} />
        <h1>Sesame Mail</h1>
      </div>
      {#if authBusy}
        <p class="auth-copy auth-opening" role="status">Opening your mail...</p>
      {:else}
        {#if authError}
          <p class="form-error" role="alert">{authError}</p>
        {:else}
          <p class="auth-copy">{signedOut ? "You're signed out." : 'Sign in to open your mailbox.'}</p>
        {/if}
        <div class="auth-actions">
          <button type="button" class="primary-button full-width" onclick={() => void startLiveSignIn()}>
            {authError ? 'Try again' : 'Sign in'}
          </button>
          {#if accountRegisterUrl && !authError}
            <a class="secondary-button secondary-link full-width" href={accountRegisterUrl}>Create an account</a>
          {/if}
        </div>
      {/if}
    </div>
  </main>
{:else if isLiveConfigured && session && needsMailboxActivation}
  <main class="auth-shell">
    <div class="auth-card">
      <div class="auth-brand">
        <SesameMailMark size={48} />
        <h1>Open your mailbox</h1>
      </div>
      {#if claimNeedsUsername}
        <p class="auth-copy">Choose a username in your Sesame account first. It becomes your Mail address.</p>
        <div class="auth-actions">
          {#if accountLinks}
            <a class="primary-button secondary-link full-width" href={accountLinks.overview}>Open your account</a>
          {/if}
          <button type="button" class="secondary-button full-width" onclick={signOut}>Sign out</button>
        </div>
      {:else}
        {#if session.username}
          <p class="auth-copy">Your address will be <strong>{session.username}@{runtime.mailDomain}</strong>.</p>
        {:else}
          <p class="auth-copy">Your mailbox opens on your Sesame username.</p>
        {/if}
        <p class="auth-copy">Choose a passphrase for your mail. It locks the text of mail you receive. We can't reset it, so save it somewhere safe.</p>
        {#if claimError}
          <p class="form-error" role="alert">{claimError}</p>
        {/if}
        <NewKeyForm label="Open mailbox" busyLabel="Opening mailbox..." busy={claimBusy} account={session.username ? `${session.username}@${runtime.mailDomain}` : ''} oncreate={handleClaimMailbox} />
        <button type="button" class="secondary-button full-width" disabled={claimBusy} onclick={signOut}>Sign out</button>
      {/if}
    </div>
  </main>
{:else}
  {#snippet folderIconPaths(id: Exclude<FolderRole, 'folder'>)}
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
      {:else if id === 'junk'}
        <path d="M12 3 3 7v5c0 5 4 8 9 9 5-1 9-4 9-9V7Z" />
        <path d="M12 8v5" />
        <path d="M12 16h.01" />
      {:else if id === 'snoozed'}
        <circle cx="12" cy="13" r="8" />
        <path d="M12 9v4l2 2" />
        <path d="M5 3 2 6" />
        <path d="m22 6-3-3" />
      {:else}
        <path d="M3 6h18" />
        <path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6" />
        <path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2" />
      {/if}
  {/snippet}

  {#snippet folderIcon(id: Exclude<FolderRole, 'folder'>)}
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      {@render folderIconPaths(id)}
    </svg>
  {/snippet}

  {#snippet accountMenu(compact: boolean, placement: 'up' | 'down')}
    <AccountMenu
      name={displayName}
      address={accountAddress}
      storage={storageText}
      links={accountLinks}
      theme={preferences.theme}
      {placement}
      {compact}
      onThemeChange={setTheme}
      onOpenSettings={() => void openSettingsFromMenu()}
      onSignOut={session ? signOut : undefined}
      onLockKey={unlockedPrivateKey ? () => void lockKey() : undefined}
      onUnlockKey={!unlockedPrivateKey && keyFingerprint && (keyPublished || isDemoMode) ? () => void openUnlock() : undefined}
    />
  {/snippet}

  {#snippet refreshButton()}
    <button type="button" class="icon-button refresh-button" class:busy={refreshing} title="Refresh" aria-label="Refresh" aria-busy={refreshing} onclick={() => void refreshByHand()}>
      <span class="refresh-icon" use:turning={refreshing}>{@render actionIcon('refresh')}</span>
    </button>
  {/snippet}

  {#snippet actionIcon(id: ActionIcon)}
    <svg viewBox="0 0 24 24" fill={id === 'starred' ? 'currentColor' : 'none'} stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      {#if id === 'archive' || id === 'trash' || id === 'inbox'}
        {@render folderIconPaths(id)}
      {:else if id === 'read'}
        <path d="M21.2 8.4c.5.38.8.97.8 1.6v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V10a2 2 0 0 1 .8-1.6l8-6a2 2 0 0 1 2.4 0Z" />
        <path d="m22 10-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 10" />
      {:else if id === 'unread'}
        <rect width="20" height="16" x="2" y="4" rx="2" />
        <path d="m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7" />
      {:else if id === 'star' || id === 'starred'}
        <path d="m12 2 3.1 6.3 6.9 1-5 4.9 1.2 6.8-6.2-3.2-6.2 3.2L7 14.2 2 9.3l6.9-1Z" />
      {:else if id === 'move'}
        <path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" />
        <path d="M12 10v6" />
        <path d="m15 13-3 3-3-3" />
      {:else if id === 'spam'}
        {@render folderIconPaths('junk')}
      {:else if id === 'snooze'}
        {@render folderIconPaths('snoozed')}
      {:else if id === 'block'}
        <circle cx="12" cy="12" r="9" />
        <path d="m5.6 5.6 12.8 12.8" />
      {:else if id === 'attach'}
        <path d="m21 11.5-8.6 8.6a5.5 5.5 0 0 1-7.8-7.8l8.6-8.6a3.7 3.7 0 0 1 5.2 5.2l-8.6 8.6a1.8 1.8 0 0 1-2.6-2.6l8-7.9" />
      {:else if id === 'select'}
        <circle cx="12" cy="12" r="8.2" />
        <path d="m8.6 12.2 2.4 2.4 4.5-5" />
      {:else if id === 'export'}
        <path d="M12 3v12" />
        <path d="m7 10 5 5 5-5" />
        <path d="M5 21h14" />
      {:else if id === 'refresh'}
        <path d="M21 12a9 9 0 1 1-2.64-6.36L21 8.25" />
        <path d="M21 3v5.25h-5.25" />
      {:else if id === 'close'}
        <path d="M18 6 6 18" />
        <path d="m6 6 12 12" />
      {:else if id === 'replyAll'}
        <polyline points="7 17 2 12 7 7" />
        <polyline points="12 17 7 12 12 7" />
        <path d="M22 18v-2a4 4 0 0 0-4-4H7" />
      {:else if id === 'forward'}
        <polyline points="15 17 20 12 15 7" />
        <path d="M4 18v-2a4 4 0 0 1 4-4h12" />
      {:else}
        <circle cx="12" cy="5" r="1" />
        <circle cx="12" cy="12" r="1" />
        <circle cx="12" cy="19" r="1" />
      {/if}
    </svg>
  {/snippet}

  {#snippet viewIcon(id: SmartView)}
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      {#if id === 'people'}
        <circle cx="12" cy="8" r="4" />
        <path d="M4 21a8 8 0 0 1 16 0" />
      {:else if id === 'codes'}
        <circle cx="8" cy="15" r="4" />
        <path d="m10.8 12.2 8.7-8.7" />
        <path d="m17 6 3 3" />
        <path d="m14.5 8.5 2 2" />
      {:else if id === 'newsletters'}
        <path d="M4 5h13v14a2 2 0 0 0 2 2H6a2 2 0 0 1-2-2Z" />
        <path d="M17 9h3v10a2 2 0 0 1-2 2" />
        <path d="M8 9h5" />
        <path d="M8 13h5" />
        <path d="M8 17h3" />
      {:else if id === 'packages'}
        <path d="M21 8 12 3 3 8v8l9 5 9-5Z" />
        <path d="m3 8 9 5 9-5" />
        <path d="M12 13v8" />
      {:else if id === 'receipts'}
        <path d="M5 3v18l2.5-1.5L10 21l2-1.5 2 1.5 2.5-1.5L19 21V3l-2.5 1.5L14 3l-2 1.5L10 3 7.5 4.5Z" />
        <path d="M9 9h6" />
        <path d="M9 13h6" />
      {:else}
        <circle cx="12" cy="12" r="4" />
        <path d="M16 8v5a3 3 0 0 0 6 0v-1a10 10 0 1 0-4 8" />
      {/if}
    </svg>
  {/snippet}

  <div class="app-shell" class:nav-open={navOpen} class:rail={preferences.sidebarCollapsed}>
    <header class="mobile-bar" inert={navOpen}>
      <button
        bind:this={navToggleEl}
        type="button"
        class="icon-button"
        aria-label="Folders"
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
      {@render accountMenu(true, 'down')}
    </header>

    {#if navOpen}
      <button type="button" class="nav-scrim" tabindex="-1" aria-label="Close folders" onclick={closeNav}></button>
    {/if}

    <aside class="sidebar" id="mail-sidebar" bind:this={sidebarEl}>
      <div class="brand">
        <SesameMailMark size={24} />
        <span class="brand-wordmark">Sesame Mail</span>
        <button
          type="button"
          class="icon-button rail-toggle"
          aria-label={preferences.sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
          aria-pressed={preferences.sidebarCollapsed}
          title={preferences.sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
          onclick={toggleSidebar}
        >
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <rect width="18" height="18" x="3" y="3" rx="2" />
            <path d="M9 3v18" />
          </svg>
        </button>
      </div>

      <button type="button" class="primary-button sidebar-compose" title="Compose" onclick={openCompose}>
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M12 20h9" />
          <path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z" />
        </svg>
        <span class="nav-label">Compose</span>
      </button>

      <nav class="sidebar-nav" aria-label="Mail folders" use:slidingSelection>
        <div class="nav-group">
          {#each folders.filter((folder) => folder.role !== 'folder') as folder (folder.id)}
            {@const count = folderCount(folder)}
            <button
              type="button"
              class="nav-item"
              class:active={activeView === 'folder' && currentFolderId === folder.id}
              aria-current={activeView === 'folder' && currentFolderId === folder.id ? 'page' : undefined}
              title={folderLabel(folder)}
              onclick={() => openMailFolder(folder.id)}
            >
              {#if folder.role !== 'folder'}{@render folderIcon(folder.role)}{/if}
              <span class="nav-label">{folderLabel(folder)}</span>
              {#if count}
                <span class="nav-count" class:strong={count.strong} aria-label={count.label}>{count.value}</span>
              {/if}
            </button>
          {/each}
          {#if scheduled.length > 0 || activeView === 'scheduled'}
            <button
              type="button"
              class="nav-item"
              class:active={activeView === 'scheduled'}
              aria-current={activeView === 'scheduled' ? 'page' : undefined}
              title="Scheduled"
              onclick={() => {
                openFolder('scheduled')
                void loadScheduled()
              }}
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <circle cx="12" cy="12" r="9" />
                <path d="M12 7v5l3 2" />
              </svg>
              <span class="nav-label">Scheduled</span>
              {#if scheduled.length > 0}<span class="nav-count" aria-label={`${scheduled.length} scheduled`}>{scheduled.length}</span>{/if}
            </button>
          {/if}
        </div>

        {#if folders.some((folder) => folder.role === 'folder') || (folders.length > 0 && !preferences.sidebarCollapsed)}
          <div class="nav-group">
            <div class="nav-heading-row">
              <h2 class="nav-heading">Folders</h2>
              <button type="button" class="nav-add" title="New folder" aria-label="New folder" onclick={() => openFolderDialog('create')}>
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <path d="M12 5v14" />
                  <path d="M5 12h14" />
                </svg>
              </button>
            </div>
            {#each folders.filter((folder) => folder.role === 'folder') as folder (folder.id)}
              {@const count = folderCount(folder)}
              <button
                type="button"
                class="nav-item nav-folder"
                class:active={activeView === 'folder' && currentFolderId === folder.id}
                aria-current={activeView === 'folder' && currentFolderId === folder.id ? 'page' : undefined}
                title={folder.name}
                style={`--folder-depth: ${folder.depth}`}
                onclick={() => openMailFolder(folder.id)}
              >
                <span class="nav-initial" aria-hidden="true">{folder.name.slice(0, 1).toUpperCase()}</span>
                <span class="nav-label">{folder.name}</span>
                {#if count}
                  <span class="nav-count" aria-label={count.label}>{count.value}</span>
                {/if}
              </button>
            {/each}
          </div>
        {/if}

        <div class="nav-group">
          <h2 class="nav-heading">Views</h2>
          {#each [['people', 'People', 0], ['codes', 'Codes', viewCounts.codes], ['newsletters', 'Newsletters', 0], ['packages', 'Packages', viewCounts.packages], ['receipts', 'Receipts', viewCounts.receipts]] as const as [id, label, count] (id)}
            <button
              type="button"
              class="nav-item"
              class:active={activeView === id}
              aria-current={activeView === id ? 'page' : undefined}
              title={label}
              onclick={() => openFolder(id)}
            >
              {@render viewIcon(id)}
              <span class="nav-label">{label}</span>
              {#if count > 0}<span class="nav-count">{count}</span>{/if}
            </button>
          {/each}
          {#if aliasesWithMail.length > 0}
            <button
              type="button"
              class="nav-item"
              class:active={activeView === 'alias' && !aliasesOpen}
              aria-expanded={aliasesOpen}
              aria-controls="alias-views"
              title="By alias"
              onclick={() => {
                if (preferences.sidebarCollapsed) toggleSidebar()
                aliasesOpen = !aliasesOpen
              }}
            >
              {@render viewIcon('alias')}
              <span class="nav-label">By alias</span>
              <svg class="nav-chevron" class:open={aliasesOpen} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 18 6-6-6-6" /></svg>
            </button>
            {#if aliasesOpen}
              <div class="nav-sub" id="alias-views" transition:unfold>
                {#each aliasesWithMail as alias (alias.id)}
                  <button
                    type="button"
                    class="nav-item nav-sub-item"
                    class:active={activeView === 'alias' && activeAliasId === alias.id}
                    aria-current={activeView === 'alias' && activeAliasId === alias.id ? 'page' : undefined}
                    title={alias.address}
                    onclick={() => openFolder('alias', alias.id)}
                  >
                    <span class="nav-label">{alias.note || alias.address.split('@')[0]}</span>
                    <span class="nav-count">{aliasCounts[alias.id]}</span>
                  </button>
                {/each}
              </div>
            {/if}
          {/if}
        </div>
      </nav>

      <div class="sidebar-bottom">
        {#if quotaBytes > 0}
          <button
            type="button"
            class="storage-meter"
            class:warn={storageRatio >= 0.8 && storageRatio < 0.95}
            class:full={storageRatio >= 0.95}
            title={storageText}
            onclick={() => openSettings('storage')}
          >
            <span class="storage-meter-text">
              <span class="nav-label">Storage</span>
              <span class="storage-meter-value">{formatBytes(usedBytes)} of {formatBytes(quotaBytes)}</span>
            </span>
            <span class="storage-meter-track" aria-hidden="true">
              <span style={`width: ${Math.max(2, storageRatio * 100)}%`}></span>
            </span>
          </button>
        {/if}
        {#if isDemoMode}
          <p class="sidebar-status">This preview uses sample mail.</p>
        {/if}
        <div class="sidebar-account">
          {@render accountMenu(preferences.sidebarCollapsed, 'up')}
        </div>
      </div>
    </aside>

    <main class="workspace" class:split={isMailView(activeView)} style={`--list-width: ${preferences.listWidth}px`} inert={navOpen}>
      <header class="view-header" class:narrow={activeView === 'settings'}>
        <h1 bind:this={viewHeadingEl} tabindex="-1">{searching && isMailView(activeView) ? 'Search' : viewTitle(activeView)}</h1>
        {#if isMailView(activeView)}
          <div class="search-tools">
            <div class="search-box">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <circle cx="11" cy="11" r="8" />
                <path d="m21 21-4.3-4.3" />
              </svg>
              <input
                bind:this={searchInputEl}
                type="search"
                bind:value={searchQuery}
                oninput={uncheckAll}
                placeholder="Search mail"
                aria-label="Search mail"
                aria-keyshortcuts="/"
                onfocus={() => (messageOpen = false)}
              />
              {#if searchQuery}
                <button type="button" class="icon-button" aria-label="Clear search" onclick={clearSearch}>
                  {@render actionIcon('close')}
                </button>
              {:else}
                <kbd aria-hidden="true">/</kbd>
              {/if}
            </div>
            {#if !sessionExpired}
              {@render refreshButton()}
            {/if}
          </div>
        {/if}
        <div class="header-actions">
          {#if isMailView(activeView)}
            <button type="button" class="primary-button mobile-compose" onclick={openCompose}>
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="M12 20h9" />
                <path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z" />
              </svg>
              <span>Compose</span>
            </button>
          {/if}
          {#if folderScoped && currentFolder?.role === 'folder'}
            <button type="button" class="secondary-button" onclick={() => openFolderDialog('rename', currentFolder)}>Rename</button>
            <button type="button" class="secondary-button" onclick={() => openDeleteFolder(currentFolder)}>Delete folder</button>
          {/if}
          {#if session && sessionExpired}
            <button type="button" class="primary-button" onclick={() => void startLiveSignIn()}>Sign in</button>
          {:else if session && activeView === 'scheduled'}
            {@render refreshButton()}
          {/if}
        </div>
      </header>

      {#if isMailView(activeView)}
        <section
          class="mail-layout"
          class:message-open={messageOpen && selectedMessage}
          class:dragging={listDragging}
          class:selecting
          aria-label="Messages"
        >
          <div class="list-panel">
            {#if viewRows.length > 0 || mailFilter !== 'all' || selecting}
              <div class="list-tools">
                {#if selecting}
                  <label class="select-all">
                    <input type="checkbox" class="row-check" checked={everyRowPicked} indeterminate={pickedRows.length > 0 && !everyRowPicked} disabled={!listRows.length} onchange={toggleAll} />
                    Select all
                  </label>
                {:else}
                  <Select label="Filter mail" kind="filter" options={filterOptions} value={mailFilter} onpick={chooseFilter} icon={actionIcon} />
                {/if}
                <button
                  type="button"
                  class="select-button"
                  class:done={selecting}
                  aria-label={selecting ? 'Done selecting' : 'Select messages'}
                  title={selecting ? undefined : 'Select messages'}
                  onclick={() => (selecting ? clearChecks() : (selectMode = true))}
                >
                  {#if selecting}<span>Done</span>{:else}{@render actionIcon('select')}{/if}
                </button>
              </div>
            {/if}
            {#if searchNote}
              <p class="search-note" role="status">{searchNote}</p>
            {/if}

            {#if pickedRows.length > 0}
              <SelectionBar count={pickedRows.length} actions={checkedActions()} more={moreCheckedActions()} icon={actionIcon} />
            {/if}

            {#key `${activeView}:${currentFolderId}:${activeAliasId}:${mailFilter}`}
            <MessageList
              bind:this={messageList}
              items={listRows}
              loaded={viewRows.length}
              hasMore={folderHasMore}
              resetKey={`${activeView}:${currentFolderId}:${activeAliasId}:${mailFilter}:${searchQuery}`}
              onNearEnd={() => void workspace.loadMore(currentFolderId)}
              onShown={(rows) => (shownMessages = rows.map((item) => item.row.latest))}
            >
              {#snippet row(item: ListRow)}
                {@const msg = item.row.latest}
                {@const line = previewOf(msg)}
                {@const current = selectedMessage && item.row.ids.includes(selectedMessage.id)}
                <div class="message-item" class:checked={checked.has(item.id)}>
                  <label class="row-selector">
                    <input
                      type="checkbox"
                      class="row-check"
                      aria-label={`Select ${line.subject || 'No subject'}`}
                      checked={checked.has(item.id)}
                      onclick={(event) => toggleCheck(item, event)}
                    />
                  </label>
                  <button
                    type="button"
                    class="message-row"
                    data-message-id={msg.id}
                    class:selected={current}
                    aria-current={current ? 'true' : undefined}
                    aria-pressed={selecting ? checked.has(item.id) : undefined}
                    class:unread={item.row.unread > 0}
                    onclick={(event) => openRow(item, event)}
                  >
                    <div class="message-row-top">
                      <span class="message-sender">
                        {#if msg.mailbox === 'drafts'}
                          <span class="draft-mark">Draft</span>
                          {msg.to.map((r) => r.email).join(', ') || 'No recipients'}
                        {:else}
                          {msg.from.name || msg.from.email}
                        {/if}
                      </span>
                      {#if item.row.count > 1}
                        <span class="thread-count" aria-label={`${item.row.count} messages`}>{item.row.count}</span>
                      {/if}
                      {#if item.row.flagged}
                        <span class="row-star" aria-label="Starred">{@render actionIcon('starred')}</span>
                      {/if}
                      {#if item.row.unread > 0}
                        <span class="unread-dot" role="img" aria-label="Unread"></span>
                      {/if}
                      <time class="message-time" datetime={msg.receivedAt} title={formatTime(msg.receivedAt, true)}>{formatTime(msg.receivedAt)}</time>
                    </div>
                    <div class="message-subject">{line.subject || 'No subject'}</div>
                    <div class="message-preview">{line.preview}</div>
                  </button>
                </div>
              {/snippet}
              {#snippet empty()}
                <div class="empty-state">
                  <p aria-live="polite">{emptyText(activeView)}</p>
                  {#if mailFilter !== 'all'}
                    <button type="button" class="secondary-button" onclick={() => chooseFilter('all')}>Show all mail</button>
                  {/if}
                </div>
              {/snippet}
            </MessageList>
            {/key}
          </div>

          <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
          <div
            class="list-splitter"
            role="separator"
            tabindex="0"
            aria-orientation="vertical"
            aria-label="Resize message list"
            aria-valuemin={LIST_WIDTH_MIN}
            aria-valuemax={LIST_WIDTH_MAX}
            aria-valuenow={preferences.listWidth}
            onkeydown={splitterKeydown}
            onpointerdown={splitterPointerdown}
          ></div>

          <article class="reading-pane" bind:this={readingPane} use:settleOn={readingId}>
            {#if selectedMessage}
              <div class="reading-head">
                <div class="toolbar">
                  <button type="button" class="back-button" aria-label={searching ? 'Back to search' : `Back to ${viewTitle(activeView)}`} onclick={closeMessage}>
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                      <path d="M20 12H4m7 7-7-7 7-7" />
                    </svg>
                  </button>
                  <button type="button" class="icon-button reply-action" title="Reply" aria-label="Reply" onclick={() => replyTo(selectedMessage)}>
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                      <polyline points="9 17 4 12 9 7" />
                      <path d="M20 18v-2a4 4 0 0 0-4-4H4" />
                    </svg>
                    <span>Reply</span>
                  </button>
                  <button type="button" class="icon-button" title="Reply all" aria-label="Reply all" onclick={() => replyAllTo(selectedMessage)}>
                    {@render actionIcon('replyAll')}
                  </button>
                  <button type="button" class="icon-button" title="Forward" aria-label="Forward" onclick={() => forward(selectedMessage)}>
                    {@render actionIcon('forward')}
                  </button>
                  <button type="button" class="icon-button archive-action" title="Archive" aria-label="Archive" onclick={() => void archive(openIds('folder'))}>
                    {@render actionIcon('archive')}
                  </button>
                  <button
                    type="button"
                    class="icon-button"
                    title={inTrashScope(openIds('folder')) ? 'Delete forever' : 'Move to trash'}
                    aria-label={inTrashScope(openIds('folder')) ? 'Delete forever' : 'Move to trash'}
                    onclick={() => void remove(openIds('folder'))}
                  >
                    {@render actionIcon('trash')}
                  </button>
                  <button
                    type="button"
                    class="icon-button star-button"
                    class:on={selectedStarred}
                    title={selectedStarred ? 'Remove star' : 'Star'}
                    aria-label={selectedStarred ? 'Remove star' : 'Star'}
                    aria-pressed={selectedStarred}
                    onclick={() => void setFlag([selectedMessage.id], '$flagged', !selectedStarred)}
                  >
                    {@render actionIcon(selectedStarred ? 'starred' : 'star')}
                  </button>
                  <ActionMenu label="More actions" items={openMessageActions(selectedMessage)} icon={actionIcon} closeOn={selectedMessage.id} />
                </div>
              </div>

              <h2 class="reading-subject">{selectedMessage.subject || 'No subject'}</h2>
              {#if threadMessages.length > 1}
                <ol class="thread-list" aria-label="Conversation">
                  {#each threadMessages as item (item.id)}
                    <li>
                      <button
                        type="button"
                        class="thread-item"
                        class:current={item.id === selectedMessage.id}
                        aria-current={item.id === selectedMessage.id ? 'true' : undefined}
                        onclick={() => showMessage(item)}
                      >
                        <span class="thread-from">{item.from.name || item.from.email}</span>
                        <span class="thread-preview">{item.preview}</span>
                        <time class="thread-time" datetime={item.receivedAt} title={formatTime(item.receivedAt, true)}>{formatTime(item.receivedAt)}</time>
                      </button>
                    </li>
                  {/each}
                </ol>
              {/if}

              <div class="reading-meta">
                <div class="meta-lines">
                  <div class="meta-row">
                    <div class="meta-from">
                      <strong>{selectedMessage.from.name || selectedMessage.from.email}</strong>
                      {#if selectedMessage.from.name && selectedMessage.from.name !== selectedMessage.from.email}
                        <span>{selectedMessage.from.email}</span>
                      {/if}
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
                      <time datetime={selectedMessage.receivedAt}>{formatTime(selectedMessage.receivedAt, true)}</time>
                    </div>
                  </div>

                  <div class="meta-row">
                    <div class="meta-to">
                      <span>To</span>
                      <code>{selectedMessage.to.map((r) => r.email).join(', ')}</code>
                    </div>
                    {#if unsubscribe}
                      <button type="button" class="inline-action" onclick={askUnsubscribe}>Unsubscribe</button>
                    {/if}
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
                <div class="inset-panel security-detail" data-verified={selectedMessage.security.verified && !selectedMessage.security.sentCopy}>
                  <span class="security-line">
                    {#if selectedMessage.security.sentCopy}
                      Your copy is stored encrypted with your key. The message wasn't sent end-to-end encrypted.
                    {:else if selectedMessage.security.verified}
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 12 5 5 9-10" /></svg>
                      Body encrypted and signed by {selectedMessage.from.email}
                    {:else if selectedMessage.security.keyChanged}
                      The message text is stored encrypted with your key. The sender's key changed, so their signature isn't checked.
                    {:else if selectedMessage.security.signed}
                      The message text is stored encrypted with your key. The sender's signature couldn't be checked.
                    {:else}
                      The message text is stored encrypted with your key.
                    {/if}
                  </span>
                  {#if selectedMessage.security.verified && selectedMessage.security.keyFingerprint && !selectedMessage.security.sentCopy}
                    <code>{selectedMessage.security.keyFingerprint}</code>
                  {/if}
                </div>
              {/if}

              {#if messageLocked}
                {#if unlockedPrivateKey && pinState !== 'loading' && openingMessage !== selectedMessage.id}
                  <div class="inset-panel image-notice">
                    <span role="alert">{openProblem || "This message didn't open."}</span>
                    <button type="button" class="inline-action" onclick={() => void decryptSelectedMessage()}>Try again</button>
                  </div>
                {:else if unlockedPrivateKey || findingKey}
                  <p class="row-note" role="status">Opening your message...</p>
                {:else}
                  <section class="inset-panel unlock-panel" aria-labelledby="unlock-title">
                    <h3 id="unlock-title">Unlock your mail to read this</h3>
                    {#if keyBackup === 'failed' && !deviceKeyStored}
                      <p class="row-note">
                        We couldn't check your account for your key.
                        <button type="button" class="text-link" onclick={() => void loadKeyBackup()}>Try again</button>
                      </p>
                    {/if}
                    <KeyUnlock
                      bind:this={unlockForm}
                      stored={passphraseIsEnough}
                      note={`The copy we store is locked, so Sesame can't read it. ${preferences.lockOnClose ? 'Your mail stays open until you close Mail.' : "You won't be asked again in this browser until you sign out."}`}
                      onunlock={unlockKey}
                      hasLockedCopy={hasLockedCopy}
                      onsource={(file) => void chooseKeySource(file)}
                    />
                  </section>
                {/if}
              {/if}

              {#if messageCode}
                <div class="inset-panel code-chip">
                  <span class="code-chip-value">Code <code>{messageCode.code}</code></span>
                  <span class="row-note">{codeSender ? `From ${codeSender}` : 'Sender not verified'}</span>
                  <button type="button" class="inline-action" onclick={() => void copyCode()}>Copy</button>
                </div>
              {/if}

              {#if localParsed && preferences.smartCards}
                <div class="inset-panel">
                  <div class="parser-head">
                    <strong>{localParsed.title}</strong>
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

              {#if preferences.remoteImages === 'ask' && messagePage && messagePage.remoteImages > 0 && !imagesShownFor.has(selectedMessage.id)}
                <div class="inset-panel image-notice">
                  <span>Remote images are blocked so the sender cannot see your IP address.</span>
                  <button
                    type="button"
                    class="inline-action"
                    onclick={() => (imagesShownFor = new Set([...imagesShownFor, selectedMessage.id]))}
                  >
                    Show images
                  </button>
                </div>
              {/if}

              {#if store.ids.snoozed && selectedMessage.mailboxIds?.includes(store.ids.snoozed)}
                {@const wake = wakeTime(selectedMessage.keywords)}
                {#if wake !== null}
                  <p class="snooze-note">Returns to Inbox {snoozeLabel(new Date(wake))}.</p>
                {/if}
              {/if}

              <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
              <div class="reading-body" onclick={checkLink} onauxclick={checkMiddleClick}>
                {#if messagePage && !messageLocked && readingShown}
                  <MessageBody
                    message={messagePage}
                    dark={resolvedTheme === 'dark'}
                    showImages={preferences.remoteImages === 'ask' && imagesShownFor.has(selectedMessage.id)}
                    attached={attachedImage}
                  />
                  {#if messagePage.shortened}<p class="row-note">This message is too long to show in full.</p>{/if}
                {:else if !messagePage && !messageLocked}
                  {#each selectedMessage.textBody.split('\n\n') as para, idx (idx)}
                    <p>{para}</p>
                  {/each}
                {/if}
              </div>

              {#snippet fileList(files: typeof attachedFiles.listed, label: string)}
                <ul class="decrypted-files" aria-label={label}>
                  {#each files as file (file.id)}
                    <li>
                      <span class="decrypted-file-name">{file.name}</span>
                      <span class="decrypted-file-size">{formatBytes(file.size)}</span>
                      <button type="button" class="inline-action" onclick={() => saveDecryptedFile(file.id, file.name, file.type)}>Save</button>
                    </li>
                  {/each}
                </ul>
              {/snippet}
              {#if attachedFiles.listed.length}{@render fileList(attachedFiles.listed, 'Attachments')}{/if}
              {#if attachedFiles.placed.length}
                {#key readingId}
                  <details class="placed-files">
                    <summary>Pictures in this message</summary>
                    {@render fileList(attachedFiles.placed, 'Pictures in this message')}
                  </details>
                {/key}
              {/if}

              {#if inlineDraft}
                <div class="inline-reply">
                  <Composer
                    draft={inlineDraft}
                    manager={drafts}
                    {fromOptions}
                    {contacts}
                    sendLater={sendCaps.futureRelease}
                    sendLaterLimitSeconds={sendCaps.sendLaterLimitSeconds}
                  />
                </div>
              {/if}
            {:else}
              <div class="empty-state">
                <p>Select a message to read.</p>
              </div>
            {/if}
          </article>
        </section>
      {:else if activeView === 'scheduled'}
        <section class="scheduled-view" aria-label="Scheduled mail">
          <div class="surface-list">
            {#each scheduled as item (item.submissionId)}
              <div class="list-row scheduled-row">
                <div class="scheduled-text">
                  <div class="row-title">{item.subject || 'No subject'}</div>
                  <p class="row-note scheduled-time">Sends {scheduledTime(item.sendAt)}</p>
                  <p class="row-note">{item.to.join(', ') || 'No recipients'}</p>
                </div>
                <button
                  type="button"
                  class="secondary-button"
                  aria-label={`Cancel sending ${item.subject || 'No subject'}`}
                  disabled={cancelingScheduled.includes(item.submissionId)}
                  onclick={() => void cancelScheduled(item)}
                >
                  {cancelingScheduled.includes(item.submissionId) ? 'Canceling...' : 'Cancel send'}
                </button>
              </div>
            {:else}
              <p class="list-empty">Nothing is scheduled.</p>
            {/each}
          </div>
          <p class="row-note scheduled-hint">Canceled messages move to Drafts.</p>
        </section>
      {:else}
        <section class="settings-layout" class:section-open={settingsSectionOpen} aria-label="Settings">
          <nav class="settings-nav" aria-label="Settings sections" use:slidingSelection>
            {#each SETTINGS_SECTIONS as section (section.id)}
              <button
                type="button"
                data-settings-section={section.id}
                class:active={settingsSection === section.id}
                aria-current={settingsSection === section.id ? 'page' : undefined}
                onclick={() => chooseSettingsSection(section.id)}
              >
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d={section.icon} /></svg>
                <span>{section.label}</span>
                <svg class="settings-nav-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 18 6-6-6-6" /></svg>
              </button>
            {/each}
          </nav>

          <div class="settings-content">
            {#key settingsSection}
            <div class="settings-pane">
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
                  <div class="segmented" use:slidingSelection={'.selected'} role="radiogroup" aria-labelledby="pref-theme">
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
                  <div class="segmented" use:slidingSelection={'.selected'} role="radiogroup" aria-labelledby="pref-images">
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
                <div class="list-row">
                  <div>
                    <div class="row-title" id="pref-alerts">New mail alerts</div>
                    <p class="row-note">{alertNote || 'Shows the sender and subject while Mail is open in a tab.'}</p>
                  </div>
                  <button
                    type="button"
                    class="switch"
                    class:on={preferences.notifications && notifier.permission === 'granted'}
                    role="switch"
                    aria-checked={preferences.notifications && notifier.permission === 'granted'}
                    aria-labelledby="pref-alerts"
                    onclick={() => void toggleAlerts()}
                  ></button>
                </div>
              </div>
            {:else if settingsSection === 'compose'}
              <h2 class="settings-title">Compose</h2>
              <div class="surface-list">
                <div class="list-row">
                  <div>
                    <div class="row-title" id="pref-compose">New messages open</div>
                    <p class="row-note">Replies always open under the message.</p>
                  </div>
                  <div class="segmented" use:slidingSelection={'.selected'} role="radiogroup" aria-labelledby="pref-compose">
                    {#each [['docked', 'Docked'], ['expanded', 'Full size']] as [id, label] (id)}
                      <label class:selected={preferences.composeMode === id}>
                        <input
                          type="radio"
                          name="pref-compose"
                          value={id}
                          checked={preferences.composeMode === id}
                          onchange={() => updatePreferences({ composeMode: id as ComposeMode })}
                        />
                        <span>{label}</span>
                      </label>
                    {/each}
                  </div>
                </div>
                <div class="list-row">
                  <div>
                    <div class="row-title" id="pref-undo">Undo send</div>
                    <p class="row-note">How long you can take a message back.</p>
                  </div>
                  <div class="segmented" use:slidingSelection={'.selected'} role="radiogroup" aria-labelledby="pref-undo">
                    {#each UNDO_SEND_CHOICES as seconds (seconds)}
                      <label class:selected={preferences.undoSendSeconds === seconds}>
                        <input
                          type="radio"
                          name="pref-undo"
                          value={seconds}
                          checked={preferences.undoSendSeconds === seconds}
                          onchange={() => updatePreferences({ undoSendSeconds: seconds })}
                        />
                        <span>{seconds === 0 ? 'Off' : `${seconds}s`}</span>
                      </label>
                    {/each}
                  </div>
                </div>
                <div class="list-row">
                  <div>
                    <div class="row-title">Name and signature</div>
                    <p class="row-note">{signature ? 'Added to new messages.' : 'No signature yet.'}</p>
                  </div>
                  <button type="button" class="secondary-button" onclick={() => chooseSettingsSection('addresses')}>Edit</button>
                </div>
              </div>
            {:else if settingsSection === 'rules'}
              <h2 class="settings-title">Rules</h2>
              <RulesSettings client={jmapClient} folders={ruleFolders()} {notices} {guard} />
            {:else if settingsSection === 'storage'}
              <h2 class="settings-title">Storage</h2>
              <StorageView
                client={jmapClient}
                trashMailboxId={store.ids.trash}
                preview={demoStorage}
                {usedBytes}
                {quotaBytes}
                {notices}
                {guard}
                onMove={(id, target) => moveMessage(id, store.ids[target], store.get(id)?.mailboxIds?.[0])}
                onEmptied={(ids) => {
                  if (ids) store.removeLocal(messages.filter((m) => ids.includes(m.id) || m.mailbox === 'trash').map((m) => m.id))
                  else void refreshLiveMessages()
                }}
              />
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
                  {#if identities.length > 1}
                    <div class="field">
                      <span aria-hidden="true">Address</span>
                      <Select label="Address" options={identities.map(({ id, email }) => ({ value: id, label: email }))} value={identityId} onpick={chooseIdentity} />
                    </div>
                  {/if}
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

              {#if domains.length > 0}
                <h3 class="section-label">Custom domains</h3>
                <div class="surface-list">
                  {#each domains as domain (domain.id)}
                    <div class="list-row">
                      <div>
                        <div class="row-code row-wrap">{domain.domain}</div>
                        <p class="row-note">
                          {domain.status === 'verified' ? 'Ownership verified' : domain.status === 'suspended' ? 'Suspended' : 'Ownership unverified'}
                        </p>
                      </div>
                    </div>
                  {/each}
                </div>
              {/if}
            {:else if settingsSection === 'encryption'}
              <h2 class="settings-title">Encryption</h2>
              <p class="settings-intro">
                {#if unlockedPrivateKey || findingKey || keyFingerprint}
                  The text of mail you receive and send here is stored encrypted. Subjects, addresses and older sent mail aren't. Your passphrase opens it, and Sesame can't reset it.
                {:else}
                  Mail you send isn't stored encrypted until you create a key.
                {/if}
              </p>
              <div class="surface-list">
                {#if unlockedPrivateKey}
                  <div class="list-row">
                    <div>
                      <div class="row-title">Unlocked</div>
                      <p class="row-note">{preferences.lockOnClose ? 'Your mail stays open until you close Mail.' : 'Your mail stays open in this browser until you sign out.'}</p>
                    </div>
                    <div class="row-actions">
                      <button type="button" class="secondary-button" onclick={() => void lockKey()}>Lock mail</button>
                    </div>
                  </div>
                  {#if pinState === 'error' || pinState === 'rollback' || pinState === 'unreadable'}
                    <div class="list-row">
                      <div>
                        <div class="row-title">Saved keys</div>
                        <p class="row-note">{pinNote}</p>
                      </div>
                      <div class="row-actions">
                        {#if pinState === 'error' || pinCarry}
                          <button type="button" class="secondary-button" onclick={() => void retryPins()}>Try again</button>
                        {:else if !confirmPinReset}
                          <button type="button" class="secondary-button" onclick={() => (confirmPinReset = true)}>
                            {pinState === 'rollback' ? 'Use the server copy' : 'Start a new list'}
                          </button>
                        {:else}
                          <button type="button" class="secondary-button" onclick={() => (confirmPinReset = false)}>Cancel</button>
                          <button
                            type="button"
                            class="primary-button"
                            onclick={() => {
                              confirmPinReset = false
                              if (pinState === 'rollback') void useServerPins()
                              else void startPinsOver()
                            }}>{pinState === 'rollback' ? 'Use it' : 'Start over'}</button
                          >
                        {/if}
                      </div>
                    </div>
                  {/if}
                {:else if findingKey}
                  <div class="list-row"><p class="row-note" role="status">Unlocking your mail...</p></div>
                {:else if keyFingerprint}
                  <div class="list-row">
                    <div>
                      <div class="row-title">Locked</div>
                      <p class="row-note">Unlock your mail to read what's in it and send encrypted mail. Drafts you write while it's locked aren't encrypted.</p>
                    </div>
                  </div>
                  <KeyUnlock bind:this={unlockForm} stored={passphraseIsEnough} {hasLockedCopy} onunlock={unlockKey} onsource={(file) => void chooseKeySource(file)} />
                {:else}
                  <div class="list-row">
                    <div>
                      <div class="row-title">Create your key</div>
                      <p class="row-note">You need a key to receive mail. Choose a passphrase and save it somewhere safe.</p>
                    </div>
                  </div>
                  <NewKeyForm label="Create key" busyLabel="Creating key..." account={keyAccount()} oncreate={createKey} />
                {/if}
                {#if keyFingerprint && keyBackup !== 'none'}
                  <div class="list-row">
                    <div>
                      <div class="row-title">Open on other devices</div>
                      <p class="row-note">
                        {#if keyBackup === 'loading'}
                          Checking...
                        {:else if keyBackup === 'failed'}
                          Couldn't check this right now.
                        {:else if keyBackup === 'saved'}
                          {confirmBackupOff ? "You'll need your key file on a new device and after you sign out." : 'On. Your passphrase is all you need on a new device.'}
                        {:else if unlockedPrivateKey}
                          Saves a locked copy of your key in your account that Sesame can't open. Without it, you need your key file after you sign out.
                        {:else}
                          Off. Unlock your mail to turn this on.
                        {/if}
                      </p>
                    </div>
                    <div class="row-actions">
                      {#if keyBackup === 'failed'}
                        <button type="button" class="secondary-button" onclick={() => void loadKeyBackup()}>Try again</button>
                      {:else if keyBackup === 'saved' && confirmBackupOff}
                        <button type="button" class="secondary-button" onclick={() => (confirmBackupOff = false)}>Cancel</button>
                        <button type="button" class="primary-button" disabled={changingBackup} onclick={() => void turnBackupOff()}>Turn off</button>
                      {:else if keyBackup === 'saved'}
                        <button type="button" class="secondary-button" onclick={() => (confirmBackupOff = true)}>Turn off</button>
                      {:else if keyBackup === 'missing' && unlockedPrivateKey}
                        <button type="button" class="secondary-button" aria-expanded={addingBackup} onclick={() => (addingBackup = !addingBackup)}>{addingBackup ? 'Cancel' : 'Turn on'}</button>
                      {/if}
                    </div>
                  </div>
                  {#if addingBackup && keyBackup === 'missing' && unlockedPrivateKey}
                    <NewKeyForm label="Save" busyLabel="Saving..." account={keyAccount()} oncreate={turnBackupOn} />
                  {/if}
                {/if}
                <div class="list-row">
                  <div>
                    <div class="row-title" id="pref-lock">Lock when I close Mail</div>
                    <p class="row-note">Mail locks within 2 minutes of closing. Good for a shared computer.</p>
                  </div>
                  <button
                    type="button"
                    class="switch"
                    class:on={preferences.lockOnClose}
                    role="switch"
                    aria-checked={preferences.lockOnClose}
                    aria-labelledby="pref-lock"
                    onclick={() => setLockOnClose(!preferences.lockOnClose)}
                  ></button>
                </div>
              </div>

              {#if keyFingerprint}
                <h3 class="section-label">Key details</h3>
                <div class="surface-list">
                  <div class="list-row">
                    <div>
                      <div class="row-title">Fingerprint</div>
                      <p class="row-code row-wrap">{keyFingerprint}</p>
                      {#if isDemoMode}<p class="row-note">Preview mode does not publish keys.</p>{/if}
                    </div>
                  </div>
                  <div class="list-row">
                    <div>
                      <div class="row-title">Replace your key</div>
                      <p class="row-note">
                        {unlockedPrivateKey || pinCopyHeld
                          ? "Only do this if someone else may have your key. Mail you already have won't open with a new one."
                          : "Unlock your current key first so your saved keys move to a new key. Mail you already have won't open with it."}
                      </p>
                    </div>
                    <button type="button" class="secondary-button" aria-expanded={replacingKey} onclick={() => (replacingKey = !replacingKey)}>{replacingKey ? 'Cancel' : 'Replace key'}</button>
                  </div>
                  {#if replacingKey}
                    <NewKeyForm label="Create new key" busyLabel="Creating key..." account={keyAccount()} oncreate={createKey} />
                  {/if}
                </div>
              {/if}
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
              {#if planTier}
                <div class="surface-list">
                  <div class="list-row">
                    <div class="row-title">Plan</div>
                    <span class="row-value">{planLabel(planTier)}</span>
                  </div>
                </div>
              {/if}
              {#if accountLinks}
                <h3 class="section-label">On your Sesame account</h3>
                <div class="surface-list link-list">
                  {#each [[accountLinks.security, 'Password and passkeys'], [accountLinks.sessions, 'Signed-in devices'], ...(billingOn ? [[accountLinks.plan, 'Plan and billing']] : []), [accountLinks.notifications, 'Email notifications']] as [href, label] (label)}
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
            {/key}
          </div>
        </section>
      {/if}
    </main>
  </div>

  {#if mailDialog?.kind === 'folder'}
    <Dialog title={mailDialog.mode === 'create' ? 'New folder' : 'Rename folder'} onclose={() => (mailDialog = null)}>
      <form class="compose-form" onsubmit={(event) => void saveFolder(event)}>
        <label class="field">
          Name
          <input type="text" maxlength={MAX_FOLDER_NAME} bind:value={mailDialog.name} oninput={() => { if (mailDialog?.kind === 'folder') mailDialog.error = '' }} autocomplete="off" />
        </label>
        {#if mailDialog.error}<p class="form-error" role="alert">{mailDialog.error}</p>{/if}
        <div class="modal-actions">
          <button type="button" class="secondary-button" onclick={() => (mailDialog = null)}>Cancel</button>
          <button type="submit" class="primary-button" disabled={mailDialog.busy}>{mailDialog.mode === 'create' ? 'Create' : 'Rename'}</button>
        </div>
      </form>
    </Dialog>
  {:else if mailDialog?.kind === 'deleteFolder'}
    <Dialog title="Delete folder" onclose={() => (mailDialog = null)}>
      <p class="dialog-text">
        {#if mailDialog.messages > 0}
          Delete {mailDialog.name}? Its {plural(mailDialog.messages, 'message moves', 'messages move')} to Trash.
        {:else}
          Delete {mailDialog.name}?
        {/if}
      </p>
      {#if mailDialog.error}<p class="form-error" role="alert">{mailDialog.error}</p>{/if}
      <div class="modal-actions">
        <button type="button" class="secondary-button" onclick={() => (mailDialog = null)}>Cancel</button>
        <button type="button" class="danger-button" disabled={mailDialog.busy} onclick={() => void confirmDeleteFolder()}>Delete folder</button>
      </div>
    </Dialog>
  {:else if mailDialog?.kind === 'forever'}
    <Dialog title="Delete forever" onclose={() => (mailDialog = null)}>
      <p class="dialog-text">Delete {plural(mailDialog.ids.length, 'message', 'messages')} forever? This cannot be undone.</p>
      <div class="modal-actions">
        <button type="button" class="secondary-button" onclick={() => (mailDialog = null)}>Cancel</button>
        <button type="button" class="danger-button" disabled={mailDialog.busy} onclick={() => void deleteForever()}>Delete forever</button>
      </div>
    </Dialog>
  {:else if mailDialog?.kind === 'block'}
    {@const blockState = mailDialog}
    <Dialog title="Block sender" onclose={() => (mailDialog = null)}>
      <div class="block-choices" role="radiogroup" aria-label="Who to block">
        <label class="check-label">
          <input type="radio" name="block-choice" checked={blockState.choice === 'address'} onchange={() => (blockState.choice = 'address')} />
          <span>{blockState.email}</span>
        </label>
        {#if blockState.domain}
          <label class="check-label">
            <input type="radio" name="block-choice" checked={blockState.choice === 'domain'} onchange={() => (blockState.choice = 'domain')} />
            <span>Everyone at {blockState.domain}</span>
          </label>
        {/if}
      </div>
      <p class="dialog-text">Their mail will go to Junk.{blockState.foreign ? ` Filters from ${blockState.foreign} will be turned off.` : ''}</p>
      {#if blockState.error}
        <p class="form-error" role="alert">{blockState.error}</p>
      {/if}
      <div class="modal-actions">
        <button type="button" class="secondary-button" onclick={() => (mailDialog = null)}>Cancel</button>
        <button type="button" class="danger-button" disabled={blockState.busy || !blockState.checked} onclick={() => void blockSender()}>Block</button>
      </div>
    </Dialog>
  {:else if mailDialog?.kind === 'unsubscribe'}
    {@const unsubscribeState = mailDialog}
    <Dialog title="Unsubscribe" onclose={() => (mailDialog = null)}>
      <p class="dialog-text">
        {#if unsubscribeState.options.oneClick}
          Sesame asks {hostOf(unsubscribeState.options.oneClick)} to stop sending you {unsubscribeState.name}.
        {:else if unsubscribeState.options.page}
          This opens {hostOf(unsubscribeState.options.page)} in a new tab, where you can unsubscribe from {unsubscribeState.name}.
        {:else if unsubscribeState.options.mailto}
          This starts an email to {unsubscribeState.options.mailto.to} asking to unsubscribe.
        {/if}
      </p>
      {#if unsubscribeState.error}
        <p class="form-error" role="alert">{unsubscribeState.error}</p>
      {/if}
      <div class="modal-actions">
        <button type="button" class="secondary-button" onclick={() => (mailDialog = null)}>Cancel</button>
        <button type="button" class="primary-button" disabled={unsubscribeState.busy} onclick={() => void confirmUnsubscribe()}>Unsubscribe</button>
      </div>
    </Dialog>
  {:else if mailDialog?.kind === 'link'}
    {@const linkState = mailDialog}
    <Dialog title="Check this link" onclose={() => (mailDialog = null)}>
      <p class="dialog-text">The link says {linkState.shown} but opens {linkState.real}.</p>
      <div class="modal-actions">
        <button type="button" class="secondary-button" onclick={() => (mailDialog = null)}>Cancel</button>
        <button type="button" class="primary-button" onclick={openCheckedLink}>Open {linkState.real}</button>
      </div>
    </Dialog>
  {:else if mailDialog?.kind === 'snooze'}
    {@const dialogState = mailDialog}
    <Dialog title="Snooze until" onclose={() => (mailDialog = null)}>
      <div class="choice-list">
        {#each snoozeChoices(new Date()) as choice (choice.label)}
          <button type="button" class="choice-row" disabled={dialogState.busy} onclick={() => void snoozeUntil(choice.at)}>
            <span>{choice.label}</span>
            <span class="choice-detail">{snoozeLabel(choice.at)}</span>
          </button>
        {/each}
      </div>
      <form class="compose-form snooze-custom" onsubmit={(event) => { event.preventDefault(); void snoozeUntil(new Date(dialogState.at)) }}>
        <label class="field">
          Pick a time
          <input type="datetime-local" bind:value={dialogState.at} />
        </label>
        {#if dialogState.error}<p class="form-error" role="alert">{dialogState.error}</p>{/if}
        <div class="modal-actions">
          <button type="submit" class="primary-button" disabled={dialogState.busy || !dialogState.at}>Snooze</button>
        </div>
      </form>
    </Dialog>
  {:else if mailDialog?.kind === 'move'}
    {@const ids = mailDialog.ids}
    <Dialog title="Move to" onclose={() => (mailDialog = null)}>
      <div class="choice-list">
        {#each moveTargets() as folder (folder.id)}
          <button type="button" class="choice-row" onclick={() => { void moveTo(ids, folder.id); mailDialog = null }}>
            <span>{folderLabel(folder)}</span>
          </button>
        {/each}
      </div>
    </Dialog>
  {:else if mailDialog?.kind === 'help'}
    <Dialog title="Keyboard shortcuts" onclose={() => (mailDialog = null)}>
      <dl class="shortcut-list">
        {#each [['j / k', 'Next or previous conversation'], ['o', 'Open'], ['x', 'Select'], ['e', 'Archive'], ['#', 'Move to trash'], ['s', 'Star'], ['u', 'Read or unread'], ['!', 'Report spam'], ['r', 'Reply'], ['a', 'Reply all'], ['f', 'Forward'], ['c', 'Compose'], ['/', 'Search']] as [keys, action] (keys)}
          <div><dt><kbd>{keys}</kbd></dt><dd>{action}</dd></div>
        {/each}
      </dl>
    </Dialog>
  {/if}

  <Toast center={notices} />
  <ComposeDock
    manager={drafts}
    {fromOptions}
    {contacts}
    sendLater={sendCaps.futureRelease}
    sendLaterLimitSeconds={sendCaps.sendLaterLimitSeconds}
  />
{/if}
