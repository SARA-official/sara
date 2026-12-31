import { describe, expect, it, vi } from 'vitest'
import {
  COMPANY_SETUP_DEFAULT_INSTRUCTION,
  CompanySetupSettingsService,
} from './CompanySetupSettingsService'

describe('CompanySetupSettingsService', () => {
  it('keeps the existing four-source behavior as the effective default', async () => {
    const service = new CompanySetupSettingsService({
      getSettingRecord: vi.fn(async () => null),
      upsertSetting: vi.fn(),
    })

    await expect(service.getEffective('tenant-1')).resolves.toEqual({
      revision: 0,
      instruction: {
        effective_text: COMPANY_SETUP_DEFAULT_INSTRUCTION,
        is_default: true,
        editor_location: '/automations?process=company.setup',
      },
      sources: {
        website: true,
        email: true,
        attachments_files: true,
        notes: true,
      },
      writes: { fill_empty_directly: true, propose_changes: true },
    })
  })
})
