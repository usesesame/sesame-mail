export type MailboxRole = 'inbox' | 'sent' | 'drafts' | 'archive' | 'trash'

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
  error?: string
}

export interface MailMessage {
  id: string
  mailbox: MailboxRole
  unread: boolean
  from: MailAddress
  to: MailAddress[]
  receivedAt: string
  subject: string
  preview: string
  textBody: string
  htmlBody?: string
  pgpArmor?: string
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
