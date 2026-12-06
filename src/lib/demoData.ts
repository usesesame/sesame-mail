import type { MailAlias, MailAppPassword, MailCustomDomain, MailMessage } from './types'

export const DEMO_ACCOUNT_ADDRESS = 'mira@mail.example.test'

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
  ]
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

export function createDemoDomains(): MailCustomDomain[] {
  return [
    {
      id: 'dom-1',
      domain: 'mira-studio.example.test',
      status: 'verified',
      verificationToken: 'sesame-verify=demo-verified-token',
    },
  ]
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
