// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { createDemoMessages } from '../src/lib/demoData'
import { exportMessageToEml, exportMessagesToMbox, safeExportFilename } from '../src/lib/export'
import { parseMessageLocally } from '../src/lib/parser'
import {
  decryptArmoredMessage,
  encryptForRecipients,
  generateLocalKeyPair,
  isArmoredPgpMessage,
  unlockPrivateKey,
} from '../src/lib/pgp'
import { MailSearchIndex, parseQuery } from '../src/lib/search'

describe('Client-side OpenPGP', () => {
  it('generates keys locally, returns full primary fingerprint, and fails closed on wrong passphrase or key', async () => {
    await expect(generateLocalKeyPair('Mira', 'mira@example.test', 'short')).rejects.toThrow()

    const recipient = await generateLocalKeyPair('Mira', 'mira@example.test', 'correct-horse-1234')
    const sender = await generateLocalKeyPair('Elena', 'elena@example.test', 'studio-pass-5678')
    const outsider = await generateLocalKeyPair('Other', 'other@example.test', 'outsider-key-9999')

    await expect(unlockPrivateKey(recipient.privateKeyArmored, 'wrong-passphrase')).rejects.toThrow()

    const recipientKey = await unlockPrivateKey(recipient.privateKeyArmored, 'correct-horse-1234')
    const senderKey = await unlockPrivateKey(sender.privateKeyArmored, 'studio-pass-5678')

    const armored = await encryptForRecipients(
      'Private blueprint notes for Thursday.',
      [recipient.publicKeyArmored],
      senderKey,
    )
    expect(isArmoredPgpMessage(armored)).toBe(true)

    const verified = await decryptArmoredMessage(armored, recipientKey, [sender.publicKeyArmored])
    expect(verified.plaintext).toBe('Private blueprint notes for Thursday.')
    expect(verified.encrypted).toBe(true)
    expect(verified.signed).toBe(true)
    expect(verified.verified).toBe(true)
    expect(verified.keyFingerprint?.replace(/\s+/g, '')).toBe(sender.fingerprint)
    expect((verified.keyFingerprint?.replace(/\s+/g, '').length ?? 0)).toBeGreaterThanOrEqual(40)

    const unverified = await decryptArmoredMessage(armored, recipientKey, [outsider.publicKeyArmored])
    expect(unverified.signed).toBe(true)
    expect(unverified.verified).toBe(false)
    expect(unverified.keyFingerprint).toBeUndefined()
  })
})

describe('Deterministic local parser, search, and export', () => {
  it('extracts shipment and receipt details deterministically without matching personal prose', () => {
    const shipment = parseMessageLocally(
      'North Atelier',
      'Order #4819 is out for delivery',
      'With Nordic Post. Window 16:00 to 18:00. Tracking code: NP-884129.',
    )
    expect(shipment?.kind).toBe('shipment')
    expect(shipment?.fields.some((f) => f.value === 'NP-884129')).toBe(true)

    const receipt = parseMessageLocally(
      'Birch Books',
      'Receipt for your order',
      'Order #BB-20419. Total paid: €38.40.',
    )
    expect(receipt?.kind).toBe('receipt')
    expect(receipt?.fields.some((f) => f.value === '€38.40')).toBe(true)

    const personal = parseMessageLocally(
      'Elena Lind',
      'Thursday coffee',
      'See you at the studio tomorrow morning.',
    )
    expect(personal).toBeNull()
  })

  it('neutralizes bare CR mbox injection, backslash quote escapes, angle-bracket recipients, and control bytes', () => {
    const msgs = createDemoMessages()
    const index = new MailSearchIndex()
    for (const msg of msgs) index.update(msg)

    const matches = index.search(parseQuery('hallway wall'), () => true).ids
    expect(matches.has('msg-studio-2')).toBe(true)
    expect(matches.has('msg-shipment-1')).toBe(false)

    const hostileMsg = {
      ...msgs[0],
      from: { name: 'Evil\\', email: 'a@b.test>, <injected@evil.invalid' },
      subject: 'Invoice\x00\r\nBcc: attacker@evil.invalid',
      textBody: 'Line one\rFrom attacker@evil.invalid Mon Jan 1 00:00:00 2026\nLine two',
    }
    const eml = exportMessageToEml(hostileMsg)
    expect(eml).not.toContain('\r\nBcc: attacker@evil.invalid')
    expect(eml).not.toContain('\x00')
    expect(eml).not.toContain('\\"')
    expect(eml).not.toContain('>, <injected@evil.invalid')
    expect(eml).toContain('Date: Sun, 06 Dec 2026 14:22:00 GMT')

    const mbox = exportMessagesToMbox([hostileMsg])
    expect(mbox).toContain('\n>From attacker@evil.invalid Mon Jan 1 00:00:00 2026\n')
    expect(mbox).not.toContain('\rFrom attacker@evil.invalid')
    expect(safeExportFilename('Order #4819 / Delivery!!', 'eml')).toBe('order-4819-delivery.eml')
  })
})
