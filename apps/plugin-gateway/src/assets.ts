import { constants } from 'node:fs'
import { lstat, open, stat } from 'node:fs/promises'
import { join } from 'node:path'

/**
 * Read-only access to immutable asset bytes, addressed by the SHA-256 of the file content. The
 * gateway never trusts this port for integrity: it re-hashes every byte it is given before sending
 * anything, so a tampered or substituted blob costs availability, never integrity.
 */
export interface AssetSource {
  /** Bytes of the blob with this content hash, or `null` when absent or unreadable. */
  read(contentSha256: string, maxBytes: number): Promise<Uint8Array | null>
  /** Whether the store is currently usable; drives `/readyz`. */
  ready(): Promise<boolean>
}

const SHA256 = /^[a-f0-9]{64}$/u

/**
 * Store layout: `<root>/<first two hex>/<64 hex>`. The gateway opens the final component with
 * `O_NOFOLLOW`, requires the fan-out directory to be a real directory, and never writes.
 */
export class FileAssetSource implements AssetSource {
  readonly #root: string

  constructor(root: string) {
    this.#root = root
  }

  async ready(): Promise<boolean> {
    try {
      return (await stat(this.#root)).isDirectory()
    } catch {
      return false
    }
  }

  async read(contentSha256: string, maxBytes: number): Promise<Uint8Array | null> {
    if (!SHA256.test(contentSha256)) return null
    const directory = join(this.#root, contentSha256.slice(0, 2))
    try {
      const directoryStat = await lstat(directory)
      if (!directoryStat.isDirectory()) return null
    } catch {
      return null
    }
    let handle
    try {
      // O_NONBLOCK: a FIFO or device node in the store must not park a libuv thread in open().
      handle = await open(
        join(directory, contentSha256),
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
      )
    } catch {
      return null
    }
    try {
      const fileStat = await handle.stat()
      if (!fileStat.isFile() || fileStat.size > maxBytes) return null
      const buffer = Buffer.alloc(fileStat.size)
      let offset = 0
      while (offset < buffer.length) {
        const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset)
        if (bytesRead === 0) break
        offset += bytesRead
      }
      if (offset !== buffer.length) return null
      return buffer
    } catch {
      return null
    } finally {
      await handle.close()
    }
  }
}
