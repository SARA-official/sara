import { Parser, type ReadEntry } from 'tar'

import type { ArchiveEntry, ArchiveEntryType, ArchiveReaderPort, StagedArchivePort } from './types'

type ParserEvent =
  | { readonly kind: 'entry'; readonly entry: ReadEntry }
  | { readonly kind: 'end' }
  | { readonly kind: 'error'; readonly error: Error }

class ParserFailure {
  private resolve!: (error: Error) => void
  readonly promise = new Promise<Error>((resolve) => {
    this.resolve = resolve
  })
  private failed = false

  fail(error: Error): void {
    if (this.failed) return
    this.failed = true
    this.resolve(error)
  }
}

const archiveType = (type: ReadEntry['type']): ArchiveEntryType => {
  switch (type) {
    case 'File':
    case 'OldFile':
    case 'ContiguousFile':
      return 'file'
    case 'Directory':
      return 'directory'
    case 'SymbolicLink':
      return 'symbolic_link'
    case 'Link':
      return 'hard_link'
    case 'CharacterDevice':
      return 'character_device'
    case 'BlockDevice':
      return 'block_device'
    case 'FIFO':
      return 'fifo'
    default:
      return 'unsupported'
  }
}

class TarArchiveEntry implements ArchiveEntry {
  readonly path: string
  readonly type: ArchiveEntryType
  readonly size: number
  /** Per-entry compressed sizes are not represented by tar; importer enforces archive-wide ratio. */
  readonly compressedSize: number
  private opened = false

  constructor(
    private readonly entry: ReadEntry,
    private readonly parserFailure: ParserFailure
  ) {
    this.path = entry.path
    this.type = archiveType(entry.type)
    this.size = entry.size
    this.compressedSize = entry.size
  }

  async *open(): AsyncIterable<Uint8Array> {
    if (this.opened) throw new Error('Tar entry content may only be consumed once.')
    this.opened = true
    const iterator = this.entry[Symbol.asyncIterator]()
    while (true) {
      const outcome = await Promise.race([
        iterator.next().then((value) => ({ kind: 'entry' as const, value })),
        this.parserFailure.promise.then((error) => ({ kind: 'error' as const, error })),
      ])
      if (outcome.kind === 'error') throw outcome.error
      if (outcome.value.done) break
      yield Buffer.from(outcome.value.value)
    }
  }
}

/** Streaming tar@7 parser. It never extracts paths itself; validated bytes flow into the store. */
export class TarGzipArchiveReader implements ArchiveReaderPort {
  async *entries(archive: StagedArchivePort): AsyncIterable<ArchiveEntry> {
    const queue: ParserEvent[] = []
    const parserFailure = new ParserFailure()
    let wake: (() => void) | null = null
    let terminated = false
    const push = (event: ParserEvent): void => {
      queue.push(event)
      wake?.()
      wake = null
    }
    const parser = new Parser({ strict: true })
    parser.on('entry', (entry: ReadEntry) => push({ kind: 'entry', entry }))
    const finish = (): void => {
      terminated = true
      push({ kind: 'end' })
    }
    parser.on('end', finish)
    parser.on('close', finish)
    const fail = (error: Error): void => {
      terminated = true
      parserFailure.fail(error)
      push({ kind: 'error', error })
    }
    parser.on('error', fail)
    parser.on('abort', fail)

    let cancelled = false
    const pumping = (async (): Promise<void> => {
      try {
        for await (const chunk of archive.open()) {
          if (cancelled) break
          parser.write(Buffer.from(chunk))
        }
        if (!cancelled) parser.end()
      } catch (error) {
        parser.abort(error instanceof Error ? error : new Error('Archive stream failed.'))
      }
    })()

    try {
      while (true) {
        if (queue.length === 0) {
          await new Promise<void>((resolve) => {
            wake = resolve
          })
        }
        const event = queue.shift()
        if (event === undefined) continue
        if (event.kind === 'error') throw event.error
        if (event.kind === 'end') break
        yield new TarArchiveEntry(event.entry, parserFailure)
      }
      await pumping
    } finally {
      cancelled = true
      if (!terminated) parser.abort(new Error('Archive reader closed.'))
      await pumping
    }
  }
}
