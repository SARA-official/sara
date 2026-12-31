import type { Kysely } from 'kysely'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Database } from '../../config/database'

vi.mock('../../config/database', () => ({
  getDatabase: () => {
    throw new Error('the template service tests inject their database')
  },
}))
vi.mock('../../services/AssetService', () => ({
  assetService: { readPersistedVersion: vi.fn(async () => null) },
}))

import { PRESENTATION_THEME } from '../render/presentationSpec'
import {
  ArtifactTemplateService,
  PRESENTATION_TEMPLATE_LOGO_MAX_BYTES,
  presentationLogoFromBytes,
  presentationTemplateKeyFromName,
  type PresentationTemplateLogoLoader,
} from './ArtifactTemplateService'
import {
  ArtifactTemplateError,
  builtinPresentationTemplate,
  masterTemplateProblem,
} from './presentationTemplate'

const TENANT_A = '10000000-0000-4000-8000-000000000001'
const TENANT_B = '10000000-0000-4000-8000-000000000002'
const USER = '10000000-0000-4000-8000-000000000003'
const LOGO_ASSET = '10000000-0000-4000-8000-000000000004'
// Valid 1×1 PNG.
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=',
  'base64'
)

/**
 * The shape `masterIntake` answers with for a one-page upload: a rasterised page asset, the slide
 * size, and one proposed zone — every page `confirmed: false`, because a person approves the zones
 * in the editor and nothing renders before that.
 */
const MASTER_BLOCK = () => ({
  pdf_asset_id: '11111111-1111-4111-8111-111111111111',
  pptx_asset_id: null,
  slide_size: { w_in: 13.333, h_in: 7.5 },
  raster_dpi: 150,
  theme: null,
  pages: [
    {
      page_index: 0,
      page_asset_id: '22222222-2222-4222-8222-222222222222',
      roles: ['bullets'],
      confirmed: false,
      zones: [
        {
          id: 'p1-z1',
          role: 'body',
          fit_role: 'body',
          x_in: 0.8,
          y_in: 1.6,
          w_in: 11.7,
          h_in: 4.4,
        },
      ],
    },
  ],
})

type Row = Record<string, unknown>
type Condition = (row: Row) => boolean

/**
 * In-memory stand-in for the `artifact_template` table behind the query-builder calls the
 * service makes. It enforces the two uniqueness rules of the migration, so the tests exercise
 * the same constraints the database will.
 */
class FakeTemplateDb {
  rows: Row[] = []
  private sequence = 0

  private builder(kind: 'select' | 'update' | 'insert') {
    const conditions: Condition[] = []
    let patch: Row = {}
    let values: Row = {}
    let returning = false
    const matching = () => this.rows.filter((row) => conditions.every((test) => test(row)))
    const run = (): Row[] => {
      if (kind === 'select') return matching().map((row) => ({ ...row }))
      if (kind === 'update') {
        const hit = matching()
        for (const row of hit) Object.assign(row, patch)
        return returning ? hit.map((row) => ({ ...row })) : []
      }
      const row: Row = {
        id: `row-${++this.sequence}`,
        description: '',
        is_active: false,
        created_by_user_id: null,
        created_at: new Date('2026-10-09T08:00:00.000Z'),
        deleted_at: null,
        deleted_by: null,
        purge_at: null,
        ...values,
      }
      const sameKey = (other: Row) =>
        other.tenant_id === row.tenant_id &&
        other.artifact_type === row.artifact_type &&
        other.template_key === row.template_key
      if (
        this.rows.some((other) => sameKey(other) && other.version === row.version) ||
        (row.is_active === true && this.rows.some((other) => sameKey(other) && other.is_active))
      ) {
        throw Object.assign(new Error('duplicate key value violates unique constraint'), {
          code: '23505',
        })
      }
      this.rows.push(row)
      return [{ ...row }]
    }
    const api = {
      select: () => api,
      selectAll: () => api,
      distinct: () => api,
      returningAll: () => {
        returning = true
        return api
      },
      set: (next: Row) => {
        patch = next
        return api
      },
      values: (next: Row) => {
        values = next
        return api
      },
      where: (column: string, operator: string, value: unknown) => {
        conditions.push((row) => {
          if (operator === '=') return row[column] === value
          if (operator === 'is') return row[column] === value
          if (operator === 'is not') return row[column] !== value
          throw new Error(`unsupported operator ${operator}`)
        })
        return api
      },
      execute: async () => run(),
      executeTakeFirst: async () => run()[0],
      executeTakeFirstOrThrow: async () => {
        const [first] = run()
        if (!first) throw new Error('no result')
        return first
      },
    }
    return api
  }

  selectFrom(table: string) {
    expect(table).toBe('artifact_template')
    return this.builder('select')
  }
  updateTable(table: string) {
    expect(table).toBe('artifact_template')
    return this.builder('update')
  }
  insertInto(table: string) {
    expect(table).toBe('artifact_template')
    return this.builder('insert')
  }
  transaction() {
    return {
      execute: async <T>(run: (trx: FakeTemplateDb) => Promise<T>): Promise<T> => {
        const snapshot = this.rows.map((row) => ({ ...row }))
        try {
          return await run(this)
        } catch (error) {
          this.rows = snapshot
          throw error
        }
      },
    }
  }
}

async function failure(run: () => Promise<unknown>): Promise<ArtifactTemplateError> {
  try {
    await run()
  } catch (error) {
    if (error instanceof ArtifactTemplateError) return error
    throw error
  }
  throw new Error('expected an ArtifactTemplateError')
}

describe('ArtifactTemplateService', () => {
  let db: FakeTemplateDb
  let service: ArtifactTemplateService
  const loadLogo = vi.fn<
    Parameters<PresentationTemplateLogoLoader>,
    ReturnType<PresentationTemplateLogoLoader>
  >()
  const now = new Date('2026-10-09T10:00:00.000Z')
  const record = (name: string) => ({ ...builtinPresentationTemplate('business').record, name })

  beforeEach(() => {
    db = new FakeTemplateDb()
    loadLogo.mockReset()
    loadLogo.mockResolvedValue(null)
    service = new ArtifactTemplateService(db as unknown as Kysely<Database>, loadLogo, () => now)
  })

  describe('list and get', () => {
    it('returns the three built-ins for a tenant without rows', async () => {
      const templates = await service.list(TENANT_A)
      expect(templates.map((template) => template.key).sort()).toEqual([
        'business',
        'minutes',
        'pitch',
      ])
      expect(templates.every((template) => template.origin === 'builtin')).toBe(true)
      expect((await service.get(TENANT_A, 'business'))?.pin).toBe('business@1')
      expect(await service.get(TENANT_A, 'unknown')).toBeNull()
    })

    it('lists a tenant template next to the built-ins and keeps tenants apart', async () => {
      const created = await service.create({
        tenantId: TENANT_A,
        userId: USER,
        record: record('Kundentermin (ACME)'),
      })
      expect(created).toMatchObject({
        key: 'kundentermin-acme',
        version: 1,
        pin: 'kundentermin-acme@1',
        origin: 'tenant',
        is_builtin_key: false,
        is_active: true,
        created_by_user_id: USER,
      })
      expect((await service.list(TENANT_A)).map((template) => template.key)).toContain(
        'kundentermin-acme'
      )
      expect((await service.list(TENANT_B)).map((template) => template.key)).not.toContain(
        'kundentermin-acme'
      )
      expect(await service.get(TENANT_B, 'kundentermin-acme')).toBeNull()
    })
  })

  describe('create', () => {
    it('derives a free key from the name and refuses an explicit key that is taken', async () => {
      const first = await service.create({
        tenantId: TENANT_A,
        userId: USER,
        record: record('Demo'),
      })
      const second = await service.create({
        tenantId: TENANT_A,
        userId: USER,
        record: record('Demo'),
      })
      expect([first.key, second.key]).toEqual(['demo', 'demo-2'])
      for (const key of ['demo', 'business']) {
        const error = await failure(() =>
          service.create({ tenantId: TENANT_A, userId: USER, key, record: record('X') })
        )
        expect(error.code).toBe('TEMPLATE_KEY_EXISTS')
      }
      expect(
        (
          await failure(() =>
            service.create({
              tenantId: TENANT_A,
              userId: USER,
              key: 'Not A Key',
              record: record('X'),
            })
          )
        ).code
      ).toBe('TEMPLATE_INVALID')
    })

    it("rejects kind 'master' and an invalid record without writing a row", async () => {
      expect(
        (
          await failure(() =>
            service.create({
              tenantId: TENANT_A,
              userId: USER,
              record: { ...record('M'), kind: 'master' },
            })
          )
        ).code
      ).toBe('TEMPLATE_KIND_NOT_SUPPORTED')
      expect(
        (
          await failure(() =>
            service.create({ tenantId: TENANT_A, userId: USER, record: { name: 'only a name' } })
          )
        ).code
      ).toBe('TEMPLATE_INVALID')
      expect(db.rows).toHaveLength(0)
    })

    /* The stage-2 guard lift, at the write that matters: a master record WITH the block its intake
       produced is a storable template, and it stores unconfirmed — `masterTemplateProblem` is what
       keeps it off the render path and off the process default until a person confirms the zones. */
    it("stores kind 'master' with a master block, unconfirmed, and refuses one without it", async () => {
      const created = await service.create({
        tenantId: TENANT_A,
        userId: USER,
        record: { ...record('ACME Master'), kind: 'master', master: MASTER_BLOCK() },
      })
      expect(created).toMatchObject({
        key: 'acme-master',
        version: 1,
        origin: 'tenant',
        is_active: true,
        kind: 'master',
      })
      expect(created.master?.pages[0].confirmed).toBe(false)
      expect(db.rows).toHaveLength(1)
      expect(masterTemplateProblem(created)).toBe('MASTER_UNCONFIRMED_PAGES')
      // Confirming the zones is what makes it usable; the record itself did not change shape.
      expect(
        masterTemplateProblem({
          ...created,
          master: {
            ...created.master!,
            pages: created.master!.pages.map((page) => ({ ...page, confirmed: true })),
          },
        })
      ).toBeNull()

      const refused = await failure(() =>
        service.create({
          tenantId: TENANT_A,
          userId: USER,
          record: { ...record('X'), kind: 'master' },
        })
      )
      expect(refused.code).toBe('TEMPLATE_KIND_NOT_SUPPORTED')
      expect(refused.message).toContain('Master-Block')
      expect(db.rows).toHaveLength(1)
    })

    it('refuses to save a confirmed title layout without a body zone for its subtitle', async () => {
      const created = await service.create({
        tenantId: TENANT_A,
        userId: USER,
        record: record('Title zone check'),
      })
      const titlePage = {
        page_index: 0,
        page_asset_id: '22222222-2222-4222-8222-222222222222',
        roles: ['title'],
        confirmed: true,
        zones: [{ ...MASTER_BLOCK().pages[0]!.zones[0]!, role: 'title', fit_role: 'title' }],
      }
      const bulletsPage = {
        ...MASTER_BLOCK().pages[0]!,
        page_index: 1,
        confirmed: true,
      }
      const error = await failure(() =>
        service.update({
          tenantId: TENANT_A,
          userId: USER,
          key: created.key,
          expectedVersion: created.version,
          patch: { kind: 'master', master: { ...MASTER_BLOCK(), pages: [titlePage, bulletsPage] } },
        })
      )
      expect(error.code).toBe('TEMPLATE_INVALID')
      expect(error.details).toMatchObject({ problem: 'MASTER_TITLE_NO_BODY_ZONE' })
      expect(db.rows).toHaveLength(1)
      expect(db.rows[0]?.version).toBe(1)
    })

    it('refuses a logo that is missing, too large or not an image, and accepts a PNG', async () => {
      const withLogo = { ...record('Logo'), logo_asset_id: LOGO_ASSET }
      const attempt = () => service.create({ tenantId: TENANT_A, userId: USER, record: withLogo })
      expect((await failure(attempt)).message).toContain('was not found')
      loadLogo.mockResolvedValue({
        bytes: Buffer.alloc(PRESENTATION_TEMPLATE_LOGO_MAX_BYTES + 1),
        mime: 'image/png',
      })
      expect((await failure(attempt)).message).toContain('larger than 2 MB')
      loadLogo.mockResolvedValue({ bytes: Buffer.from('not an image'), mime: 'image/png' })
      const notImage = await failure(attempt)
      expect(notImage.code).toBe('TEMPLATE_LOGO_NOT_USABLE')
      expect(notImage.message).toContain('neither a PNG nor a JPEG')
      expect(db.rows).toHaveLength(0)
      loadLogo.mockResolvedValue({ bytes: PNG, mime: 'image/png' })
      expect((await attempt()).logo_asset_id).toBe(LOGO_ASSET)
      expect(loadLogo).toHaveBeenLastCalledWith({ tenantId: TENANT_A, assetId: LOGO_ASSET })
    })
  })

  describe('update (a new version per edit)', () => {
    it('stores the edit as the next version, keeps the old one and moves is_active', async () => {
      const created = await service.create({
        tenantId: TENANT_A,
        userId: USER,
        record: record('Demo'),
      })
      const updated = await service.update({
        tenantId: TENANT_A,
        userId: USER,
        key: created.key,
        expectedVersion: 1,
        patch: { colours: { accent: '#FF0000' }, outline_instruction: 'Neue Gliederung.' },
      })
      expect(updated).toMatchObject({ version: 2, pin: 'demo@2', is_active: true })
      expect(updated.colours.accent).toBe('#FF0000')
      expect(db.rows.map((row) => [row.version, row.is_active])).toEqual([
        [1, false],
        [2, true],
      ])
      const first = await service.get(TENANT_A, 'demo', 1)
      expect(first?.colours.accent).toBe(PRESENTATION_THEME.palette.accent)
      expect((await service.get(TENANT_A, 'demo'))?.version).toBe(2)
      expect((await service.getDetail(TENANT_A, 'demo'))?.versions).toEqual([
        { version: 1, origin: 'tenant', is_active: false },
        { version: 2, origin: 'tenant', is_active: true },
      ])
    })

    it('answers TEMPLATE_VERSION_CONFLICT for a stale expected version and for a lost race', async () => {
      await service.create({ tenantId: TENANT_A, userId: USER, record: record('Demo') })
      const stale = await failure(() =>
        service.update({
          tenantId: TENANT_A,
          userId: USER,
          key: 'demo',
          expectedVersion: 7,
          patch: { name: 'Other' },
        })
      )
      expect(stale.code).toBe('TEMPLATE_VERSION_CONFLICT')
      expect(stale.details).toMatchObject({ current_version: 1, expected_version: 7 })

      // A concurrent editor inserts version 2 between this editor's read and its insert.
      const insertInto = db.insertInto.bind(db)
      vi.spyOn(db, 'insertInto').mockImplementationOnce((table: string) => {
        db.rows.push({ ...db.rows[0], id: 'race', version: 2, is_active: false })
        return insertInto(table)
      })
      const raced = await failure(() =>
        service.update({
          tenantId: TENANT_A,
          userId: USER,
          key: 'demo',
          expectedVersion: 1,
          patch: { name: 'Mine' },
        })
      )
      expect(raced.code).toBe('TEMPLATE_VERSION_CONFLICT')
    })

    it('editing a built-in creates the tenant override as the next version of that key', async () => {
      const override = await service.update({
        tenantId: TENANT_A,
        userId: USER,
        key: 'business',
        expectedVersion: 1,
        patch: { colours: { title: '#000000' } },
      })
      expect(override).toMatchObject({
        key: 'business',
        version: 2,
        origin: 'tenant',
        is_builtin_key: true,
      })
      expect((await service.get(TENANT_A, 'business'))?.version).toBe(2)
      expect((await service.get(TENANT_A, 'business', 1))?.origin).toBe('builtin')
      expect((await service.get(TENANT_B, 'business'))?.version).toBe(1)
      expect(
        (await service.list(TENANT_A)).filter((entry) => entry.key === 'business')
      ).toHaveLength(1)
      expect((await service.getDetail(TENANT_A, 'business'))?.versions).toEqual([
        { version: 1, origin: 'builtin', is_active: false },
        { version: 2, origin: 'tenant', is_active: true },
      ])
    })
  })

  describe('duplicate', () => {
    it('copies the current version into a new template at version 1', async () => {
      const copy = await service.duplicate({ tenantId: TENANT_A, userId: USER, key: 'pitch' })
      expect(copy).toMatchObject({
        key: 'vertriebsprasentation-kopie',
        name: 'Vertriebspräsentation (Kopie)',
        version: 1,
        origin: 'tenant',
      })
      expect(copy.outline_instruction).toBe(
        builtinPresentationTemplate('pitch').record.outline_instruction
      )
      const named = await service.duplicate({
        tenantId: TENANT_A,
        userId: USER,
        key: 'pitch',
        name: 'Messe',
        newKey: 'messe',
      })
      expect(named).toMatchObject({ key: 'messe', name: 'Messe' })
      expect(
        (await failure(() => service.duplicate({ tenantId: TENANT_A, userId: USER, key: 'nope' })))
          .code
      ).toBe('TEMPLATE_NOT_FOUND')
    })
  })

  describe('soft delete and restore', () => {
    it('trashes every version for 30 days, hides the template and brings it back unchanged', async () => {
      await service.create({ tenantId: TENANT_A, userId: USER, record: record('Demo') })
      await service.update({
        tenantId: TENANT_A,
        userId: USER,
        key: 'demo',
        expectedVersion: 1,
        patch: { name: 'Demo 2' },
      })
      const deleted = await service.softDelete({ tenantId: TENANT_A, userId: USER, key: 'demo' })
      expect(deleted).toMatchObject({
        version: 2,
        deleted_at: '2026-10-09T10:00:00.000Z',
        deleted_by: USER,
        purge_at: '2026-11-08T10:00:00.000Z',
      })
      expect(db.rows.every((row) => row.deleted_at !== null && row.purge_at !== null)).toBe(true)
      expect(db.rows).toHaveLength(2)
      expect(await service.get(TENANT_A, 'demo')).toBeNull()
      expect((await service.list(TENANT_A)).map((entry) => entry.key)).not.toContain('demo')
      expect(
        (await service.list(TENANT_A, { includeDeleted: true })).find(
          (entry) => entry.key === 'demo'
        )
      ).toMatchObject({ version: 2, deleted_by: USER })
      // A pinned version stays readable from the trash: old decks keep re-rendering.
      expect((await service.get(TENANT_A, 'demo', 1))?.name).toBe('Demo')
      expect((await service.getDetail(TENANT_A, 'demo'))?.deleted_at).not.toBeNull()

      const restored = await service.restore({ tenantId: TENANT_A, key: 'demo' })
      expect(restored).toMatchObject({
        version: 2,
        name: 'Demo 2',
        deleted_at: null,
        purge_at: null,
      })
      expect((await service.get(TENANT_A, 'demo'))?.version).toBe(2)
      expect((await failure(() => service.restore({ tenantId: TENANT_A, key: 'demo' }))).code).toBe(
        'TEMPLATE_NOT_DELETED'
      )
    })

    it('never deletes a built-in; deleting its override reveals the built-in again', async () => {
      expect(
        (
          await failure(() =>
            service.softDelete({ tenantId: TENANT_A, userId: USER, key: 'minutes' })
          )
        ).code
      ).toBe('TEMPLATE_BUILTIN_NOT_DELETABLE')
      expect(
        (await failure(() => service.softDelete({ tenantId: TENANT_A, userId: USER, key: 'nope' })))
          .code
      ).toBe('TEMPLATE_NOT_FOUND')
      await service.update({
        tenantId: TENANT_A,
        userId: USER,
        key: 'minutes',
        expectedVersion: 1,
        patch: { name: 'Protokoll' },
      })
      await service.softDelete({ tenantId: TENANT_A, userId: USER, key: 'minutes' })
      expect(await service.get(TENANT_A, 'minutes')).toMatchObject({
        version: 1,
        origin: 'builtin',
      })
      // Another edit after the delete must not reuse the trashed version number.
      expect(
        (
          await service.update({
            tenantId: TENANT_A,
            userId: USER,
            key: 'minutes',
            expectedVersion: 1,
            patch: { name: 'Protokoll neu' },
          })
        ).version
      ).toBe(3)
      // The trashed history came back with the new version: nothing of this key is left in the trash.
      expect(db.rows.map((row) => [row.version, row.is_active, row.deleted_at])).toEqual([
        [2, false, null],
        [3, true, null],
      ])
    })
  })

  describe('resolver', () => {
    it('defaults to the built-in business theme when a deck names no template', async () => {
      const resolved = await service.resolve({ tenantId: TENANT_A })
      expect(resolved).toMatchObject({ key: 'business', version: 1, pin: 'business@1' })
      expect(resolved.fallback_from).toBeNull()
      expect(resolved.theme).toEqual(PRESENTATION_THEME)
      expect(resolved.outline_instruction).toBe(
        builtinPresentationTemplate('business').record.outline_instruction
      )
    })

    it('keeps an unpinned old deck on business@1 even after the tenant edited business', async () => {
      await service.update({
        tenantId: TENANT_A,
        userId: USER,
        key: 'business',
        expectedVersion: 1,
        patch: { colours: { title: '#000000' } },
      })
      expect((await service.resolve({ tenantId: TENANT_A })).theme).toEqual(PRESENTATION_THEME)
      expect((await service.pinForNewArtifact(TENANT_A, {})).pin).toBe('business@2')
    })

    it('resolves the active version by key and the exact version by pin after an edit', async () => {
      await service.create({ tenantId: TENANT_A, userId: USER, record: record('Demo') })
      const pinAtCreation = (await service.pinForNewArtifact(TENANT_A, { template: 'demo' })).pin
      expect(pinAtCreation).toBe('demo@1')
      await service.update({
        tenantId: TENANT_A,
        userId: USER,
        key: 'demo',
        expectedVersion: 1,
        patch: { colours: { accent: '#FF0000' }, outline_instruction: 'Neu.' },
      })
      const byKey = await service.resolve({ tenantId: TENANT_A, template: 'demo' })
      expect(byKey.pin).toBe('demo@2')
      expect(byKey.theme.palette.accent).toBe('#FF0000')
      expect(byKey.outline_instruction).toBe('Neu.')
      // The pin wins over the spec fields: the old deck keeps its version.
      const byPin = await service.resolve({
        tenantId: TENANT_A,
        templatePin: pinAtCreation,
        template: 'demo',
      })
      expect(byPin.pin).toBe('demo@1')
      expect(byPin.theme.palette.accent).toBe(PRESENTATION_THEME.palette.accent)
      expect(byPin.theme.templateVersion).toBe(1)
      // …also while the template is in the trash.
      await service.softDelete({ tenantId: TENANT_A, userId: USER, key: 'demo' })
      expect((await service.resolve({ tenantId: TENANT_A, templatePin: pinAtCreation })).pin).toBe(
        'demo@1'
      )
    })

    it('falls back to business and says so when a template cannot be resolved', async () => {
      const byKey = await service.resolve({ tenantId: TENANT_A, template: 'gone' })
      expect(byKey).toMatchObject({ pin: 'business@1', fallback_from: 'gone' })
      expect(byKey.theme.notices.fallbackFrom).toBe('gone')
      const byPin = await service.resolve({ tenantId: TENANT_A, templatePin: 'gone@4' })
      expect(byPin).toMatchObject({ pin: 'business@1', fallback_from: 'gone@4' })
      // Another tenant's template is not resolvable either.
      await service.create({ tenantId: TENANT_B, userId: USER, record: record('Demo') })
      expect((await service.resolve({ tenantId: TENANT_A, template: 'demo' })).fallback_from).toBe(
        'demo'
      )
    })

    it('refuses to pin a new deck to a template that does not exist or is in the trash', async () => {
      const missing = await failure(() => service.pinForNewArtifact(TENANT_A, { template: 'gone' }))
      expect(missing.code).toBe('TEMPLATE_NOT_FOUND')
      expect(missing.message).toContain('Available templates: ')
      expect(missing.details?.available).toEqual(
        expect.arrayContaining(['business', 'minutes', 'pitch'])
      )
      await service.create({ tenantId: TENANT_A, userId: USER, record: record('Demo') })
      await service.softDelete({ tenantId: TENANT_A, userId: USER, key: 'demo' })
      for (const spec of [{ template: 'demo' }, { template: 'demo', template_version: 1 }]) {
        expect((await failure(() => service.pinForNewArtifact(TENANT_A, spec))).code).toBe(
          'TEMPLATE_NOT_FOUND'
        )
      }
      expect(
        (
          await failure(() =>
            service.pinForNewArtifact(TENANT_A, { template: 'pitch', template_version: 9 })
          )
        ).message
      ).toContain('has no version 9')
    })

    it('loads the logo into the theme and reports a logo that went missing', async () => {
      loadLogo.mockResolvedValue({ bytes: PNG, mime: 'image/png' })
      await service.create({
        tenantId: TENANT_A,
        userId: USER,
        record: { ...record('Logo'), logo_asset_id: LOGO_ASSET, footer_text: 'ACME' },
      })
      const withLogo = await service.resolve({ tenantId: TENANT_A, template: 'logo' })
      expect(withLogo.theme.logo).toEqual({
        mime: 'image/png',
        base64: PNG.toString('base64'),
        widthPx: 1,
        heightPx: 1,
      })
      expect(withLogo.theme.footerText).toBe('ACME')
      expect(withLogo.logo_missing).toBe(false)
      loadLogo.mockResolvedValue(null)
      const without = await service.resolve({ tenantId: TENANT_A, template: 'logo' })
      expect(without.theme.logo).toBeNull()
      expect(without.logo_missing).toBe(true)
      expect(without.theme.notices.logoMissing).toBe(true)
      expect(
        await service.resolveTheme({
          tenantId: TENANT_A,
          templatePin: null,
          template: 'logo',
          templateVersion: null,
        })
      ).toEqual(without.theme)
    })
  })
})

describe('template helpers', () => {
  it('derives keys from names', () => {
    expect(presentationTemplateKeyFromName('Meeting minutes (ACME)')).toBe('meeting-minutes-acme')
    expect(presentationTemplateKeyFromName('Übersicht für Größe')).toBe('ubersicht-fur-gro-e')
    expect(presentationTemplateKeyFromName('!!!')).toBe('template')
  })

  it('reads PNG and JPEG pixel sizes from the header and rejects other bytes', () => {
    expect(presentationLogoFromBytes(PNG)).toMatchObject({
      mime: 'image/png',
      widthPx: 1,
      heightPx: 1,
    })
    const jpeg = Buffer.from([
      0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x30,
      0x00, 0x60, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01,
    ])
    expect(presentationLogoFromBytes(jpeg)).toMatchObject({
      mime: 'image/jpeg',
      widthPx: 96,
      heightPx: 48,
    })
    expect(presentationLogoFromBytes(Buffer.from('<svg/>'))).toBeNull()
  })
})
