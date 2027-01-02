// @vitest-environment-options {"url":"https://demo.hosted-sara.example"}
import { beforeEach, describe, expect, it } from 'vitest'
import { stringToBase64URL } from '@supabase/ssr'
import type { Hat } from '@/types/hats'
import { clearHatBootstrap, readHatBootstrap, readHatBootstrapHint, readSessionHatBootstrapHint, writeHatBootstrap } from './hat-bootstrap'

const userId = '11111111-1111-4111-8111-111111111111'
const tenantId = '22222222-2222-4222-8222-222222222222'
const hat = { id: '33333333-3333-4333-8333-333333333333', tenant_id: tenantId, name: 'Research Lead',
  description: null, icon: 'Briefcase', color: 'blue', sort_order: 0, prompt_fragment: null,
  is_default: false, created_at: '2026-10-27', updated_at: '2026-10-27' } satisfies Hat

beforeEach(() => { localStorage.clear(); clearHatBootstrap() })

describe('selected-role bootstrap', () => {
  it('mirrors the current selection for the server paint without putting role content in cookies', () => {
    writeHatBootstrap(userId, hat)
    expect(readHatBootstrapHint(document.cookie)).toEqual({ userId, tenantId, hatId: hat.id, name: hat.name })
    expect(document.cookie).not.toContain('prompt_fragment')
    expect(readHatBootstrap(userId, hat.id)).toEqual(hat)
  })

  it('does not reuse another actor or a different selected role', () => {
    writeHatBootstrap(userId, hat)
    expect(readHatBootstrap('44444444-4444-4444-8444-444444444444', hat.id)).toBeNull()
    expect(readHatBootstrap(userId, '55555555-5555-4555-8555-555555555555')).toBeNull()
  })

  it('rejects a hint when the existing workspace cookie names a different scope', () => {
    const hint = encodeURIComponent(JSON.stringify({ version: 1, userId, tenantId, hatId: hat.id, name: hat.name }))
    const workspace = encodeURIComponent(`v1:${userId}:66666666-6666-4666-8666-666666666666`)
    expect(readHatBootstrapHint(`sara.hat-view=${hint}; sara.active-workspace=${workspace}`)).toBeNull()
  })

  it('does not echo a previous user hint into the server paint for a different session', async () => {
    const hint = encodeURIComponent(JSON.stringify({ version: 1, userId, tenantId, hatId: hat.id, name: hat.name }))
    const session = stringToBase64URL(JSON.stringify({ user: { id: '44444444-4444-4444-8444-444444444444' } }))
    expect(await readSessionHatBootstrapHint(`sara.hat-view=${hint}; sb-demo-auth-token=base64-${session}`)).toBeNull()
    expect(await readSessionHatBootstrapHint(`sara.hat-view=${hint}`)).toBeNull()
  })

  it('clears the owned snapshot on logout even if the workspace has already changed', () => {
    writeHatBootstrap(userId, hat)
    clearHatBootstrap(userId)
    expect(readHatBootstrap(userId, hat.id)).toBeNull()
    expect(readHatBootstrapHint(document.cookie)).toBeNull()
  })
})
