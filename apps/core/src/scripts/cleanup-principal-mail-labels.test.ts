import { describe, expect, it } from 'vitest'
import { parseMailLabelCleanupOptions, stripPrincipalMailLabels } from './cleanup-principal-mail-labels'

const tenant = '00000000-0000-4000-8000-000000000001'

describe('principal mail label cleanup', () => {
  it('defaults to dry run and requires explicit tenant scope', () => {
    expect(parseMailLabelCleanupOptions(['--tenant-id', tenant])).toMatchObject({ apply: false, tenantIds: [tenant] })
    expect(parseMailLabelCleanupOptions(['--apply', '--tenant-id', tenant])).toMatchObject({ apply: true })
    expect(() => parseMailLabelCleanupOptions([])).toThrow('tenant-id')
    expect(() => parseMailLabelCleanupOptions(['--tenant-id', tenant, '--apply', '--dry-run'])).toThrow()
    expect(() => parseMailLabelCleanupOptions(['--tenant-id', 'not-a-uuid'])).toThrow()
  })

  it('removes exact inline and block markers anywhere, preserving every other character', () => {
    const text = "  Set up [Contains content from Fabian's mail] ASMÖ\nContains content from O'Brien's mail.\n\nTerms\n\nend  "
    const clean = '  Set up ASMÖ\nTerms\n\nend  '
    expect(stripPrincipalMailLabels(text)).toBe(clean)
    expect(stripPrincipalMailLabels(clean)).toBe(clean)
    expect(stripPrincipalMailLabels("Contains content from a workspace user's mail.")).toBe('')
    expect(stripPrincipalMailLabels("Contains content from Fabian's mail.\n\n")).toBe('')
  })

  it('preserves ordinary prose and other machine text, and removes only legacy artifact notices', () => {
    const value = { note: 'Contains content from an unrelated article.', model: { value: '  exact  ' },
      content: ["[Contains content from Fabian's mail] Text"],
      principal_mail_notice: "Contains content from Fabian's mail.",
      contains_principal_mail: { auth_user_id: 'unchanged-existing-metadata' } }
    expect(stripPrincipalMailLabels(value)).toEqual({ note: value.note, model: value.model,
      content: ['Text'], contains_principal_mail: value.contains_principal_mail })
    expect(stripPrincipalMailLabels({ principal_mail_notice: 'Model wrote this exact value.' }))
      .toEqual({ principal_mail_notice: 'Model wrote this exact value.' })
  })
})
