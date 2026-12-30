import type { SealedKeyBackup } from './accountApi'
import { normalizeFingerprint } from './keySession'
import { decryptWithPassphrase, encryptKeyBackup } from './pgp'

export const MIN_BACKUP_PASSPHRASE = 16
const MIN_DIFFERENT_CHARACTERS = 8
const MIN_LEFT_CHARACTERS = 12
const GUESSED_FIRST = ['sesame', 'password', 'passphrase', 'letmein', 'iloveyou', 'welcome']
const RUNS = ['abcdefghijklmnopqrstuvwxyz', '01234567890', 'qwertyuiop', 'asdfghjkl', 'zxcvbnm']
const RUN_LENGTH = 4
const CHECKED_CHARACTERS = 128

export type KeyBackupState = 'none' | 'loading' | 'saved' | 'missing' | 'failed'

function withoutRuns(text: string): string {
  let left = text
  for (const run of RUNS) {
    for (const line of [run, [...run].reverse().join('')]) {
      for (let length = line.length; length >= RUN_LENGTH; length -= 1) {
        for (let start = 0; start + length <= line.length; start += 1) left = left.replaceAll(line.slice(start, start + length), '')
      }
    }
  }
  return left
}

export function passphraseProblem(passphrase: string, account = ''): string {
  if (passphrase.trim().length < MIN_BACKUP_PASSPHRASE) return `Use at least ${MIN_BACKUP_PASSPHRASE} characters. Four unrelated words work well.`
  const [name, domain] = account.toLowerCase().split('@')
  let rest = passphrase.slice(0, CHECKED_CHARACTERS).toLowerCase()
  for (const known of [name, domain, ...GUESSED_FIRST]) if (known && known.length > 3) rest = rest.replaceAll(known, '')
  rest = withoutRuns(rest.replace(/\s/g, '')).replace(/(.{3,})(?=.*\1)/g, '')
  if (rest.length < MIN_LEFT_CHARACTERS || new Set(rest).size < MIN_DIFFERENT_CHARACTERS) return 'This is too easy to guess. Try four unrelated words.'
  return ''
}

export function backupMatches(backup: SealedKeyBackup, fingerprint: string): boolean {
  return Boolean((backup.sealed || backup.needsConfirmation) && backup.fingerprint && fingerprint) && normalizeFingerprint(backup.fingerprint ?? '') === normalizeFingerprint(fingerprint)
}

export async function sealKeyBackup(lockedKey: string, account: string, fingerprint: string, passphrase: string): Promise<string> {
  const problem = passphraseProblem(passphrase, account)
  if (problem) throw new Error(problem)
  return encryptKeyBackup(JSON.stringify({ v: 1, account: account.trim().toLowerCase(), fingerprint: normalizeFingerprint(fingerprint), key: lockedKey }), passphrase)
}

export async function openKeyBackup(sealed: string, account: string, fingerprint: string, passphrase: string): Promise<string | null> {
  try {
    const content = JSON.parse(await decryptWithPassphrase(sealed, passphrase)) as { v?: unknown; account?: unknown; fingerprint?: unknown; key?: unknown }
    if (content.v !== 1 || content.account !== account.trim().toLowerCase() || content.fingerprint !== normalizeFingerprint(fingerprint)) return null
    return typeof content.key === 'string' ? content.key : null
  } catch {
    return null
  }
}
