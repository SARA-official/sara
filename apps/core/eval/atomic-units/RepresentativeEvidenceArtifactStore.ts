import { createHash, randomUUID } from 'node:crypto'
import { link, mkdir, open, readFile, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, resolve } from 'node:path'

const MAX_REPRESENTATIVE_ARTIFACT_BYTES = 32 * 1024 * 1024

const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex')

export interface RepresentativeArtifactRef {
  readonly path: string
  readonly sha256_path: string
  readonly bytes: number
  readonly file_hash: string
}

function isAlreadyExists(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'EEXIST'
}

async function writeImmutableFile(path: string, content: string): Promise<void> {
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`
  try {
    await writeFile(temporary, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    const handle = await open(temporary, 'r')
    try {
      await handle.sync()
    } finally {
      await handle.close()
    }
    try {
      await link(temporary, path)
    } catch (error) {
      if (!isAlreadyExists(error)) throw error
      const existing = await readFile(path, 'utf8')
      if (existing !== content) {
        throw new Error('Immutable artifact already exists with different content.')
      }
    }
  } finally {
    await rm(temporary, { force: true })
  }
}

export async function writeImmutableRepresentativeArtifact(input: {
  readonly path: string
  readonly value: object
}): Promise<RepresentativeArtifactRef> {
  const path = resolve(input.path)
  const content = `${JSON.stringify(input.value, null, 2)}\n`
  const bytes = Buffer.byteLength(content, 'utf8')
  if (bytes > MAX_REPRESENTATIVE_ARTIFACT_BYTES) {
    throw new Error(`Representative artifact exceeds ${MAX_REPRESENTATIVE_ARTIFACT_BYTES} bytes.`)
  }
  await mkdir(dirname(path), { recursive: true })
  const fileHash = sha256(content)
  const hashPath = `${path}.sha256`
  await writeImmutableFile(path, content)
  await writeImmutableFile(hashPath, `${fileHash}  ${basename(path)}\n`)
  const persisted = await readFile(path, 'utf8')
  if (sha256(persisted) !== fileHash) {
    throw new Error('Representative artifact verification failed.')
  }
  return { path, sha256_path: hashPath, bytes, file_hash: fileHash }
}
