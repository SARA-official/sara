/**
 * The REAL default-template guard for an uploaded master.
 *
 * `AudioPresentationSettingsService.test.ts` injects a fake `templateProblem`, so it proves the
 * service surfaces whatever the guard answers — not what the guard answers. This suite runs the
 * stored guard itself (`storedReferences.templateProblem`) against the real `masterTemplateProblem`
 * and the real sentences, with only the template STORE faked: an uploaded master may become the
 * process default only once a person confirmed its zones and one page serves the bullets layout.
 *
 * Why it matters: a master that cannot render must never be selectable as the default, and it must
 * never silently fall back to a data template — the deck would then look like a template the owner
 * never approved.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('./TenantSettingsService', () => ({
  TenantSettingMutationError: class TenantSettingMutationError extends Error {
    constructor(
      message: string,
      readonly code: string
    ) {
      super(message)
    }
  },
  TenantSettingsService: class {},
  tenantSettingsService: {},
}))

/** Only the store is faked; the guard, `masterTemplateProblem` and the sentences are the real ones. */
const get = vi.fn()
const list = vi.fn(async () => [{ key: 'business' }, { key: 'acme-master' }, { key: 'minutes' }])
vi.mock('../artifacts/templates/ArtifactTemplateService', () => ({
  getArtifactTemplateService: () => ({ get, list }),
}))

import {
  AudioPresentationSettingsError,
  AudioPresentationSettingsService,
  storedReferences,
} from './AudioPresentationSettingsService'
import type { PresentationMaster } from '../artifacts/templates/presentationTemplate'

const TENANT = '00000000-0000-4000-8000-000000000001'
const USER = '00000000-0000-4000-8000-000000000002'

const UNCONFIRMED_SENTENCE =
  'The zones of this template are not confirmed yet. Confirm them on the process page before making it the default.'
const NO_BULLETS_SENTENCE =
  'This template has no page assigned to the bullets layout, so it cannot be the default.'
const TITLE_BODY_SENTENCE =
  'A page assigned to the title layout has no body zone for its subtitle, so this template cannot be the default.'

const ZONE = {
  id: 'p1-z1',
  role: 'body' as const,
  fit_role: 'body' as const,
  x_in: 0.8,
  y_in: 1.6,
  w_in: 11.7,
  h_in: 4.4,
}

/** One page of an uploaded template, as intake stores it and the editor confirms it. */
function page(
  roles: PresentationMaster['pages'][number]['roles'],
  confirmed: boolean
): PresentationMaster['pages'][number] {
  return {
    page_index: 0,
    page_asset_id: '22222222-2222-4222-8222-222222222222',
    roles,
    confirmed,
    zones: [ZONE],
  }
}

function master(pages: PresentationMaster['pages']): PresentationMaster {
  return {
    pdf_asset_id: '11111111-1111-4111-8111-111111111111',
    pptx_asset_id: null,
    slide_size: { w_in: 13.333, h_in: 7.5 },
    raster_dpi: 150,
    theme: null,
    pages,
  }
}

/** A stored template row as the service reads it: the record plus the view's own fields. */
function stored(
  kind: 'data' | 'master',
  masterBlock: PresentationMaster | undefined,
  deleted_at: string | null = null
) {
  return {
    key: 'acme-master',
    version: 1,
    kind,
    deleted_at,
    ...(masterBlock === undefined ? {} : { master: masterBlock }),
  }
}

/** The real service on the real guard, over an in-memory settings record. */
function build() {
  const upserts: Array<{ value: Record<string, unknown> }> = []
  let record: { value: Record<string, unknown>; revision: number } | null = null
  const service = new AudioPresentationSettingsService(
    {
      getSettingRecord: (async () => record) as never,
      upsertSetting: (async (input: { value: Record<string, unknown> }) => {
        upserts.push(input)
        record = { value: input.value, revision: (record?.revision ?? 0) + 1 }
        return input.value
      }) as never,
    },
    storedReferences
  )
  return { service, upserts }
}

describe('the stored default-template guard for an uploaded master', () => {
  beforeEach(() => {
    get.mockReset()
  })

  it('refuses a master whose zones nobody confirmed, with the one thing to do', async () => {
    get.mockResolvedValue(stored('master', master([page(['bullets'], false)])))
    await expect(storedReferences.templateProblem!(TENANT, 'acme-master')).resolves.toBe(
      UNCONFIRMED_SENTENCE
    )
  })

  it('refuses a confirmed master that serves no bullets page', async () => {
    get.mockResolvedValue(stored('master', master([page(['title'], true)])))
    await expect(storedReferences.templateProblem!(TENANT, 'acme-master')).resolves.toBe(
      NO_BULLETS_SENTENCE
    )
  })

  it('refuses a confirmed title page without a body zone for its subtitle', async () => {
    get.mockResolvedValue(
      stored(
        'master',
        master([
          { ...page(['title'], true), zones: [{ ...ZONE, role: 'title' }] },
          { ...page(['bullets'], true), page_index: 1 },
        ])
      )
    )
    await expect(storedReferences.templateProblem!(TENANT, 'acme-master')).resolves.toBe(
      TITLE_BODY_SENTENCE
    )
  })

  it('allows a master once its zones are confirmed and a page serves bullets', async () => {
    get.mockResolvedValue(
      stored(
        'master',
        master([page(['title'], true), { ...page(['bullets'], true), page_index: 1 }])
      )
    )
    await expect(storedReferences.templateProblem!(TENANT, 'acme-master')).resolves.toBeNull()
  })

  it('leaves a data template alone, and names the keys when the template is gone', async () => {
    get.mockResolvedValue(stored('data', undefined))
    await expect(storedReferences.templateProblem!(TENANT, 'minutes')).resolves.toBeNull()

    get.mockResolvedValue(null)
    await expect(storedReferences.templateProblem!(TENANT, 'gala')).resolves.toContain(
      'There is no presentation template with the key "gala"'
    )

    // A master in the trash is not a default either: the guard reads it as not found.
    get.mockResolvedValue(
      stored('master', master([page(['bullets'], true)]), '2026-10-09T10:00:00.000Z')
    )
    await expect(storedReferences.templateProblem!(TENANT, 'acme-master')).resolves.toContain(
      'There is no presentation template with the key "acme-master"'
    )
  })

  it('is the guard the save actually runs: an unconfirmed master cannot become the default', async () => {
    get.mockResolvedValue(stored('master', master([page(['bullets'], false)])))
    const { service, upserts } = build()

    const attempt = service.update({
      tenantId: TENANT,
      userId: USER,
      expectedRevision: 0,
      patch: { default_template: 'acme-master' },
    })
    await expect(attempt).rejects.toBeInstanceOf(AudioPresentationSettingsError)
    await expect(attempt).rejects.toThrow(UNCONFIRMED_SENTENCE)
    expect(upserts).toHaveLength(0)

    // Confirming the zones is the whole difference: the same save then goes through.
    get.mockResolvedValue(stored('master', master([page(['bullets'], true)])))
    await service.update({
      tenantId: TENANT,
      userId: USER,
      expectedRevision: 0,
      patch: { default_template: 'acme-master' },
    })
    expect(upserts).toHaveLength(1)
    expect(upserts[0].value).toEqual({ default_template: 'acme-master' })
  })

  it('refuses the default save when a confirmed title page has no subtitle body zone', async () => {
    get.mockResolvedValue(
      stored(
        'master',
        master([
          { ...page(['title'], true), zones: [{ ...ZONE, role: 'title' }] },
          { ...page(['bullets'], true), page_index: 1 },
        ])
      )
    )
    const { service, upserts } = build()
    await expect(
      service.update({
        tenantId: TENANT,
        userId: USER,
        expectedRevision: 0,
        patch: { default_template: 'acme-master' },
      })
    ).rejects.toThrow(TITLE_BODY_SENTENCE)
    expect(upserts).toHaveLength(0)
  })
})
