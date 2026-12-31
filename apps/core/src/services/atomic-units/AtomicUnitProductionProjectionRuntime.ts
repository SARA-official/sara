import type { Kysely } from 'kysely'

import type { Database } from '../../config/database'
import { KnowledgeRecordService } from '../KnowledgeRecordService'
import { KyselyAtomicUnitCurrentProjectionProvider } from './AtomicUnitCurrentProjectionStore'
import { AtomicUnitPersistedCompatibilityWriter } from './AtomicUnitPersistedCompatibilityWriter'
import type { AtomicUnitProjectionRequest } from './AtomicUnitProjectionContracts'
import { AtomicUnitProjectionRenderer } from './AtomicUnitProjectionRenderer'
import { AtomicUnitProjectionService } from './AtomicUnitProjectionService'
import type { AtomicUnitProjectionDatabase } from './AtomicUnitProjectionSelectionStore'
import { KyselyAtomicUnitProjectionPersistence } from './AtomicUnitProjectionStore'
import {
  KyselyAtomicUnitProjectionWriterControlReader,
  PersistentAtomicUnitKnowledgeWriterFence,
} from './AtomicUnitProjectionWriterControl'

export interface AtomicUnitProductionProjectionRuntime {
  readonly projection: Pick<AtomicUnitProjectionService, 'materialize'>
  readonly compatibilityWriter: AtomicUnitPersistedCompatibilityWriter
  readonly writerControl: PersistentAtomicUnitKnowledgeWriterFence
  readonly knowledgeRecords: KnowledgeRecordService
}

export interface AtomicUnitProductionProjectionRuntimeOptions {
  readonly projectionHashKey?: string | Buffer
}

export function createAtomicUnitProductionProjectionRuntime(
  db: Kysely<Database>,
  options: AtomicUnitProductionProjectionRuntimeOptions = {}
): AtomicUnitProductionProjectionRuntime {
  const projectionDb = db as unknown as Kysely<AtomicUnitProjectionDatabase>
  const controls = new KyselyAtomicUnitProjectionWriterControlReader(projectionDb)
  const writerControl = new PersistentAtomicUnitKnowledgeWriterFence(controls)
  const knowledgeRecords = new KnowledgeRecordService(db)
  const persistence = new KyselyAtomicUnitProjectionPersistence(projectionDb)
  const renderer = new AtomicUnitProjectionRenderer()
  const projection = new LazyAtomicUnitProjectionService(
    persistence,
    renderer,
    options.projectionHashKey
  )
  const compatibilityWriter = new AtomicUnitPersistedCompatibilityWriter(
    new KyselyAtomicUnitCurrentProjectionProvider(projectionDb),
    knowledgeRecords
  )

  return Object.freeze({ projection, compatibilityWriter, writerControl, knowledgeRecords })
}

class LazyAtomicUnitProjectionService {
  private service: AtomicUnitProjectionService | null = null

  constructor(
    private readonly persistence: KyselyAtomicUnitProjectionPersistence,
    private readonly renderer: AtomicUnitProjectionRenderer,
    private readonly configuredHashKey: string | Buffer | undefined
  ) {}

  materialize(request: AtomicUnitProjectionRequest) {
    this.service ??= new AtomicUnitProjectionService(
      this.persistence,
      this.renderer,
      this.configuredHashKey ?? requireProjectionHashKey()
    )
    return this.service.materialize(request)
  }
}

function requireProjectionHashKey(): string {
  const key =
    process.env.ATOMIC_UNIT_PROJECTION_HASH_KEY?.trim() ||
    process.env.ATOMIC_UNIT_FINGERPRINT_KEK_V1?.trim()
  if (!key) {
    throw new Error(
      'Atomic Unit projection materialization requires ATOMIC_UNIT_PROJECTION_HASH_KEY or ATOMIC_UNIT_FINGERPRINT_KEK_V1.'
    )
  }
  return key
}
