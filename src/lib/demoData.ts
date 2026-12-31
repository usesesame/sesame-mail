import type { JmapClient } from './jmap'
import type * as OpenPGP from 'openpgp'
import { KeyPinConflictError } from './accountApi'
import type { ScheduledSend } from './jmap'
import type { PinApi } from './keyPins'
import type { JmapMailboxRecord } from './mailboxes'
import type { WkdResult } from './wkd'
import type { MailAlias, MailAppPassword, MailMessage, StorageSnapshot } from './types'
import { LOCKED_PREVIEW } from './types'

export const DEMO_ACCOUNT_ADDRESS = 'mira@mail.example.test'

export const DEMO_MAILBOXES: JmapMailboxRecord[] = [
  { id: 'demo-inbox', name: 'Inbox', role: 'inbox', parentId: null, sortOrder: 0, totalEmails: 0, unreadEmails: 0 },
  { id: 'demo-sent', name: 'Sent', role: 'sent', parentId: null, sortOrder: 0, totalEmails: 0, unreadEmails: 0 },
  { id: 'demo-drafts', name: 'Drafts', role: 'drafts', parentId: null, sortOrder: 0, totalEmails: 0, unreadEmails: 0 },
  { id: 'demo-archive', name: 'Archive', role: 'archive', parentId: null, sortOrder: 0, totalEmails: 0, unreadEmails: 0 },
  { id: 'demo-trash', name: 'Trash', role: 'trash', parentId: null, sortOrder: 0, totalEmails: 0, unreadEmails: 0 },
]

export function withDemoMailboxIds(messages: MailMessage[]): MailMessage[] {
  return messages.map((message) => (message.mailboxIds?.length ? message : { ...message, mailboxIds: [`demo-${message.mailbox}`], bodyLoaded: true }))
}

export function createDemoMessages(): MailMessage[] {
  return [
    {
      id: 'msg-shipment-1',
      mailbox: 'inbox',
      unread: true,
      from: { name: 'North Atelier', email: 'orders@north-atelier.test' },
      to: [{ name: 'Mira', email: 'shop-7k2m@mail.example.test' }],
      receivedAt: '2026-12-06T14:22:00Z',
      subject: 'Order #4819 is out for delivery',
      preview: 'Arriving today between 16:00 and 18:00.',
      textBody: [
        'Your parcel from North Atelier is out for delivery with Nordic Post.',
        'Delivery window: 16:00 to 18:00.',
        'Tracking code: NP-884129.',
        '',
        'Reply to this email if you need to reschedule drop-off or leave delivery instructions.',
      ].join('\n'),
      deliveredToAliasId: 'alias-1',
      security: {
        encrypted: false,
        decrypted: true,
        signed: false,
        verified: false,
      },
    },
    {
      id: 'msg-studio-2',
      mailbox: 'inbox',
      unread: true,
      from: { name: 'Elena Lind', email: 'elena@studio-elm.test' },
      to: [{ name: 'Mira', email: DEMO_ACCOUNT_ADDRESS }],
      receivedAt: '2026-12-06T11:08:00Z',
      subject: 'Revised floor plan for Thursday',
      preview: 'Updated the studio layout with the quieter hallway entry.',
      hasAttachment: true,
      attachments: [{ name: 'Floor plan.pdf', size: 420_000 }],
      textBody: [
        'Hi Mira,',
        '',
        'I updated the studio layout with the quieter hallway entry we talked about yesterday. Everything fits cleanly without moving the load-bearing wall.',
        '',
        'Let me know if Thursday at 10:00 still works to walk through it together.',
      ].join('\n'),
      security: {
        encrypted: true,
        decrypted: true,
        signed: true,
        verified: true,
        keyFingerprint: '9D4A 2B11 C80E 7742 5F10 A2C9 6E33 1B88 4F8A 91C2',
      },
    },
    {
      id: 'msg-books-3',
      mailbox: 'inbox',
      unread: false,
      from: { name: 'Birch Books', email: 'receipts@birch-books.test' },
      to: [{ name: 'Mira', email: 'books-3p9r@mail.example.test' }],
      receivedAt: '2026-12-05T18:45:00Z',
      subject: 'Receipt for your December order',
      preview: 'Total €38.40 paid with card ending 4012.',
      keywords: ['$seen', '$flagged'],
      textBody: [
        'Order confirmation for order #BB-20419.',
        'Total paid: €38.40.',
        '',
        'Thank you for your order from Birch Books. Your hardcover copies ship from our Helsinki warehouse within two business days.',
      ].join('\n'),
      htmlBody:
        '<p>Order confirmation for order #BB-20419.</p><p>Total paid: €38.40.</p><p>Thank you for your order from Birch Books. Your hardcover copies ship from our Helsinki warehouse within two business days.</p><p><img src="https://images.birch-books.test/receipt-logo.png" alt="Birch Books"></p>',
      deliveredToAliasId: 'alias-2',
      security: {
        encrypted: false,
        decrypted: true,
        signed: false,
        verified: false,
      },
    },
    {
      id: 'msg-sent-4',
      mailbox: 'sent',
      unread: false,
      from: { name: 'Mira', email: DEMO_ACCOUNT_ADDRESS },
      to: [{ name: 'Elena Lind', email: 'elena@studio-elm.test' }],
      receivedAt: '2026-12-05T09:15:00Z',
      subject: 'Re: Studio lighting samples',
      preview: 'Warm white 2700K strips arrived this morning.',
      textBody: 'Warm white 2700K strips arrived this morning. I will bring two samples on Thursday.',
      security: {
        encrypted: true,
        decrypted: true,
        signed: true,
        verified: true,
        keyFingerprint: '9D4A 2B11 C80E 7742 5F10 A2C9 6E33 1B88 4F8A 91C2',
      },
    },
    {
      id: 'msg-shipment-5',
      mailbox: 'archive',
      unread: false,
      from: { name: 'Harbor Lamps', email: 'shipping@harbor-lamps.test' },
      to: [{ name: 'Mira', email: 'shop-7k2m@mail.example.test' }],
      receivedAt: '2026-12-02T08:40:00Z',
      subject: 'Your lamp has shipped',
      preview: 'Your order left our warehouse with DHL Express.',
      textBody: 'Your order left our warehouse with DHL Express.\nTracking number: DHX-55120-LT.',
      deliveredToAliasId: 'alias-1',
      sizeBytes: 48_000,
      security: { encrypted: false, decrypted: true, signed: false, verified: false },
    },
    {
      id: 'msg-receipt-6',
      mailbox: 'archive',
      unread: false,
      from: { name: 'Pine Cinema', email: 'tickets@pine-cinema.test' },
      to: [{ name: 'Mira', email: 'tickets-9x1a@mail.example.test' }],
      receivedAt: '2026-11-28T19:05:00Z',
      subject: 'Receipt for two tickets',
      preview: 'Total paid: €21.00. Order PC-7731.',
      textBody: 'Thanks for your purchase. This is your receipt.\nOrder number: PC-7731\nTotal paid: €21.00',
      deliveredToAliasId: 'alias-3',
      sizeBytes: 31_000,
      security: { encrypted: false, decrypted: true, signed: false, verified: false },
    },
  ]
}

export function createDemoScheduled(now = new Date()): ScheduledSend[] {
  const sendAt = new Date(now.getTime() + 2 * 86_400_000)
  sendAt.setHours(9, 0, 0, 0)
  return [{ submissionId: 'sched-1', mainSubmissionId: 'sched-1', submissionIds: ['sched-1'], submissionRecipients: [['elena@studio-elm.test']], copyEmailIds: [], emailId: 'sched-email-1', sendAt: sendAt.toISOString(), subject: 'Thursday walkthrough notes', to: ['elena@studio-elm.test'] }]
}

export function createDemoStorage(): StorageSnapshot {
  return {
    sizes: { inbox: 1_180_000_000, archive: 640_000_000, sent: 236_000_000, trash: 72_000_000, drafts: 2_000_000 },
    partial: false,
    largest: [
      { id: 'big-1', subject: 'Studio photos, full resolution', from: 'Elena Lind', receivedAt: '2026-11-12T10:00:00Z', size: 24_800_000, mailbox: 'inbox' },
      { id: 'big-2', subject: 'Signed lease and floor plans', from: 'Elm Property', receivedAt: '2026-10-30T15:20:00Z', size: 18_200_000, mailbox: 'archive' },
      { id: 'big-3', subject: 'Holiday video', from: 'Jonas Kalne', receivedAt: '2026-09-02T18:45:00Z', size: 14_900_000, mailbox: 'trash' },
      { id: 'big-4', subject: 'Brand guidelines 2027', from: 'North Atelier', receivedAt: '2026-11-20T09:10:00Z', size: 6_400_000, mailbox: 'archive' },
      { id: 'big-5', subject: 'Invoice archive', from: 'Birch Books', receivedAt: '2026-08-14T12:00:00Z', size: 2_100_000, mailbox: 'archive' },
    ],
  }
}

export function createDemoAliases(): MailAlias[] {
  return [
    {
      id: 'alias-1',
      address: 'shop-7k2m@mail.example.test',
      note: 'North Atelier',
      active: true,
      createdAt: '2026-11-18T10:00:00Z',
    },
    {
      id: 'alias-2',
      address: 'books-3p9r@mail.example.test',
      note: 'Birch Books',
      active: true,
      createdAt: '2026-11-24T16:30:00Z',
    },
    {
      id: 'alias-3',
      address: 'tickets-9x1a@mail.example.test',
      note: 'City Transit',
      active: false,
      createdAt: '2026-10-03T08:12:00Z',
    },
  ]
}

export function createDemoOlderMail(): Pick<JmapClient, 'encryptOlderMail'> {
  return {
    encryptOlderMail: async ({ key, onprogress }) => {
      const total = 24
      for (let done = 0; done < total; done += 1) {
        if (!key()) return { encrypted: done, left: 0, stopped: true }
        onprogress({ done, total })
        await new Promise((resolve) => setTimeout(resolve, 150))
      }
      return { encrypted: total, left: 0, stopped: false }
    },
  }
}

export function createDemoAppPasswords(): MailAppPassword[] {
  return [
    {
      id: 'pw-1',
      label: 'Thunderbird desktop',
      createdAt: '2026-11-29T12:00:00Z',
      lastUsedAt: '2026-12-06T09:00:00Z',
    },
  ]
}

const demoKeys = new Map<string, Uint8Array>()

export async function demoWkdLookup(address: string): Promise<WkdResult> {
  const bytes = demoKeys.get(address.trim().toLowerCase())
  return bytes ? { status: 'found', bytes } : { status: 'none' }
}

export function createDemoPinApi(): PinApi {
  let version = 0
  let sealed: string | null = null
  return {
    async getKeyPins() {
      return { version, sealed }
    },
    async putKeyPins(expected, next) {
      if (expected !== version) throw new KeyPinConflictError()
      version += 1
      sealed = next
      return { version, sealed }
    },
  }
}

export const DEMO_CHANGED_ADDRESS = 'kai@mail.example.test'
export const DEMO_KEYED_ADDRESS = 'elena@studio-elm.test'

export async function createDemoEncryption(): Promise<{
  ownKey: OpenPGP.PrivateKey
  oldChangedFingerprint: string
  message: MailMessage
}> {
  const openpgp = await import('openpgp')
  const generate = async (email: string, name: string) =>
    openpgp.generateKey({ type: 'ecc', curve: 'curve25519Legacy', userIDs: [{ name, email }], format: 'object' })
  const own = await generate(DEMO_ACCOUNT_ADDRESS, 'Mira')
  const elena = await generate(DEMO_KEYED_ADDRESS, 'Elena Lind')
  const kaiOld = await generate(DEMO_CHANGED_ADDRESS, 'Kai')
  const kaiNew = await generate(DEMO_CHANGED_ADDRESS, 'Kai')
  demoKeys.set(DEMO_KEYED_ADDRESS, elena.publicKey.write())
  demoKeys.set(DEMO_CHANGED_ADDRESS, kaiNew.publicKey.write())
  const inner = [
    'Content-Type: text/plain; charset=utf-8',
    '',
    'Here are the door codes for Thursday. The side entrance code changes on Friday morning.',
    '',
    'Studio: 4471',
    'Storage room: 9902',
  ].join('\r\n')
  const armored = await openpgp.encrypt({
    message: await openpgp.createMessage({ binary: new TextEncoder().encode(inner) }),
    encryptionKeys: own.publicKey,
    signingKeys: elena.privateKey,
    format: 'armored',
  })
  return {
    ownKey: own.privateKey,
    oldChangedFingerprint: kaiOld.publicKey.getFingerprint().toUpperCase(),
    message: {
      id: 'msg-encrypted-codes',
      mailbox: 'inbox',
      unread: true,
      from: { name: 'Elena Lind', email: DEMO_KEYED_ADDRESS },
      to: [{ name: 'Mira', email: DEMO_ACCOUNT_ADDRESS }],
      receivedAt: '2026-12-06T16:40:00Z',
      subject: 'Door codes for Thursday',
      preview: LOCKED_PREVIEW,
      textBody: '',
      pgpArmor: String(armored),
      security: { encrypted: true, decrypted: false, signed: false, verified: false },
    },
  }
}
