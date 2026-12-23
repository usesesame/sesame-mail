export const MAX_KEY_FILE_BYTES = 64 * 1024

const PRIVATE_BLOCK = /-----BEGIN PGP PRIVATE KEY BLOCK-----[\s\S]+?-----END PGP PRIVATE KEY BLOCK-----/

export class KeyFileError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'KeyFileError'
  }
}

export function privateKeyFrom(text: string): string {
  const block = PRIVATE_BLOCK.exec(text)?.[0]
  if (block) return block
  if (text.includes('-----BEGIN PGP PUBLIC KEY BLOCK-----')) {
    throw new KeyFileError("That's your public key. Choose the private key file, usually named sesame-mail-private-key.asc.")
  }
  throw new KeyFileError("That isn't a private key. Choose the .asc file you downloaded when you made your key.")
}

export async function readKeyFile(file: Pick<Blob, 'size' | 'text'>): Promise<string> {
  if (file.size > MAX_KEY_FILE_BYTES) throw new KeyFileError('That file is too large to be a key. Choose the .asc file you downloaded.')
  let text: string
  try {
    text = await file.text()
  } catch {
    throw new KeyFileError("That file couldn't be read. Try choosing it again.")
  }
  return privateKeyFrom(text)
}
