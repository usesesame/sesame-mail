import type { HeaderInfo } from './mailHeaders'

export const LOCKED_PREVIEW = 'Open to read'

export type MailboxRole = 'inbox' | 'sent' | 'drafts' | 'archive' | 'trash'

export type SystemRole = MailboxRole | 'junk' | 'snoozed'

export type FolderRole = SystemRole | 'folder'

export type SmartView = 'people' | 'codes' | 'newsletters' | 'packages' | 'receipts' | 'alias'

export type NavView = 'folder' | SmartView | 'scheduled' | 'settings'

export interface MailFolder {
  id: string
  name: string
  role: FolderRole
  parentId: string | null
  sortOrder: number
  totalEmails: number
  unreadEmails: number
  depth: number
}

export interface MailAddress {
  name: string
  email: string
}

export type SanitizedNode =
  | { kind: 'text'; text: string }
  | { kind: 'br' }
  | { kind: 'hr' }
  | { kind: 'a'; href: string; children: SanitizedNode[] }
  | { kind: 'img'; src: string; alt: string }
  | {
      kind: 'element'
      tag:
        | 'p'
        | 'div'
        | 'span'
        | 'strong'
        | 'em'
        | 'u'
        | 's'
        | 'code'
        | 'pre'
        | 'blockquote'
        | 'ul'
        | 'ol'
        | 'li'
        | 'h1'
        | 'h2'
        | 'h3'
        | 'table'
        | 'tbody'
        | 'tr'
        | 'th'
        | 'td'
      children: SanitizedNode[]
    }

export interface SanitizedEmailBody {
  nodes: SanitizedNode[]
  blockedImageCount: number
}

export interface ParserField {
  label: string
  value: string
  mono?: boolean
}

export interface LocalParseResult {
  kind: 'shipment' | 'receipt' | 'event'
  title: string
  fields: ParserField[]
}

export interface MessageSecurity {
  encrypted: boolean
  decrypted: boolean
  signed: boolean
  verified: boolean
  keyFingerprint?: string
  keyChanged?: boolean
  sentCopy?: boolean
  error?: string
}

export interface MailMessage {
  id: string
  headers?: HeaderInfo
  outerSubject?: string
  mailbox: FolderRole
  mailboxIds?: string[]
  threadId?: string
  bodyLoaded?: boolean
  hasAttachment?: boolean
  blobId?: string
  unread: boolean
  draft?: boolean
  from: MailAddress
  to: MailAddress[]
  cc?: MailAddress[]
  bcc?: MailAddress[]
  messageId?: string[]
  references?: string[]
  sizeBytes?: number
  attachments?: Array<{ name: string; size: number; blobId?: string; type?: string; contentId?: string }>
  inReplyTo?: string[]
  receivedAt: string
  subject: string
  preview: string
  textBody: string
  htmlBody?: string
  pgpArmor?: string
  pgpBlobId?: string
  keywords?: string[]
  decryptedAttachments?: Array<{ id: string; name: string; type: string; size: number; contentId?: string }>
  deliveredToAliasId?: string
  security: MessageSecurity
}

export interface MailAlias {
  id: string
  address: string
  note: string
  active: boolean
  createdAt: string
}

export interface MailCustomDomain {
  id: string
  domain: string
  status: 'pending_dns' | 'verified' | 'suspended'
  verificationToken: string
}

export interface MailAppPassword {
  id: string
  label: string
  createdAt: string
  lastUsedAt?: string
}

export interface StorageSnapshot {
  sizes: Record<MailboxRole, number>
  partial: boolean
  largest: Array<{ id: string; subject: string; from: string; receivedAt: string; size: number; mailbox: MailboxRole }>
}
