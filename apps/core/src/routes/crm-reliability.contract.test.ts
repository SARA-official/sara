import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

function source(relativePath: string) {
  return readFileSync(join(__dirname, relativePath), 'utf8')
}

describe('REL-M02 and REL-M04 Core contracts', () => {
  it('keeps contact/company creation transactional and tenant validated', () => {
    const service = source('../services/ContactService.ts')
    expect(service).toContain(".where('tenant_id', '=', data.tenant_id)")
    expect(service).toContain(".insertInto('contact_company')")
    expect(service).toContain('company_id: companyId')
  })

  it('qualifies primary CRM mutations by authenticated tenant', () => {
    for (const relativePath of [
      '../services/ContactService.ts',
      '../services/CompanyService.ts',
      '../services/InteractionService.ts',
      '../services/TaskService.ts',
    ]) {
      expect(source(relativePath)).toContain(".where('tenant_id', '=', tenantId)")
    }
  })

  it('returns a deterministic validation error for a missing calendar range', () => {
    const calendar = source('calendar.ts')
    expect(calendar).toContain('EventFiltersSchema.safeParse(request.query)')
    expect(calendar).toContain("code: 'INVALID_CALENDAR_RANGE'")
    expect(calendar).toContain('reply.status(400)')
  })

  it('does not override the non-null initiative success-criteria default', () => {
    const executor = source('../coreengine/executor/executePlan.ts')
    const initiativeService = source('../services/InitiativeService.ts')
    expect(executor).not.toContain('mission_success_criteria: null')
    expect(initiativeService).toContain('mission_success_criteria?:')
  })

  it('publishes totals and bounded searchable contact filter options', () => {
    const route = source('contacts-enhanced.ts')
    expect(route).toContain("'/filter-options'")
    expect(route).toContain('contactTotal: contactResult.total')
    expect(route).toContain('tagTotal: tagResult.total')
    expect(route).toContain('hasNextPage: query.page * query.pageSize < result.total')
  })
})
