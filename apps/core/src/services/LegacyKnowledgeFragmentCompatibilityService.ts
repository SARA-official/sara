import { getDatabase, type Database } from '../config/database'
import { type Kysely } from 'kysely'
import { getKnowledgeGenerationService } from './KnowledgeGenerationService'
import { KnowledgeRecordService } from './KnowledgeRecordService'
import type { KnowledgeFragment } from './KnowledgeFragmentService'

export class LegacyKnowledgeFragmentCompatibilityService {
  private readonly db: Kysely<Database>
  private readonly generationService = getKnowledgeGenerationService()
  private readonly recordService: KnowledgeRecordService

  constructor(db?: Kysely<Database>) {
    this.db = db ?? getDatabase()
    this.recordService = new KnowledgeRecordService(this.db)
  }

  async mirrorFragment(fragment: KnowledgeFragment, userId?: string | null) {
    return this.generationService.refreshEntity({
      tenantId: fragment.tenant_id,
      entityType: 'knowledge_fragment',
      entityId: fragment.id,
      userId: userId || null,
      generationMode: 'manual',
    })
  }

  async removeFragment(tenantId: string, fragmentId: string) {
    await this.recordService.invalidateByPrimaryEntity(tenantId, 'knowledge_fragment', fragmentId)
  }
}

let legacyKnowledgeFragmentCompatibilityServiceInstance: LegacyKnowledgeFragmentCompatibilityService | null =
  null

export function getLegacyKnowledgeFragmentCompatibilityService(): LegacyKnowledgeFragmentCompatibilityService {
  if (!legacyKnowledgeFragmentCompatibilityServiceInstance) {
    legacyKnowledgeFragmentCompatibilityServiceInstance =
      new LegacyKnowledgeFragmentCompatibilityService()
  }
  return legacyKnowledgeFragmentCompatibilityServiceInstance
}
