import {
  TenantSettingMutationError,
  TenantSettingsService,
  tenantSettingsService,
} from './TenantSettingsService'

export const COMPANY_SETUP_SETTING_KEY = 'company_setup'
export const COMPANY_SETUP_DEFAULT_INSTRUCTION =
  'Research this company from its current website and the starting user’s authorized mail, attachments and notes. Apply only through the Company Setup tools.'

export interface CompanySetupSourceFlags {
  website: boolean
  email: boolean
  attachments_files: boolean
  notes: boolean
}

export interface CompanySetupWriteFlags {
  fill_empty_directly: boolean
  propose_changes: boolean
}

interface StoredCompanySetupSettings {
  instruction?: string
  sources?: Partial<CompanySetupSourceFlags>
  writes?: Partial<CompanySetupWriteFlags>
}

export interface CompanySetupEffectiveSettings {
  revision: number
  instruction: {
    effective_text: string
    is_default: boolean
    editor_location: '/automations?process=company.setup'
  }
  sources: CompanySetupSourceFlags
  writes: CompanySetupWriteFlags
}

const DEFAULT_SOURCES: CompanySetupSourceFlags = {
  website: true,
  email: true,
  attachments_files: true,
  notes: true,
}
const DEFAULT_WRITES: CompanySetupWriteFlags = {
  fill_empty_directly: true,
  propose_changes: true,
}

export class CompanySetupSettingsService {
  constructor(
    private readonly settings: Pick<
      TenantSettingsService,
      'getSettingRecord' | 'upsertSetting'
    > = tenantSettingsService
  ) {}

  async getEffective(tenantId: string): Promise<CompanySetupEffectiveSettings> {
    const record = await this.settings.getSettingRecord<StoredCompanySetupSettings>(
      tenantId,
      COMPANY_SETUP_SETTING_KEY
    )
    const stored = record?.value ?? {}
    const instruction = this.validInstruction(stored.instruction)
    return {
      revision: record?.revision ?? 0,
      instruction: {
        effective_text: instruction ?? COMPANY_SETUP_DEFAULT_INSTRUCTION,
        is_default: instruction === null,
        editor_location: '/automations?process=company.setup',
      },
      sources: { ...DEFAULT_SOURCES, ...this.booleanPatch(stored.sources, DEFAULT_SOURCES) },
      writes: { ...DEFAULT_WRITES, ...this.booleanPatch(stored.writes, DEFAULT_WRITES) },
    }
  }

  async update(input: {
    tenantId: string
    userId: string
    expectedRevision: number
    operation: 'set' | 'reset'
    instruction?: string
    sources?: CompanySetupSourceFlags
    writes?: CompanySetupWriteFlags
  }): Promise<CompanySetupEffectiveSettings> {
    const value: StoredCompanySetupSettings =
      input.operation === 'reset'
        ? {}
        : {
            instruction: this.requireInstruction(input.instruction),
            sources: this.requireBooleanRecord(input.sources, DEFAULT_SOURCES),
            writes: this.requireBooleanRecord(input.writes, DEFAULT_WRITES),
          }
    await this.settings.upsertSetting({
      tenantId: input.tenantId,
      key: COMPANY_SETUP_SETTING_KEY,
      value: value as Record<string, unknown>,
      actorId: input.userId,
      actorKind: 'user',
      expectedRevision: input.expectedRevision,
      reason: input.operation === 'reset' ? 'company_setup_reset' : 'company_setup_update',
    })
    return this.getEffective(input.tenantId)
  }

  private validInstruction(value: unknown): string | null {
    return typeof value === 'string' && value.trim() ? value.trim() : null
  }

  private requireInstruction(value: unknown): string {
    const instruction = this.validInstruction(value)
    if (!instruction || instruction.length > 12_000) {
      throw new CompanySetupSettingsError(
        'Company Setup instruction is invalid',
        'VALIDATION_ERROR'
      )
    }
    return instruction
  }

  private booleanPatch<T extends { [K in keyof T]: boolean }>(
    value: unknown,
    shape: T
  ): Partial<T> {
    if (!value || typeof value !== 'object') return {}
    const row = value as Record<string, unknown>
    const result: Partial<T> = {}
    for (const key of Object.keys(shape) as Array<keyof T>) {
      if (typeof row[String(key)] === 'boolean') result[key] = row[String(key)] as T[keyof T]
    }
    return result
  }

  private requireBooleanRecord<T extends { [K in keyof T]: boolean }>(value: unknown, shape: T): T {
    const patch = this.booleanPatch(value, shape)
    if (Object.keys(patch).length !== Object.keys(shape).length) {
      throw new CompanySetupSettingsError('Company Setup flags are invalid', 'VALIDATION_ERROR')
    }
    return patch as T
  }
}

export class CompanySetupSettingsError extends Error {
  constructor(
    message: string,
    public readonly code: 'VALIDATION_ERROR'
  ) {
    super(message)
    this.name = 'CompanySetupSettingsError'
  }
}

export function isCompanySetupRevisionConflict(error: unknown): boolean {
  return error instanceof TenantSettingMutationError && error.code === 'STALE_SETTING_REVISION'
}

export const companySetupSettingsService = new CompanySetupSettingsService()
