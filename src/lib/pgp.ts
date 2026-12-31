import type * as OpenPGP from 'openpgp'

const DEFAULT_KEY_EXPIRATION_SECONDS = 60 * 60 * 24 * 365 * 2

async function loadOpenPgp(): Promise<typeof OpenPGP> {
  return import('openpgp')
}

export interface GeneratedKeyPair {
  publicKeyArmored: string
  privateKeyArmored: string
  fingerprint: string
}

export interface DecryptResult {
  plaintext: string
  encrypted: boolean
  signed: boolean
  verified: boolean
  keyFingerprint?: string
}

export function isArmoredPgpMessage(text: string): boolean {
  const trimmed = text.trim()
  return (
    trimmed.startsWith('-----BEGIN PGP MESSAGE-----') &&
    trimmed.endsWith('-----END PGP MESSAGE-----')
  )
}

export function formatFingerprint(fingerprint: string): string {
  const clean = fingerprint.replace(/[^0-9a-f]/gi, '').toUpperCase()
  const groups: string[] = []
  for (let i = 0; i < clean.length; i += 4) {
    groups.push(clean.slice(i, i + 4))
  }
  return groups.join(' ')
}

export async function generateLocalKeyPair(
  name: string,
  email: string,
  passphrase: string,
): Promise<GeneratedKeyPair> {
  if (!passphrase || passphrase.length < 12) {
    throw new Error('Passphrase must be at least 12 characters.')
  }
  const openpgp = await loadOpenPgp()
  const { privateKey, publicKey } = await openpgp.generateKey({
    type: 'ecc',
    curve: 'curve25519Legacy',
    userIDs: [{ name: name.trim() || 'Sesame Mail', email: email.trim() }],
    passphrase,
    keyExpirationTime: DEFAULT_KEY_EXPIRATION_SECONDS,
    format: 'armored',
  })
  const parsed = await openpgp.readKey({ armoredKey: publicKey })
  return {
    publicKeyArmored: publicKey,
    privateKeyArmored: privateKey,
    fingerprint: parsed.getFingerprint().toUpperCase(),
  }
}

export async function unlockPrivateKey(
  armoredPrivateKey: string,
  passphrase: string,
): Promise<OpenPGP.PrivateKey> {
  if (!passphrase) {
    throw new Error('Passphrase is required to unlock the private key.')
  }
  const openpgp = await loadOpenPgp()
  const encrypted = await openpgp.readPrivateKey({ armoredKey: armoredPrivateKey })
  if (encrypted.isDecrypted()) {
    throw new Error('Private key must be passphrase-protected.')
  }
  return openpgp.decryptKey({ privateKey: encrypted, passphrase })
}

export function exportOpenKey(key: OpenPGP.PrivateKey): string {
  return key.armor()
}

export async function importOpenKey(armoredKey: string): Promise<OpenPGP.PrivateKey> {
  const openpgp = await loadOpenPgp()
  const key = await openpgp.readPrivateKey({ armoredKey })
  if (!key.isDecrypted()) throw new Error('The kept key is still locked.')
  return key
}

export async function lockKey(key: OpenPGP.PrivateKey, passphrase: string): Promise<string> {
  const openpgp = await loadOpenPgp()
  return (await openpgp.encryptKey({ privateKey: key, passphrase })).armor()
}

export async function encryptForRecipients(
  plaintext: string,
  recipientArmoredPublicKeys: string[],
  signingKey?: OpenPGP.PrivateKey,
): Promise<string> {
  if (recipientArmoredPublicKeys.length === 0) {
    throw new Error('At least one recipient public key is required.')
  }
  const openpgp = await loadOpenPgp()
  const encryptionKeys = await Promise.all(
    recipientArmoredPublicKeys.map((armoredKey) => openpgp.readKey({ armoredKey })),
  )
  const message = await openpgp.createMessage({ text: plaintext })
  const armored = await openpgp.encrypt({
    message,
    encryptionKeys,
    signingKeys: signingKey,
    format: 'armored',
  })
  return String(armored)
}

export async function decryptArmoredMessage(
  armoredMessage: string,
  decryptionKey: OpenPGP.PrivateKey,
  verificationPublicKeys: string[] = [],
): Promise<DecryptResult> {
  const openpgp = await loadOpenPgp()
  const message = await openpgp.readMessage({ armoredMessage })
  const verificationKeys = await Promise.all(
    verificationPublicKeys.map((armoredKey) => openpgp.readKey({ armoredKey })),
  )
  const result = await openpgp.decrypt({
    message,
    decryptionKeys: decryptionKey,
    verificationKeys: verificationKeys.length > 0 ? verificationKeys : undefined,
    format: 'utf8',
  })

  let signed = false
  let verified = false
  let keyFingerprint: string | undefined

  if (result.signatures.length > 0) {
    signed = true
    if (verificationKeys.length > 0) {
      let allVerified = true
      let matchedFingerprint: string | undefined
      for (const sig of result.signatures) {
        try {
          await sig.verified
          const signingKey = verificationKeys.find((candidate) =>
            candidate.getKeyIDs().some((id) => id.equals(sig.keyID)),
          )
          if (!signingKey) {
            allVerified = false
            break
          }
          const fp = formatFingerprint(signingKey.getFingerprint())
          if (!matchedFingerprint) {
            matchedFingerprint = fp
          }
        } catch {
          allVerified = false
          break
        }
      }
      verified = allVerified && Boolean(matchedFingerprint)
      keyFingerprint = verified ? matchedFingerprint : undefined
    }
  }

  const rawPlaintext = String(result.data)
  const plaintext = unwrapPgpMimePlaintext(rawPlaintext)

  return {
    plaintext,
    encrypted: true,
    signed,
    verified,
    keyFingerprint,
  }
}

function unwrapPgpMimePlaintext(raw: string): string {
  const normalized = raw.replace(/\r\n/g, '\n')
  const headerEnd = normalized.indexOf('\n\n')
  if (headerEnd <= 0) return raw
  const headerBlock = normalized.slice(0, headerEnd)
  if (!/^(Content-Type|MIME-Version|From|To|Subject):/im.test(headerBlock)) {
    return raw
  }
  const body = normalized.slice(headerEnd + 2).trim()
  return body || raw
}

export const MAX_WKD_KEY_BYTES = 64 * 1024

export type KeyCheck =
  | { ok: true; key: OpenPGP.PublicKey; fingerprint: string }
  | { ok: false; reason: 'unreadable' | 'count' | 'private' | 'primary' | 'user-id' | 'encryption' }

export async function checkRecipientKey(bytes: Uint8Array, address: string, now = new Date()): Promise<KeyCheck> {
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_WKD_KEY_BYTES) return { ok: false, reason: 'unreadable' }
  const openpgp = await loadOpenPgp()
  let keys: OpenPGP.Key[]
  try {
    const head = new TextDecoder().decode(bytes.subarray(0, 40))
    keys = head.includes('-----BEGIN PGP')
      ? await openpgp.readKeys({ armoredKeys: new TextDecoder().decode(bytes) })
      : await openpgp.readKeys({ binaryKeys: bytes })
  } catch {
    return { ok: false, reason: 'unreadable' }
  }
  if (keys.length !== 1) return { ok: false, reason: 'count' }
  const key = keys[0]
  if (key.isPrivate()) return { ok: false, reason: 'private' }
  try {
    await key.verifyPrimaryKey(now)
    const expires = await key.getExpirationTime()
    if (expires === null || (expires instanceof Date && expires.getTime() <= now.getTime())) {
      return { ok: false, reason: 'primary' }
    }
  } catch {
    return { ok: false, reason: 'primary' }
  }
  const wanted = address.trim().toLowerCase()
  let userOk = false
  for (const user of key.users) {
    if (!user.userID || user.userID.email.trim().toLowerCase() !== wanted) continue
    try {
      if (await user.verify(now)) userOk = true
    } catch {
      continue
    }
  }
  if (!userOk) return { ok: false, reason: 'user-id' }
  try {
    await key.getEncryptionKey(undefined, now)
  } catch {
    return { ok: false, reason: 'encryption' }
  }
  return { ok: true, key: key as OpenPGP.PublicKey, fingerprint: key.getFingerprint().toUpperCase() }
}

export async function checkOwnKey(key: OpenPGP.PrivateKey, now = new Date()): Promise<boolean> {
  try {
    await key.verifyPrimaryKey(now)
    await key.getEncryptionKey(undefined, now)
    await key.getSigningKey(undefined, now)
    return true
  } catch {
    return false
  }
}

export async function encryptBytes(
  data: Uint8Array,
  encryptionKeys: OpenPGP.PublicKey[],
  signingKey?: OpenPGP.PrivateKey,
): Promise<string> {
  if (encryptionKeys.length === 0) throw new Error('At least one recipient public key is required.')
  const openpgp = await loadOpenPgp()
  const message = await openpgp.createMessage({ binary: data })
  const armored = await openpgp.encrypt({ message, encryptionKeys, signingKeys: signingKey, format: 'armored' })
  return String(armored)
}

export interface DecryptedBytes {
  data: Uint8Array
  signed: boolean
  verified: boolean
  signerFingerprint?: string
}

export async function decryptBytes(
  armoredMessage: string,
  decryptionKey: OpenPGP.PrivateKey,
  verificationKey?: OpenPGP.PublicKey,
): Promise<DecryptedBytes> {
  const openpgp = await loadOpenPgp()
  const message = await openpgp.readMessage({ armoredMessage })
  const result = await openpgp.decrypt({
    message,
    decryptionKeys: decryptionKey,
    verificationKeys: verificationKey ? [verificationKey] : undefined,
    format: 'binary',
  })
  const data = result.data instanceof Uint8Array ? result.data : new Uint8Array(0)
  const signed = result.signatures.length > 0
  let verified = false
  if (signed && verificationKey) {
    verified = true
    const ids = verificationKey.getKeyIDs()
    for (const sig of result.signatures) {
      try {
        const ok = await sig.verified
        if (ok !== true || !ids.some((id) => id.equals(sig.keyID))) verified = false
      } catch {
        verified = false
      }
    }
  }
  return {
    data,
    signed,
    verified,
    signerFingerprint: verified && verificationKey ? verificationKey.getFingerprint().toUpperCase() : undefined,
  }
}

export async function decryptStart(armoredStart: string, decryptionKey: OpenPGP.PrivateKey): Promise<Uint8Array> {
  const openpgp = await loadOpenPgp()
  const body = armoredStart.slice(armoredStart.search(/\r?\n\r?\n/)).replace(/\s+/g, '')
  const bytes = Uint8Array.from(atob(body.slice(0, body.length - (body.length % 4))), (char) => char.charCodeAt(0))
  const binaryMessage = new ReadableStream<Uint8Array<ArrayBuffer>>({
    start(controller) {
      controller.enqueue(bytes)
      controller.close()
    },
  })
  const message = await openpgp.readMessage({ binaryMessage })
  const { data } = await openpgp.decrypt({ message, decryptionKeys: decryptionKey, format: 'binary', config: { allowUnauthenticatedStream: true } })
  const reader = (data as unknown as ReadableStream<Uint8Array>).getReader()
  const chunks: Uint8Array[] = []
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      chunks.push(value)
    }
  } catch (err) {
    if (!chunks.length) throw err
  }
  const start = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.byteLength, 0))
  let offset = 0
  for (const chunk of chunks) {
    start.set(chunk, offset)
    offset += chunk.byteLength
  }
  return start
}

export async function publicKeyOf(key: OpenPGP.PrivateKey): Promise<OpenPGP.PublicKey> {
  return key.toPublic()
}

export async function encryptWithPassphrase(text: string, passphrase: string): Promise<string> {
  if (!passphrase) throw new Error('Passphrase is required.')
  const openpgp = await loadOpenPgp()
  const message = await openpgp.createMessage({ text })
  return String(await openpgp.encrypt({ message, passwords: [passphrase], format: 'armored' }))
}

export async function encryptKeyBackup(text: string, passphrase: string): Promise<string> {
  const openpgp = await loadOpenPgp()
  const message = await openpgp.createMessage({ text })
  return String(
    await openpgp.encrypt({
      message,
      passwords: [passphrase],
      format: 'armored',
      config: { aeadProtect: false, s2kType: openpgp.enums.s2k.argon2, s2kArgon2Params: { passes: 3, parallelism: 4, memoryExponent: 16 } },
    }),
  )
}

export async function decryptWithPassphrase(armoredMessage: string, passphrase: string): Promise<string> {
  const openpgp = await loadOpenPgp()
  const message = await openpgp.readMessage({ armoredMessage })
  const result = await openpgp.decrypt({ message, passwords: [passphrase], format: 'utf8' })
  return String(result.data)
}
