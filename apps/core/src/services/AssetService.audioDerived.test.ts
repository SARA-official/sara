import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { Database } from '../config/database'

vi.mock('../config/env', () => ({
  env: { SARA_CORE_API_ONLY: true },
  DEMO_ASSET_PROCESSING_TENANT_ID: '00000000-0000-4000-8000-000000000001',
}))

const storage = vi.hoisted(() => ({
  upload: vi.fn(),
  download: vi.fn(),
  listBuckets: vi.fn(),
  createBucket: vi.fn(),
  remove: vi.fn(),
}))
const reactions = vi.hoisted(() => ({ register: vi.fn(), refresh: vi.fn() }))

vi.mock('../lib/auth', () => ({
  getSupabaseServiceClient: () => ({
    storage: {
      from: () => storage,
      listBuckets: storage.listBuckets,
      createBucket: storage.createBucket,
    },
  }),
}))
vi.mock('./prepared-metadata', () => ({
  preparedObjectRegistrationService: { registerAssetById: reactions.register },
}))
vi.mock('./KnowledgeJobService', () => ({
  getKnowledgeJobService: () => ({
    enqueueEntityRefresh: reactions.refresh,
    invalidatePrimaryEntity: vi.fn(async () => undefined),
  }),
}))

import {
  AssetNotFoundError,
  AssetService,
  StreamedAssetLimitError,
  displayFilename,
} from './AssetService'
import { Readable } from 'node:stream'
import { runWithDatabaseTenantContext } from './DatabaseTenantContext'

const TENANT = '00000000-0000-4000-8000-00000000000a'
const OWNER = '00000000-0000-4000-8000-00000000000b'
const AUDIO = '00000000-0000-4000-8000-00000000000c'
const VERSION = '00000000-0000-4000-8000-00000000000d'
const ROOT = '00000000-0000-4000-8000-0000000000f1'
const PIECES = '00000000-0000-4000-8000-0000000000f2'
const OLD = '00000000-0000-4000-8000-0000000000e1'
const NEXT_VERSION = '00000000-0000-4000-8000-0000000000e3'
const CAPTURE = '00000000-0000-4000-8000-0000000000c1'
const SLOT = '00000000-0000-4000-8000-0000000000c2'
const CAPTURE_PIECES = '00000000-0000-4000-8000-0000000000f4'
const captureRecording = {
  title: 'Notiz',
  original_filename: 'n.webm',
  work_capture_id: CAPTURE,
  work_capture_slot_id: SLOT,
  no_ai_usage: false,
}

function scriptedDb(
  options: {
    parent?: Record<string, unknown> | null
    existingDerived?: string[]
    folderStillUsed?: boolean
    /** A pieces folder that already holds stored pieces of this recording. */
    existingPiecesFolder?: string
    /** Stored derived files of a Work capture recording (found through the link column). */
    captureDerived?: Array<Record<string, unknown>>
    /** Current asset/version row returned while replacing an existing derived DAM file. */
    existingDerivedVersion?: Record<string, unknown>
    /** Return no row from the owner-scoped replacement lock lookup. */
    denyDerivedVersion?: boolean
    /** Return no row from the live capture-recording authorization recheck. */
    denyCaptureAuthorization?: boolean
    /** Inject an immutable-version insert failure before the current asset pointer can advance. */
    failDerivedVersionInsert?: boolean
  } = {}
) {
  const queries: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () =>
    ({
      executeQuery: async (query: CompiledQuery) => {
        queries.push(query)
        const statement = query.sql.toLowerCase()
        if (statement.startsWith('select') && statement.includes('from "work_capture"')) {
          return { rows: [{ id: CAPTURE }] }
        }
        if (
          statement.startsWith('select') &&
          statement.includes('from "assets" as "a" inner join "asset_versions" as "av"')
        ) {
          return {
            rows: options.denyDerivedVersion
              ? []
              : options.existingDerivedVersion
              ? [options.existingDerivedVersion]
              : (options.captureDerived ?? []),
          }
        }
        if (
          statement.startsWith('select') &&
          statement.includes('from "assets"') &&
          statement.includes('"processing_authorized_at"')
        ) {
          return { rows: options.denyCaptureAuthorization ? [] : [{ id: AUDIO }] }
        }
        if (statement.startsWith('select') && statement.includes('from "assets"')) {
          if (statement.includes('"read_only"'))
            return {
              rows: [
                {
                  id: AUDIO,
                  read_only: false,
                  work_capture_id: options.parent?.work_capture_id ?? null,
                  work_capture_slot_id: options.parent?.work_capture_slot_id ?? null,
                },
              ],
            }
          const parent =
            options.parent === undefined
              ? {
                  title: 'Jour fixe',
                  original_filename: 'jour-fixe.mp3',
                  work_capture_id: null,
                  work_capture_slot_id: null,
                  no_ai_usage: false,
                }
              : options.parent
          return { rows: parent ? [parent] : [] }
        }
        if (statement.startsWith('select') && statement.includes('from "asset_folders"')) {
          return { rows: [] }
        }
        if (statement.startsWith('insert into "asset_folders"')) {
          if (query.parameters.includes('Eingangskorb – Abschnitte'))
            return { rows: [{ id: CAPTURE_PIECES }] }
          return { rows: [{ id: query.parameters.includes(ROOT) ? PIECES : ROOT }] }
        }
        if (
          statement.startsWith('select') &&
          statement.includes('from "asset_sources" as "asrc"')
        ) {
          return {
            rows: (options.existingDerived ?? []).map((asset_id) => ({ asset_id })),
          }
        }
        if (statement.startsWith('select') && statement.includes('from "asset_versions"')) {
          return { rows: [{ max_version: 1 }] }
        }
        if (statement.startsWith('insert into "asset_versions"')) {
          if (options.failDerivedVersionInsert) throw new Error('version insert failed')
          return { rows: [{ id: NEXT_VERSION }] }
        }
        if (
          statement.startsWith('insert into "asset_sources"') &&
          options.existingDerived?.length
        ) {
          throw Object.assign(
            new Error('duplicate key value violates unique constraint asset_sources_source_key'),
            { code: '23505' }
          )
        }
        if (
          statement.startsWith('select') &&
          statement.includes('from "asset_folder_map" as "afm"')
        ) {
          if (statement.includes('as "folder_id"'))
            return {
              rows: options.existingPiecesFolder
                ? [{ folder_id: options.existingPiecesFolder }]
                : [],
            }
          if (statement.includes('inner join "asset_folders"')) return { rows: [{ id: PIECES }] }
          return { rows: options.folderStillUsed ? [{ id: 'other' }] : [] }
        }
        if (statement.startsWith('update "assets"') && statement.includes('returning'))
          return { rows: [{ id: AUDIO }] }
        return { rows: [] }
      },
      // eslint-disable-next-line require-yield
      streamQuery: async function* () {
        throw new Error('streaming is not used here')
      },
    }) as never
  const db = new Kysely<Database>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (instance) => new PostgresIntrospector(instance),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  const sqlOf = (prefix: string) =>
    queries.filter((query) => query.sql.toLowerCase().startsWith(prefix))
  return { db, queries, sqlOf }
}

const asOwner = <T>(fn: () => Promise<T>) =>
  runWithDatabaseTenantContext({ tenantId: TENANT, userId: OWNER }, fn)

const piece = {
  tenantId: TENANT,
  userId: OWNER,
  audioAssetId: AUDIO,
  audioVersionId: VERSION,
  key: 'segment:0-600000:text',
  placement: 'segment' as const,
  filename: 'segment-01_00-00-00.txt',
  mime: 'text/plain',
  bytes: Buffer.from('Guten Morgen.'),
  description: 'Transcript of piece 1 of 3.',
}

describe('AssetService files derived from a recording', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    storage.upload.mockResolvedValue({ data: {}, error: null })
    storage.remove.mockResolvedValue({ data: [], error: null })
    storage.listBuckets.mockResolvedValue({ data: [{ name: 'assets' }], error: null })
    storage.createBucket.mockResolvedValue({ data: {}, error: null })
  })

  it('stores a piece as a DAM asset of the owner, linked to the recording, in the pieces folder', async () => {
    const { db, sqlOf } = scriptedDb()
    const service = new AssetService(db)
    const stored = await asOwner(() => service.storeAudioDerivedAsset(piece))
    expect(stored).toMatchObject({ folder_id: PIECES, reused: false })

    // Two folders: the root, and below it the folder named after the recording.
    const folders = sqlOf('insert into "asset_folders"')
    expect(folders.map((query) => query.parameters)).toEqual([
      [TENANT, null, 'Audio-Transkripte', OWNER],
      // The folder belongs to this recording alone: its name ends with the short asset id.
      [TENANT, ROOT, 'Jour fixe – Abschnitte (00000000)', OWNER],
    ])
    // Same tenant and owner as the recording, read-only.
    const asset = sqlOf('insert into "assets"')[0]!
    expect(asset.parameters).toEqual(expect.arrayContaining([TENANT, OWNER, 'text/plain', true]))
    // Derived-from link through asset_sources, keyed by recording version and piece.
    expect(sqlOf('insert into "asset_sources"')[0]!.parameters).toEqual([
      stored!.asset_id,
      'sara',
      null,
      `audio_transcript:${VERSION}:segment:0-600000:text`,
      'asset',
      AUDIO,
    ])
    expect(sqlOf('insert into "asset_folder_map"')[0]!.parameters).toEqual([
      stored!.asset_id,
      PIECES,
    ])
    // Nothing reacts to it: no processing job, no registration, no knowledge refresh.
    expect(sqlOf('insert into "asset_processing_jobs"')).toHaveLength(0)
    await new Promise((resolve) => setImmediate(resolve))
    expect(reactions.register).not.toHaveBeenCalled()
    expect(reactions.refresh).not.toHaveBeenCalled()
  })

  it('does not name the pieces folder, which everybody sees, after a recording from a mail', async () => {
    const { db, sqlOf } = scriptedDb({ parent: { title: 'Vertraulich', original_filename: 'v.mp3', no_ai_usage: false, from_mail: true } })
    await asOwner(() => new AssetService(db).storeAudioDerivedAsset(piece))
    expect(sqlOf('insert into "asset_folders"')[1]!.parameters).toEqual([TENANT, ROOT, 'Mailanhang – Abschnitte (00000000)', OWNER])
  })

  it('keeps a recording in the folder its stored pieces are already in', async () => {
    const LEGACY = '00000000-0000-4000-8000-0000000000f3'
    const { db, sqlOf } = scriptedDb({ existingPiecesFolder: LEGACY })
    const stored = await asOwner(() => new AssetService(db).storeAudioDerivedAsset(piece))
    expect(stored).toMatchObject({ folder_id: LEGACY, reused: false })
    // Only the root folder is ensured; no second pieces folder is created for the recording.
    expect(sqlOf('insert into "asset_folders"').map((query) => query.parameters)).toEqual([
      [TENANT, null, 'Audio-Transkripte', OWNER],
    ])
    expect(sqlOf('insert into "asset_folder_map"')[0]!.parameters).toEqual([
      stored!.asset_id,
      LEGACY,
    ])
  })

  it('keeps an existing piece and versions an existing transcript without replacing its provenance key', async () => {
    const kept = scriptedDb({ existingDerived: [OLD] })
    const keptResult = await asOwner(() => new AssetService(kept.db).storeAudioDerivedAsset(piece))
    expect(keptResult).toMatchObject({ asset_id: OLD, reused: true })
    expect(storage.upload).not.toHaveBeenCalled()

    const replaced = scriptedDb({
      existingDerived: [OLD],
      existingDerivedVersion: {
        asset_id: OLD,
        current_version: 1,
        metadata: { source: 'audio_transcription_derived' },
      },
    })
    const result = await asOwner(() =>
      new AssetService(replaced.db).storeAudioDerivedAsset({
        ...piece,
        key: 'transcript',
        placement: 'transcript',
        filename: 'Jour fixe.transcript.md',
        mime: 'text/markdown',
        replace: true,
      })
    )
    expect(result).toEqual({ asset_id: OLD, folder_id: ROOT, reused: false })
    const nextVersion = replaced.sqlOf('insert into "asset_versions"')[0]!
    expect(nextVersion.parameters).toEqual(
      expect.arrayContaining([OLD, 2, 'Jour fixe.transcript.md', 'text/markdown', OWNER])
    )
    expect(JSON.stringify(nextVersion.parameters)).toContain('audio_transcription_derived')
    expect(replaced.sqlOf('update "assets"')).toHaveLength(1)
    expect(replaced.sqlOf('update "assets"')[0]!.parameters).toContain(2)
    // A duplicate insert would violate Schema V1's unique provenance key. The mock enforces
    // that collision; replacement succeeds because it keeps the existing asset_sources row.
    expect(replaced.sqlOf('insert into "asset_sources"')).toHaveLength(0)
    expect(replaced.sqlOf('insert into "assets"')).toHaveLength(0)
    expect(replaced.sqlOf('update "asset_versions"')).toHaveLength(0)
    expect(replaced.sqlOf('update "assets"')[0]!.parameters).toEqual(
      expect.arrayContaining([OLD, TENANT, OWNER])
    )
    expect(storage.upload).toHaveBeenCalledOnce()
    expect(storage.remove).not.toHaveBeenCalled()
  })

  it('preserves capture-derived metadata while replacing the current transcript version', async () => {
    const derivedKey = `audio_transcript:${VERSION}:transcript`
    const { db, queries, sqlOf } = scriptedDb({
      parent: captureRecording,
      captureDerived: [
        {
          asset_id: OLD,
          current_version: 1,
          metadata: { source: 'audio_transcription_derived', audio_derived_key: derivedKey },
        },
      ],
    })
    const stored = await asOwner(() =>
      new AssetService(db).storeAudioDerivedAsset({
        ...piece,
        key: 'transcript',
        placement: 'transcript',
        filename: 'Notiz.transcript.md',
        mime: 'text/markdown',
        replace: true,
      })
    )
    expect(stored).toEqual({ asset_id: OLD, folder_id: ROOT, reused: false })
    const version = sqlOf('insert into "asset_versions"')[0]!
    expect(version.parameters).toEqual(expect.arrayContaining([OLD, 2]))
    expect(JSON.stringify(version.parameters)).toContain(derivedKey)
    expect(sqlOf('insert into "assets"')).toHaveLength(0)
    expect(sqlOf('update "assets"')[0]!.parameters).toContain(2)
    expect(sqlOf('insert into "asset_folder_map"')).toHaveLength(0)
    const captureLock = queries.find((query) => query.sql.includes('from "work_capture"'))!
    expect(captureLock.sql).toContain('"owner_user_id" =')
    expect(captureLock.sql).toContain('"deleted_at" is null')
    const recordingCheck = queries.find((query) =>
      query.sql.includes('"processing_authorized_at" is not null')
    )!
    expect(recordingCheck.parameters).toEqual(expect.arrayContaining([AUDIO, TENANT, OWNER, CAPTURE]))
  })

  it('does not replace a capture-derived transcript after processing consent is withdrawn', async () => {
    const derivedKey = `audio_transcript:${VERSION}:transcript`
    const denied = scriptedDb({
      parent: captureRecording,
      captureDerived: [
        {
          asset_id: OLD,
          current_version: 1,
          metadata: { source: 'audio_transcription_derived', audio_derived_key: derivedKey },
        },
      ],
      denyCaptureAuthorization: true,
    })

    await expect(
      asOwner(() =>
        new AssetService(denied.db).storeAudioDerivedAsset({
          ...piece,
          key: 'transcript',
          placement: 'transcript',
          filename: 'Notiz.transcript.md',
          mime: 'text/markdown',
          replace: true,
        })
      )
    ).rejects.toBeInstanceOf(AssetNotFoundError)

    expect(storage.upload).not.toHaveBeenCalled()
    expect(denied.sqlOf('insert into "asset_versions"')).toHaveLength(0)
    expect(denied.sqlOf('update "assets"')).toHaveLength(0)
  })

  it('denies a replacement when the owner-scoped asset row is no longer readable', async () => {
    const denied = scriptedDb({
      existingDerived: [OLD],
      denyDerivedVersion: true,
    })

    await expect(
      asOwner(() =>
        new AssetService(denied.db).storeAudioDerivedAsset({
          ...piece,
          key: 'transcript',
          placement: 'transcript',
          filename: 'Jour fixe.transcript.md',
          mime: 'text/markdown',
          replace: true,
        })
      )
    ).rejects.toBeInstanceOf(AssetNotFoundError)

    const lock = denied.queries.find(
      (query) =>
        query.sql.toLowerCase().includes('from "assets" as "a" inner join "asset_versions"') &&
        query.sql.toLowerCase().includes('for update')
    )!
    expect(lock.sql).toContain('"a"."tenant_id" =')
    expect(lock.sql).toContain('"a"."owner_id" =')
    expect(lock.sql).toContain('"a"."deleted_at" is null')
    expect(lock.parameters).toEqual(expect.arrayContaining([OLD, TENANT, OWNER]))
    expect(storage.upload).not.toHaveBeenCalled()
    expect(denied.sqlOf('insert into "asset_versions"')).toHaveLength(0)
    expect(denied.sqlOf('update "assets"')).toHaveLength(0)
  })

  it('leaves the current transcript version in place when adding its replacement version fails', async () => {
    const replaced = scriptedDb({
      existingDerived: [OLD],
      existingDerivedVersion: {
        asset_id: OLD,
        current_version: 1,
        metadata: { source: 'audio_transcription_derived' },
      },
      failDerivedVersionInsert: true,
    })

    await expect(
      asOwner(() =>
        new AssetService(replaced.db).storeAudioDerivedAsset({
          ...piece,
          key: 'transcript',
          placement: 'transcript',
          filename: 'Jour fixe.transcript.md',
          mime: 'text/markdown',
          replace: true,
        })
      )
    ).rejects.toThrow('version insert failed')

    expect(replaced.sqlOf('update "assets"')).toHaveLength(0)
    expect(replaced.sqlOf('update "asset_versions"')).toHaveLength(0)
    expect(replaced.sqlOf('insert into "asset_sources"')).toHaveLength(0)
    expect(storage.remove).toHaveBeenCalledOnce()
    expect(storage.remove.mock.calls[0]?.[0][0]).toContain(`/asset/${OLD}/v/2/`)
  })

  it('stores a piece of a Work capture recording inside that capture, without a slot and without a provenance row', async () => {
    const { db, sqlOf } = scriptedDb({ parent: captureRecording })
    const stored = await asOwner(() => new AssetService(db).storeAudioDerivedAsset(piece))
    expect(stored).toMatchObject({ folder_id: CAPTURE_PIECES, reused: false })

    // The asset joins the capture and is linked to the recording; that is its whole privacy.
    const asset = sqlOf('insert into "assets"')[0]!
    expect(asset.sql).toContain('"work_capture_id"')
    expect(asset.sql).toContain('"work_capture_derived_from_asset_id"')
    expect(asset.sql).not.toContain('"work_capture_slot_id"')
    expect(asset.parameters).toEqual(expect.arrayContaining([TENANT, OWNER, CAPTURE, AUDIO, true]))
    // The piece name carries the recording, because every capture shares one pieces folder.
    expect(asset.parameters).toContain('00000000_segment-01_00-00-00.txt')
    // The key is kept on the version; the capture purge would never finish with a provenance row.
    const version = sqlOf('insert into "asset_versions"')[0]!
    expect(JSON.stringify(version.parameters)).toContain(
      `audio_transcript:${VERSION}:segment:0-600000:text`
    )
    expect(sqlOf('insert into "asset_sources"')).toHaveLength(0)
    // A neutral folder: nothing visible to the workspace names the private recording.
    expect(sqlOf('insert into "asset_folders"').map((query) => query.parameters)).toEqual([
      [TENANT, null, 'Audio-Transkripte', OWNER],
      [TENANT, ROOT, 'Eingangskorb – Abschnitte', OWNER],
    ])
    expect(sqlOf('insert into "asset_folder_map"')[0]!.parameters).toEqual([
      stored!.asset_id,
      CAPTURE_PIECES,
    ])
    expect(sqlOf('insert into "asset_processing_jobs"')).toHaveLength(0)
    await new Promise((resolve) => setImmediate(resolve))
    expect(reactions.register).not.toHaveBeenCalled()
  })

  it('finds the stored pieces of a Work capture recording again and keeps them', async () => {
    const stored = scriptedDb({
      parent: captureRecording,
      captureDerived: [
        {
          derived_key: `audio_transcript:${VERSION}:segment:0-600000:text`,
          asset_id: OLD,
          asset_version_id: 'v1',
          mime: 'text/plain',
          storage_bucket: 'assets',
          storage_path: 'p/1',
        },
      ],
    })
    const service = new AssetService(stored.db)
    expect(await asOwner(() => service.listAudioDerivedAssets(piece))).toEqual([
      {
        key: 'segment:0-600000:text',
        asset_id: OLD,
        asset_version_id: 'v1',
        mime: 'text/plain',
        storage_bucket: 'assets',
        storage_path: 'p/1',
      },
    ])
    // The lookup goes through the link column and the key on the version, not asset_sources.
    const lookup = stored.queries.find((query) =>
      query.sql.includes('"a"."work_capture_derived_from_asset_id"')
    )!
    expect(lookup.sql).toContain("av.metadata ->> 'audio_derived_key'")
    expect(lookup.parameters).toEqual(expect.arrayContaining([TENANT, AUDIO]))
    expect(stored.queries.some((query) => query.sql.includes('"asset_sources"'))).toBe(false)

    const kept = await asOwner(() => service.storeAudioDerivedAsset(piece))
    expect(kept).toMatchObject({ asset_id: OLD, reused: true })
    expect(storage.upload).not.toHaveBeenCalled()
  })

  it('derives nothing from a derived file or from a recording with AI use switched off', async () => {
    for (const parent of [
      // A capture asset without a slot is itself a derived file.
      { ...captureRecording, work_capture_slot_id: null },
      { ...captureRecording, no_ai_usage: true },
    ]) {
      const { db, sqlOf } = scriptedDb({ parent })
      const service = new AssetService(db)
      expect(await asOwner(() => service.storeAudioDerivedAsset(piece))).toBeNull()
      expect(await asOwner(() => service.listAudioDerivedAssets(piece))).toEqual([])
      expect(sqlOf('insert')).toHaveLength(0)
    }
    expect(storage.upload).not.toHaveBeenCalled()
  })

  it('names the capture link column only for a capture recording', async () => {
    // Every other recording writes the statements it always wrote, whether or not the column
    // exists yet.
    const { db, queries } = scriptedDb()
    const service = new AssetService(db)
    await asOwner(() => service.storeAudioDerivedAsset(piece))
    await asOwner(() => service.listAudioDerivedAssets(piece))
    await asOwner(() =>
      service.softDeleteAsset({ tenant_id: TENANT, actor_id: OWNER, asset_id: AUDIO })
    )
    expect(
      queries.some((query) => query.sql.includes('work_capture_derived_from_asset_id'))
    ).toBe(false)
  })

  it('deleting a capture recording takes its derived files along and leaves the shared folder', async () => {
    const { db, sqlOf } = scriptedDb({
      parent: captureRecording,
      captureDerived: [{ asset_id: OLD }, { asset_id: 'e2' }],
    })
    await asOwner(() =>
      new AssetService(db).softDeleteAsset({ tenant_id: TENANT, actor_id: OWNER, asset_id: AUDIO })
    )
    const assetUpdates = sqlOf('update "assets"')
    expect(assetUpdates).toHaveLength(2)
    expect(assetUpdates[1]!.parameters).toEqual(
      expect.arrayContaining(['deleted', TENANT, OLD, 'e2'])
    )
    expect(sqlOf('update "asset_folders"')).toHaveLength(0)
  })

  it("refuses another user and a recording that is not the caller's", async () => {
    const foreign = scriptedDb()
    await expect(
      runWithDatabaseTenantContext({ tenantId: TENANT, userId: 'someone-else' }, () =>
        new AssetService(foreign.db).storeAudioDerivedAsset(piece)
      )
    ).rejects.toBeInstanceOf(AssetNotFoundError)
    expect(foreign.queries).toHaveLength(0)
    const missing = scriptedDb({ parent: null })
    await expect(
      asOwner(() => new AssetService(missing.db).storeAudioDerivedAsset(piece))
    ).rejects.toBeInstanceOf(AssetNotFoundError)
  })

  it('deleting the recording removes its derived files and the emptied pieces folder', async () => {
    const { db, sqlOf } = scriptedDb({ existingDerived: [OLD, 'e2'] })
    await asOwner(() =>
      new AssetService(db).softDeleteAsset({ tenant_id: TENANT, actor_id: OWNER, asset_id: AUDIO })
    )
    const assetUpdates = sqlOf('update "assets"')
    // The recording itself, then its derived files in one statement.
    expect(assetUpdates).toHaveLength(2)
    expect(assetUpdates[1]!.parameters).toEqual(
      expect.arrayContaining(['deleted', TENANT, OLD, 'e2'])
    )
    const folder = sqlOf('update "asset_folders"')
    expect(folder).toHaveLength(1)
    expect(folder[0]!.parameters).toEqual(expect.arrayContaining([PIECES, TENANT]))
  })

  it('keeps a pieces folder that still holds other files', async () => {
    const { db, sqlOf } = scriptedDb({ existingDerived: [OLD], folderStillUsed: true })
    await asOwner(() =>
      new AssetService(db).softDeleteAsset({ tenant_id: TENANT, actor_id: OWNER, asset_id: AUDIO })
    )
    expect(sqlOf('update "asset_folders"')).toHaveLength(0)
  })

  it('creates a missing bucket without a size limit of its own', async () => {
    storage.listBuckets.mockResolvedValue({ data: [], error: null })
    const { db } = scriptedDb()
    await asOwner(() => new AssetService(db).storeAudioDerivedAsset(piece))
    expect(storage.createBucket).toHaveBeenCalledWith('assets', { public: false })
  })
})

describe('AssetService streamed upload: limit and name', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    storage.listBuckets.mockResolvedValue({ data: [{ name: 'assets' }], error: null })
    storage.createBucket.mockResolvedValue({ data: {}, error: null })
  })
  const upload = (stream: Readable, maxBytes: number) => {
    // The service ends the source with the failure; the upload route's stream listens for it.
    stream.on('error', () => undefined)
    return new AssetService(scriptedDb().db).createGeneratedAssetFromStream({
      tenant_id: TENANT,
      owner_id: OWNER,
      filename: 'QA Audio-Präsentation.mp3',
      mime: 'audio/mpeg',
      stream,
      max_bytes: maxBytes,
      audit_source: 'test',
    } as never)
  }
  /** Reads the body the way the storage client does, and reports a broken stream its own way. */
  const consume = (how: 'answers' | 'throws') => async (_path: string, body: Readable) => {
    try {
      for await (const _chunk of body) {
        // drained
      }
    } catch {
      if (how === 'throws') throw new TypeError('fetch failed')
      return { data: null, error: { message: 'fetch failed' } }
    }
    return { data: {}, error: null }
  }

  it.each(['answers', 'throws'] as const)(
    'reports a file beyond the limit as the limit when the storage client %s "fetch failed"',
    async (how) => {
      storage.upload.mockImplementation(consume(how))
      const attempt = upload(Readable.from([Buffer.alloc(700), Buffer.alloc(700)]), 1000)
      await expect(attempt).rejects.toBeInstanceOf(StreamedAssetLimitError)
      await expect(attempt).rejects.toMatchObject({
        code: 'UPLOAD_STREAM_LIMIT_EXCEEDED',
        limitBytes: 1000,
      })
    }
  )

  it('keeps a storage failure that is not about the limit as what it is', async () => {
    storage.upload.mockResolvedValue({ data: null, error: { message: 'bucket unavailable' } })
    const attempt = upload(Readable.from([Buffer.alloc(10)]), 1000)
    await expect(attempt).rejects.toThrow('bucket unavailable')
    await expect(attempt).rejects.not.toBeInstanceOf(StreamedAssetLimitError)
  })

  it('keeps the name people gave a file and replaces only what a path cannot hold', () => {
    expect(displayFilename('QA Audio-Präsentation 10-09 – Größe.mp3', 'x')).toBe(
      'QA Audio-Präsentation 10-09 – Größe.mp3'
    )
    expect(displayFilename('  a/b\\c:d*e?.mp3 ', 'x')).toBe('a-b-c-d-e-.mp3')
    expect(displayFilename('   ', 'file-1.bin')).toBe('file-1.bin')
    // Composed and decomposed umlauts are the same name.
    expect(displayFilename('Pra\u0308sentation.mp3', 'x')).toBe('Präsentation.mp3')
  })
})
