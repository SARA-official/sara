import Fastify from 'fastify'
import { describe, expect, it } from 'vitest'
import {
  legacyContactKeysFor,
  registerContactWireAliases,
  withCanonicalContactKeys,
} from './contactWireAliases'

describe('contact wire aliases (person → contact stage E)', () => {
  it('adds the canonical key beside every legacy key, nested, without overwriting', () => {
    const at = new Date('2026-10-05T00:00:00Z')
    const out = withCanonicalContactKeys({
      items: [{ id: 't1', person_id: 'c1', created_at: at }],
      initiative: {
        owner_person_id: 'c2',
        stakeholders: [{ person_id: null, person_name: 'Ada' }],
      },
      already: { person_id: 'legacy', contact_id: 'canonical' },
    })
    expect(out.items[0]).toEqual({ id: 't1', person_id: 'c1', contact_id: 'c1', created_at: at })
    expect(out.items[0]!.created_at).toBe(at)
    expect(out.initiative).toMatchObject({ owner_contact_id: 'c2' })
    expect(out.initiative.stakeholders[0]).toMatchObject({ contact_id: null, contact_name: 'Ada' })
    expect(out.already.contact_id).toBe('canonical')
  })

  it('leaves objects without legacy keys, primitives and non-plain objects alone', () => {
    expect(withCanonicalContactKeys({ id: 'x' })).toEqual({ id: 'x' })
    expect(withCanonicalContactKeys('text')).toBe('text')
    expect(withCanonicalContactKeys(null)).toBeNull()
    const buffer = Buffer.from('a')
    expect(withCanonicalContactKeys(buffer)).toBe(buffer)
  })

  it('maps a canonical request key onto the legacy key unless the legacy key was sent', () => {
    expect(legacyContactKeysFor({ owner_contact_id: 'c1' })).toEqual({
      owner_contact_id: 'c1',
      owner_person_id: 'c1',
    })
    expect(legacyContactKeysFor({ contact_id: 'new', person_id: 'old' })).toEqual({
      contact_id: 'new',
      person_id: 'old',
    })
    expect(
      legacyContactKeysFor({ items: [{ contact_id: 'c4' }], kpi: { contact_id: 'x' } })
    ).toEqual({ items: [{ contact_id: 'c4', person_id: 'c4' }], kpi: { contact_id: 'x' } })
    expect(legacyContactKeysFor(undefined)).toBeUndefined()
  })

  it('serializes both names and accepts the canonical body key on a registered plugin', async () => {
    const app = Fastify()
    await app.register(async (plugin) => {
      registerContactWireAliases(plugin)
      plugin.post('/echo', async (request) => {
        const body = request.body as Record<string, unknown>
        return { owner_person_id: body.owner_person_id ?? null }
      })
    })
    await app.register(async (plugin) => {
      plugin.get('/outside', async () => ({ person_id: 'c9' }))
    })
    const echoed = await app.inject({
      method: 'POST',
      url: '/echo',
      payload: { owner_contact_id: 'c3' },
    })
    expect(echoed.json()).toEqual({ owner_person_id: 'c3', owner_contact_id: 'c3' })
    // Hooks stay inside their plugin: an unregistered route is untouched.
    expect((await app.inject({ method: 'GET', url: '/outside' })).json()).toEqual({
      person_id: 'c9',
    })
    await app.close()
  })
})
