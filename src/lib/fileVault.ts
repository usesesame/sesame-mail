export class FileVault {
  private readonly files = new Map<string, Uint8Array>()

  set(id: string, data: Uint8Array): void {
    this.files.set(id, data)
  }

  get(id: string): Uint8Array | undefined {
    return this.files.get(id)
  }

  dropPrefix(prefix: string): void {
    for (const key of [...this.files.keys()]) if (key.startsWith(prefix)) this.files.delete(key)
  }

  clear(): void {
    this.files.clear()
  }

  get size(): number {
    return this.files.size
  }
}
