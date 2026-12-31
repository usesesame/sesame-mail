// @vitest-environment node
import * as openpgp from 'openpgp'
import { describe, expect, it, vi } from 'vitest'
import { JmapClient } from '../src/lib/jmap'
import { parseMime } from '../src/lib/mime'
import { decryptStart } from '../src/lib/pgp'
import { previewText } from '../src/lib/previews'

const bytes = (text: string) => new TextEncoder().encode(text)

describe('the start of a large message', () => {
  it('reads the subject of a large message from its first part', async () => {
    const pair = await openpgp.generateKey({ type: 'ecc', curve: 'curve25519Legacy', userIDs: [{ email: 'ada@example.test' }], format: 'object' })
    const noise = Array.from(crypto.getRandomValues(new Uint8Array(60_000)), (value) => value.toString(16).padStart(2, '0')).join('').replace(/.{76}/g, '$&\r\n')
    const message = await openpgp.createMessage({ binary: bytes(`Subject: Trip plans\r\nContent-Type: text/plain; charset=utf-8; hp="cipher"\r\n\r\nSee you there.\r\n${noise}`) })
    const armored = await openpgp.encrypt({ message, encryptionKeys: pair.publicKey, format: 'armored' })
    let sent = 0
    const pieces = new ReadableStream<Uint8Array>({
      pull(controller) {
        const piece = bytes(armored.slice(sent, sent + 4096))
        sent += piece.byteLength
        if (piece.byteLength) controller.enqueue(piece)
        else controller.close()
      },
    })
    const client = new JmapClient('https://mail.example.test/jmap/session', 'fictional')
    vi.spyOn(client as unknown as { requestBlob: () => Promise<Response> }, 'requestBlob').mockResolvedValue(new Response(pieces))
    const start = await client.downloadStart('blob-1', 32 * 1024)
    expect(sent).toBeLessThan(armored.length / 2)
    const body = parseMime(await decryptStart(start ?? '', pair.privateKey))
    expect(body.protectedSubject).toBe('Trip plans')
    expect(previewText(body)).toMatch(/^See you there\./)
  })
})
