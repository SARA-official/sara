/**
 * Presentation template store, management and resolver.
 *
 * Built-in templates are code (`presentationTemplate.ts`) and exist for every tenant; the table
 * `artifact_template` holds tenant overrides of a built-in key and tenant additions. Every row is
 * one immutable version: an edit inserts the next version and moves `is_active`.
 *
 * Version numbers of a key are one sequence across both origins: a tenant edit of the built-in
 * `business@1` becomes `business@2` for that tenant, so a pin always names exactly one record
 * (tenant row first, then the built-in definition of that version).
 *
 * Deleting follows the deletion lifecycle (docs/product/deletion-lifecycle-2026-10-08.md): all
 * versions of the key go to the trash together and come back together. A trashed override of a
 * built-in key reveals the built-in again. A pinned version stays resolvable while it is in the
 * trash — an existing deck must keep re-rendering as it was created.
 */
import type { Kysely, Selectable } from 'kysely'
import { getDatabase, type ArtifactTemplateTable, type Database } from '../../config/database'
import { assetService } from '../../services/AssetService'
import { getCurrentTemplateLogo } from '../../db/repositories/asset'
import { resolvePreparedObjectMailboxAccess } from '../../services/prepared-metadata/PreparedObjectReadService'
import { validateNativeTemplateSource } from './nativePptxIntake'
import { PRESENTATION_THEME, type PresentationTheme } from '../render/presentationSpec'
import {
  masterIntake,
  type MasterIntakeDeps,
  type MasterIntakeInput,
} from './masterIntake'
import {
  ArtifactTemplateError,
  DEFAULT_PRESENTATION_TEMPLATE_KEY,
  applyPresentationTemplatePatch,
  builtinPresentationTemplate,
  findBuiltinPresentationTemplate,
  formatPresentationTemplatePin,
  listBuiltinPresentationTemplates,
  masterTemplateProblem,
  parsePresentationTemplatePin,
  parsePresentationTemplateRecord,
  presentationTemplateKeySchema,
  presentationThemeFromTemplate,
  type PresentationMaster,
  type PresentationTemplatePatch,
  type PresentationTemplateRecord,
  type PresentationThemeLogo,
} from './presentationTemplate'

export interface PresentationTemplateCatalogueEntry {
  key: string
  name: string
  keywords: string[]
  kind: 'data' | 'master' | 'native'
  outputs: Array<'pptx' | 'pdf'>
}

function normalizeTemplateSelector(value: string): string {
  return value.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().trim()
}

function templatePhraseMatches(value: string, phrase: string): boolean {
  if (!phrase) return false
  const escaped = phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, 'u').test(value)
}

export const PRESENTATION_TEMPLATE_ARTIFACT_TYPE = 'presentation' as const
/** Restorable window of a deleted template (deletion lifecycle rule 1). */
export const ARTIFACT_TEMPLATE_PURGE_AFTER_DAYS = 30
/** Visible limit for a template logo; a larger file is refused when the template is saved. */
export const PRESENTATION_TEMPLATE_LOGO_MAX_BYTES = 2 * 1024 * 1024
export const PRESENTATION_TEMPLATE_LOGO_MIMES = ['image/png', 'image/jpeg'] as const

export type PresentationTemplateOrigin = 'builtin' | 'tenant'

export interface PresentationTemplateView extends PresentationTemplateRecord {
  key: string
  version: number
  /** `<key>@<version>` — the value a deck built with this version stores as `template_pin`. */
  pin: string
  origin: PresentationTemplateOrigin
  /** True when `key` also names a built-in template (a tenant row then overrides it). */
  is_builtin_key: boolean
  is_active: boolean
  created_at: string | null
  created_by_user_id: string | null
  deleted_at: string | null
  deleted_by: string | null
  purge_at: string | null
}

export interface PresentationTemplateDetail extends PresentationTemplateView {
  /** Every stored version of this key for the tenant, plus the built-in versions, ascending. */
  versions: Array<{ version: number; origin: PresentationTemplateOrigin; is_active: boolean }>
}

export interface ResolvedPresentationTemplate {
  key: string
  version: number
  pin: string
  record: PresentationTemplateRecord
  theme: PresentationTheme
  outline_instruction: string
  /** Set when the requested template could not be resolved and `business` was used instead. */
  fallback_from: string | null
  /** True when the record names a logo that could not be loaded; the deck renders without it. */
  logo_missing: boolean
}

export interface PresentationTemplateRequest {
  tenantId: string
  /** `artifact_revision.template_pin`; wins over the spec fields. */
  templatePin?: string | null
  template?: string | null
  templateVersion?: number | null
}

export type PresentationTemplateLogoLoader = (input: {
  tenantId: string
  assetId: string
}) => Promise<{ bytes: Buffer; mime: string } | null>

type TemplateRow = Selectable<ArtifactTemplateTable>

function iso(value: Date | string | null): string | null {
  if (value === null) return null
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString()
}

function recordFromRow(row: TemplateRow): PresentationTemplateRecord {
  const spec =
    row.spec !== null && typeof row.spec === 'object' && !Array.isArray(row.spec)
      ? (row.spec as Record<string, unknown>)
      : {}
  return parsePresentationTemplateRecord({
    ...spec,
    kind: row.kind,
    name: row.name,
    description: row.description,
  })
}

function viewFromRow(row: TemplateRow): PresentationTemplateView {
  return {
    ...recordFromRow(row),
    key: row.template_key,
    version: row.version,
    pin: formatPresentationTemplatePin({ key: row.template_key, version: row.version }),
    origin: 'tenant',
    is_builtin_key: findBuiltinPresentationTemplate(row.template_key) !== null,
    is_active: row.is_active,
    created_at: iso(row.created_at),
    created_by_user_id: row.created_by_user_id,
    deleted_at: iso(row.deleted_at),
    deleted_by: row.deleted_by,
    purge_at: iso(row.purge_at),
  }
}

function viewFromBuiltin(key: string, version?: number): PresentationTemplateView | null {
  const builtin = findBuiltinPresentationTemplate(key, version)
  if (!builtin) return null
  return {
    ...builtin.record,
    keywords: builtin.record.keywords ?? [],
    key: builtin.key,
    version: builtin.version,
    pin: formatPresentationTemplatePin(builtin),
    origin: 'builtin',
    is_builtin_key: true,
    is_active: true,
    created_at: null,
    created_by_user_id: null,
    deleted_at: null,
    deleted_by: null,
    purge_at: null,
  }
}

/**
 * The ONE view → record conversion: a stored/edited view carries optional blocks (`fit`,
 * `master`) that a hand-picked field list silently drops, and a dropped `fit` renders a template
 * that opted into "An den Platz anpassen" with today's fixed sizes instead (Demo QA D3, the
 * template preview). Both the service and the settings route convert through this function.
 */
export function recordOfView(view: PresentationTemplateView): PresentationTemplateRecord {
  return parsePresentationTemplateRecord({
    kind: view.kind,
    name: view.name,
    description: view.description,
    keywords: view.keywords ?? [],
    colours: view.colours,
    heading_font: view.heading_font,
    body_font: view.body_font,
    logo_asset_id: view.logo_asset_id,
    footer_text: view.footer_text,
    slide_size: view.slide_size,
    layout_hints: view.layout_hints,
    outline_instruction: view.outline_instruction,
    // Both blocks are OPTIONAL on the record and must stay absent when the view has none: an
    // absent `fit` is what keeps a stored pin rendering byte-identically, and dropping `master`
    // here would silently strip an uploaded template on its first edit.
    ...(view.fit === undefined ? {} : { fit: view.fit }),
    ...(view.master === undefined ? {} : { master: view.master }),
    ...(view.native === undefined ? {} : { native: view.native }),
  })
}

function parseKey(key: string): string {
  const parsed = presentationTemplateKeySchema.safeParse(key)
  if (!parsed.success) {
    throw new ArtifactTemplateError('TEMPLATE_INVALID', parsed.error.issues[0].message, {
      issues: [{ path: 'key', message: parsed.error.issues[0].message }],
    })
  }
  return parsed.data
}

/** `Meeting minutes (ACME)` → `meeting-minutes-acme`; `template` when nothing usable remains. */
export function presentationTemplateKeyFromName(name: string): string {
  const slug = name
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 56)
    .replace(/-+$/g, '')
  return slug.length > 0 ? slug : 'template'
}

/** Pixel size of a PNG or JPEG from its header; null when the bytes are neither. */
export function presentationLogoFromBytes(bytes: Buffer): PresentationThemeLogo | null {
  const base64 = (): string => bytes.toString('base64')
  if (
    bytes.length >= 24 &&
    bytes.readUInt32BE(0) === 0x89504e47 &&
    bytes.readUInt32BE(4) === 0x0d0a1a0a &&
    bytes.toString('latin1', 12, 16) === 'IHDR'
  ) {
    const widthPx = bytes.readUInt32BE(16)
    const heightPx = bytes.readUInt32BE(20)
    if (widthPx < 1 || heightPx < 1) return null
    return { mime: 'image/png', base64: base64(), widthPx, heightPx }
  }
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    let offset = 2
    while (offset + 9 < bytes.length) {
      if (bytes[offset] !== 0xff) return null
      const marker = bytes[offset + 1]
      if (marker === 0xff) {
        offset += 1
        continue
      }
      // Start-of-frame markers carry the size; C4/C8/CC are tables, not frames.
      if (
        marker >= 0xc0 &&
        marker <= 0xcf &&
        marker !== 0xc4 &&
        marker !== 0xc8 &&
        marker !== 0xcc
      ) {
        const heightPx = bytes.readUInt16BE(offset + 5)
        const widthPx = bytes.readUInt16BE(offset + 7)
        if (widthPx < 1 || heightPx < 1) return null
        return { mime: 'image/jpeg', base64: base64(), widthPx, heightPx }
      }
      offset += 2 + bytes.readUInt16BE(offset + 2)
    }
  }
  return null
}

/**
 * Reads the current version of a tenant asset as a logo. A template is tenant-wide, so the logo
 * must be an ordinary tenant asset: Work-capture recordings (private to their owner) and deleted
 * assets are not eligible.
 */
export function createAssetLogoLoader(
  db: Kysely<Database> = getDatabase(),
  readVersion: (input: {
    tenantId: string
    assetVersionId: string
  }) => Promise<{ bytes: Buffer } | null> = (input) => assetService.readPersistedVersion(input)
): PresentationTemplateLogoLoader {
  return async ({ tenantId, assetId }) => {
    const row = await getCurrentTemplateLogo(db, tenantId, assetId)
    if (!row) return null
    const persisted = await readVersion({
      tenantId,
      assetVersionId: row.asset_version_id,
    })
    return persisted ? { bytes: persisted.bytes, mime: row.mime ?? '' } : null
  }
}

export class ArtifactTemplateService {
  private readonly loadLogo: PresentationTemplateLogoLoader
  private readonly intakeDeps: MasterIntakeDeps

  constructor(
    private readonly db: Kysely<Database> = getDatabase(),
    loadLogo?: PresentationTemplateLogoLoader,
    private readonly now: () => Date = () => new Date(),
    intakeDeps?: MasterIntakeDeps
  ) {
    this.loadLogo = loadLogo ?? createAssetLogoLoader(db)
    this.intakeDeps = intakeDeps ?? {}
  }

  // -------------------------------------------------------------------------
  // reads
  // -------------------------------------------------------------------------

  /**
   * Active templates of a tenant: tenant templates (their active version) plus every built-in
   * the tenant has not overridden. `includeDeleted` adds the templates in the trash.
   */
  async list(
    tenantId: string,
    options: { includeDeleted?: boolean } = {}
  ): Promise<PresentationTemplateView[]> {
    const rows = await this.baseQuery(tenantId).where('is_active', '=', true).execute()
    const live = rows.filter((row) => row.deleted_at === null)
    const overridden = new Set(live.map((row) => row.template_key))
    const views = [
      ...listBuiltinPresentationTemplates()
        .filter((builtin) => !overridden.has(builtin.key))
        .filter(
          (builtin, _index, all) =>
            !all.some((other) => other.key === builtin.key && other.version > builtin.version)
        )
        .map((builtin) => viewFromBuiltin(builtin.key, builtin.version)!),
      ...live.map(viewFromRow),
    ].sort(
      (left, right) => left.name.localeCompare(right.name) || left.key.localeCompare(right.key)
    )
    if (options.includeDeleted !== true) return views
    return [...views, ...rows.filter((row) => row.deleted_at !== null).map(viewFromRow)]
  }

  /**
   * Without `version`: the template new decks use (tenant active version, else the built-in);
   * a template in the trash is not returned. With `version`: that exact record, also from the
   * trash, because pins must stay resolvable.
   */
  async get(
    tenantId: string,
    key: string,
    version?: number
  ): Promise<PresentationTemplateView | null> {
    if (version !== undefined) {
      const row = await this.baseQuery(tenantId)
        .where('template_key', '=', key)
        .where('version', '=', version)
        .executeTakeFirst()
      return row ? viewFromRow(row) : viewFromBuiltin(key, version)
    }
    const row = await this.baseQuery(tenantId)
      .where('template_key', '=', key)
      .where('is_active', '=', true)
      .where('deleted_at', 'is', null)
      .executeTakeFirst()
    return row ? viewFromRow(row) : viewFromBuiltin(key)
  }

  /** `get` plus the version list of the key; also returns a template that is in the trash. */
  async getDetail(
    tenantId: string,
    key: string,
    version?: number
  ): Promise<PresentationTemplateDetail | null> {
    const rows = await this.baseQuery(tenantId).where('template_key', '=', key).execute()
    const selected =
      (await this.get(tenantId, key, version)) ??
      (version === undefined
        ? (rows.filter((row) => row.is_active).map(viewFromRow)[0] ?? null)
        : null)
    if (!selected) return null
    const tenantVersions = new Set(rows.map((row) => row.version))
    const versions = [
      ...listBuiltinPresentationTemplates()
        .filter((builtin) => builtin.key === key && !tenantVersions.has(builtin.version))
        .map((builtin) => ({
          version: builtin.version,
          origin: 'builtin' as const,
          is_active: false,
        })),
      ...rows.map((row) => ({
        version: row.version,
        origin: 'tenant' as const,
        is_active: row.is_active && row.deleted_at === null,
      })),
    ].sort((left, right) => left.version - right.version)
    if (!versions.some((entry) => entry.is_active)) {
      const builtin = findBuiltinPresentationTemplate(key)
      const entry = versions.find(
        (candidate) => candidate.origin === 'builtin' && candidate.version === builtin?.version
      )
      if (entry) entry.is_active = true
    }
    return { ...selected, versions }
  }

  // -------------------------------------------------------------------------
  // writes
  // -------------------------------------------------------------------------

  /** Creates version 1 of a new tenant template. Without `key` one is derived from the name. */
  async create(input: {
    tenantId: string
    userId: string
    key?: string
    record: unknown
    /** Uploaded template files: their intake result becomes the record's `master` block. */
    masterIntake?: MasterIntakeInput | null
  }): Promise<PresentationTemplateView> {
    const master = await this.intakeMaster(
      input.tenantId,
      input.userId,
      input.key ?? null,
      input.masterIntake
    )
    const record = parsePresentationTemplateRecord(
      master === null
        ? input.record
        : { ...(input.record as Record<string, unknown>), master }
    )
    this.assertMasterStorable(record)
    if (record.native) record.native = await this.validateNativeSource(input.tenantId, input.userId, record)
    await this.assertLogoUsable(input.tenantId, record)
    const taken = new Set([
      ...listBuiltinPresentationTemplates().map((builtin) => builtin.key),
      ...(
        await this.db
          .selectFrom('artifact_template')
          .select('template_key')
          .distinct()
          .where('tenant_id', '=', input.tenantId)
          .where('artifact_type', '=', PRESENTATION_TEMPLATE_ARTIFACT_TYPE)
          .execute()
      ).map((row) => row.template_key),
    ])
    let key: string
    if (input.key !== undefined) {
      key = parseKey(input.key)
      if (taken.has(key)) {
        throw new ArtifactTemplateError(
          'TEMPLATE_KEY_EXISTS',
          `A presentation template with the key '${key}' already exists (active, built-in, or in the trash). Choose another key, or edit or restore the existing template.`,
          { key }
        )
      }
    } else {
      const base = presentationTemplateKeyFromName(record.name)
      key = base
      for (let suffix = 2; taken.has(key); suffix++) key = `${base}-${suffix}`
    }
    return this.insertVersion(input.tenantId, input.userId, key, 1, record)
  }

  /**
   * An edit: validates the merged record and stores it as the next version, which becomes the
   * active one. Editing a built-in key the tenant has not touched yet creates the tenant's
   * override. `expectedVersion` is the version the editor loaded; a different active version
   * answers TEMPLATE_VERSION_CONFLICT instead of overwriting someone else's edit.
   */
  async update(input: {
    tenantId: string
    userId: string
    key: string
    expectedVersion: number
    patch: PresentationTemplatePatch
    /** New uploaded template files: their intake result replaces the record's `master` block. */
    masterIntake?: MasterIntakeInput | null
  }): Promise<PresentationTemplateView> {
    const current = await this.get(input.tenantId, input.key)
    if (!current) throw this.notFound(input.key)
    if (current.version !== input.expectedVersion) {
      throw new ArtifactTemplateError(
        'TEMPLATE_VERSION_CONFLICT',
        `The template '${input.key}' is at version ${current.version}, not ${input.expectedVersion}; reload it and apply the change again.`,
        {
          key: input.key,
          current_version: current.version,
          expected_version: input.expectedVersion,
        }
      )
    }
    const master = await this.intakeMaster(
      input.tenantId,
      input.userId,
      input.key,
      input.masterIntake
    )
    const record = applyPresentationTemplatePatch(
      recordOfView(current),
      master === null
        ? input.patch
        : { ...input.patch, master: master as unknown as Record<string, unknown> }
    )
    this.assertMasterStorable(record)
    if (record.native && !current.native) record.native = await this.validateNativeSource(input.tenantId, input.userId, record)
    await this.assertLogoUsable(input.tenantId, record)
    return this.insertVersion(
      input.tenantId,
      input.userId,
      input.key,
      (await this.highestVersion(input.tenantId, input.key)) + 1,
      record
    )
  }

  /** Copies the current version of `key` into a new tenant template (version 1). */
  async duplicate(input: {
    tenantId: string
    userId: string
    key: string
    name?: string
    newKey?: string
  }): Promise<PresentationTemplateView> {
    const source = await this.get(input.tenantId, input.key)
    if (!source) throw this.notFound(input.key)
    return this.create({
      tenantId: input.tenantId,
      userId: input.userId,
      ...(input.newKey === undefined ? {} : { key: input.newKey }),
      record: { ...recordOfView(source), name: input.name ?? `${source.name} (Kopie)` },
    })
  }

  /**
   * Moves all versions of a tenant template to the trash. A built-in template itself cannot be
   * deleted; deleting a tenant override of a built-in key reveals the built-in again.
   */
  async softDelete(input: {
    tenantId: string
    userId: string
    key: string
  }): Promise<PresentationTemplateView> {
    const active = await this.baseQuery(input.tenantId)
      .where('template_key', '=', input.key)
      .where('is_active', '=', true)
      .where('deleted_at', 'is', null)
      .executeTakeFirst()
    if (!active) {
      if (findBuiltinPresentationTemplate(input.key)) {
        throw new ArtifactTemplateError(
          'TEMPLATE_BUILTIN_NOT_DELETABLE',
          `'${input.key}' is a built-in template and cannot be deleted; it can be edited or duplicated.`,
          { key: input.key }
        )
      }
      throw this.notFound(input.key)
    }
    const deletedAt = this.now()
    const purgeAt = new Date(
      deletedAt.getTime() + ARTIFACT_TEMPLATE_PURGE_AFTER_DAYS * 24 * 60 * 60 * 1000
    )
    await this.db
      .updateTable('artifact_template')
      .set({ deleted_at: deletedAt, deleted_by: input.userId, purge_at: purgeAt })
      .where('tenant_id', '=', input.tenantId)
      .where('artifact_type', '=', PRESENTATION_TEMPLATE_ARTIFACT_TYPE)
      .where('template_key', '=', input.key)
      .where('deleted_at', 'is', null)
      .execute()
    return viewFromRow({
      ...active,
      deleted_at: deletedAt,
      deleted_by: input.userId,
      purge_at: purgeAt,
    })
  }

  /** Brings a template back from the trash with all its versions; the same version is active. */
  async restore(input: { tenantId: string; key: string }): Promise<PresentationTemplateView> {
    const restored = await this.db
      .updateTable('artifact_template')
      .set({ deleted_at: null, deleted_by: null, purge_at: null })
      .where('tenant_id', '=', input.tenantId)
      .where('artifact_type', '=', PRESENTATION_TEMPLATE_ARTIFACT_TYPE)
      .where('template_key', '=', input.key)
      .where('deleted_at', 'is not', null)
      .returningAll()
      .execute()
    const active = restored.find((row) => row.is_active)
    if (!active) {
      throw new ArtifactTemplateError(
        'TEMPLATE_NOT_DELETED',
        `No deleted presentation template '${input.key}' was found in the trash.`,
        { key: input.key }
      )
    }
    return viewFromRow(active)
  }

  // -------------------------------------------------------------------------
  // resolver
  // -------------------------------------------------------------------------

  /**
   * The pin a NEW deck stores. No template named = the tenant's current `business`. A named
   * template that does not exist (or is in the trash) is an error listing the complete catalogue —
   * a new deck never silently gets a different template than the one asked for.
   */
  async pinForNewArtifact(
    tenantId: string,
    spec: { template?: string | null; template_version?: number | null }
  ): Promise<{ key: string; version: number; pin: string }> {
    const wanted = spec.template ?? DEFAULT_PRESENTATION_TEMPLATE_KEY
    const available = await this.catalogue(tenantId)
    const normalized = normalizeTemplateSelector(wanted)
    const pinned = parsePresentationTemplatePin(normalized)
    // A canonical key always identifies its template, even when another record uses it as a
    // keyword. This also keeps an omitted selector's configured default unambiguous.
    const keyed = available.filter((template) => normalizeTemplateSelector(template.key) === normalized)
    const candidates = pinned ? available.filter((template) => template.key === pinned.key)
      : keyed.length > 0 ? keyed : available.filter((template) =>
        [template.name, ...template.keywords].some((phrase) => {
          const candidate = normalizeTemplateSelector(phrase)
          return templatePhraseMatches(candidate, normalized) || templatePhraseMatches(normalized, candidate)
        }))
    if (candidates.length > 1) {
      throw new ArtifactTemplateError('TEMPLATE_AMBIGUOUS',
        `Presentation template '${wanted}' matches several available templates.`,
        { template: wanted, candidates })
    }
    const candidate = candidates[0]
    const version = spec.template_version ?? pinned?.version
    const view = pinned ? await this.get(tenantId, pinned.key, version)
      : candidate ? await this.get(tenantId, candidate.key, version) : null
    if (!view || (!pinned && view.deleted_at !== null)) {
      throw new ArtifactTemplateError('TEMPLATE_NOT_FOUND',
        `Presentation template '${wanted}'${version == null ? '' : ` at version ${version}`} was not found.`,
        { template: wanted, template_version: version ?? null, available })
    }
    return { key: view.key, version: view.version, pin: view.pin }
  }

  /** Complete, tenant-scoped model catalogue; native is a mode of a master record. */
  async catalogue(tenantId: string): Promise<PresentationTemplateCatalogueEntry[]> {
    return (await this.list(tenantId)).map((template) => ({
      key: template.key, name: template.name, keywords: template.keywords ?? [],
      kind: template.native ? 'native' : template.kind,
      outputs: ['pptx', 'pdf'],
    }))
  }

  /**
   * Rendering resolver: `(tenant, pin | template key, version?) → theme + outline instruction`.
   *
   * Order: the stored pin, then the spec's template (+ version, else the active version), then
   * the built-in `business@1` — which is what every deck created before templates existed keeps
   * rendering with. A template that cannot be resolved falls back to the built-in `business`
   * and says so in `fallback_from`; rendering does not fail on a missing template.
   */
  async resolve(request: PresentationTemplateRequest): Promise<ResolvedPresentationTemplate> {
    const pinned = parsePresentationTemplatePin(request.templatePin)
    const wanted =
      pinned ??
      (request.template != null
        ? { key: request.template, version: request.templateVersion ?? undefined }
        : null)
    if (wanted === null) return this.resolved(request.tenantId, this.defaultView(), null)
    const view = await this.get(request.tenantId, wanted.key, wanted.version)
    if (view) return this.resolved(request.tenantId, view, null)
    return this.resolved(
      request.tenantId,
      this.defaultView(),
      wanted.version === undefined ? wanted.key : `${wanted.key}@${wanted.version}`
    )
  }

  /** Renderer port (`PresentationRendererDeps.resolveTheme`). */
  async resolveTheme(request: {
    tenantId: string
    templatePin: string | null
    template: string | null
    templateVersion: number | null
  }): Promise<PresentationTheme> {
    return (await this.resolve(request)).theme
  }

  /** Theme of an unsaved record (template preview); `pin` labels the evidence only. */
  async themeForRecord(
    tenantId: string,
    record: PresentationTemplateRecord,
    pin: { key: string; version: number }
  ): Promise<PresentationTheme> {
    const logo = await this.loadThemeLogo(tenantId, record)
    return {
      ...presentationThemeFromTemplate(record, pin, logo),
      notices: { fallbackFrom: null, logoMissing: record.logo_asset_id !== null && logo === null },
    }
  }

  // -------------------------------------------------------------------------
  // internals
  // -------------------------------------------------------------------------

  private baseQuery(tenantId: string) {
    return this.db
      .selectFrom('artifact_template')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('artifact_type', '=', PRESENTATION_TEMPLATE_ARTIFACT_TYPE)
  }

  private defaultView(): PresentationTemplateView {
    return viewFromBuiltin(DEFAULT_PRESENTATION_TEMPLATE_KEY, PRESENTATION_THEME.templateVersion)!
  }

  private async resolved(
    tenantId: string,
    view: PresentationTemplateView,
    fallbackFrom: string | null
  ): Promise<ResolvedPresentationTemplate> {
    const record = recordOfView(view)
    const logo = await this.loadThemeLogo(tenantId, record)
    const logoMissing = record.logo_asset_id !== null && logo === null
    return {
      key: view.key,
      version: view.version,
      pin: view.pin,
      record,
      theme: {
        ...presentationThemeFromTemplate(record, view, logo),
        notices: { fallbackFrom, logoMissing },
      },
      outline_instruction: record.outline_instruction,
      fallback_from: fallbackFrom,
      logo_missing: logoMissing,
    }
  }

  private async loadThemeLogo(
    tenantId: string,
    record: PresentationTemplateRecord
  ): Promise<PresentationThemeLogo | null> {
    if (record.logo_asset_id === null) return null
    const loaded = await this.loadLogo({ tenantId, assetId: record.logo_asset_id })
    if (!loaded || loaded.bytes.length > PRESENTATION_TEMPLATE_LOGO_MAX_BYTES) return null
    return presentationLogoFromBytes(loaded.bytes)
  }

  /**
   * Runs the master intake for uploaded template files and returns the record's `master` block, or
   * null when no files were given. The page assets are written during this call, so it runs before
   * the record is validated: an invalid record leaves the rasters stored but unreferenced, which
   * the ordinary DAM deletion path reclaims, and never leaves a template pointing at missing bytes.
   */
  private async intakeMaster(
    tenantId: string,
    userId: string,
    key: string | null,
    requested: MasterIntakeInput | null | undefined
  ): Promise<PresentationMaster | null> {
    if (requested === undefined || requested === null) return null
    return masterIntake(
      tenantId,
      userId,
      { ...requested, key: requested.key ?? key },
      this.intakeDeps
    )
  }

  /**
   * A master with no page serving `bullets`, or a title page without its subtitle body zone, is
   * refused at the write instead of being stored as a template that fails later. UNCONFIRMED pages
   * are stored on purpose — the editor is what confirms them — and until then `masterTemplateProblem`
   * keeps the template off the render path and off the process default.
   */
  private assertMasterStorable(record: PresentationTemplateRecord): void {
    const problem = masterTemplateProblem(record)
    if (problem !== 'MASTER_NO_BULLETS_PAGE' && problem !== 'MASTER_TITLE_NO_BODY_ZONE') return
    if (problem === 'MASTER_TITLE_NO_BODY_ZONE') {
      throw new ArtifactTemplateError(
        'TEMPLATE_INVALID',
        'Eine Seite für das Titel-Layout braucht eine Textzone für den Untertitel.',
        { problem }
      )
    }
    throw new ArtifactTemplateError(
      'TEMPLATE_INVALID',
      'Die Vorlage braucht eine Seite, die dem Layout „Aufzählung“ (bullets) zugeordnet ist.',
      { problem: 'MASTER_NO_BULLETS_PAGE' }
    )
  }

  private async validateNativeSource(tenantId: string, userId: string, record: PresentationTemplateRecord) {
    const mailboxAccess = await resolvePreparedObjectMailboxAccess(this.db, { use: 'reading',
      tenantId, userId, humanAssetRead: true,
    })
    const native = await validateNativeTemplateSource({ tenantId, userId, native: record.native!, mailboxAccess })
    return parsePresentationTemplateRecord({ ...record, native }).native!
  }

  /** Saving a template with a logo that cannot be rendered is refused, with the reason. */
  private async assertLogoUsable(
    tenantId: string,
    record: PresentationTemplateRecord
  ): Promise<void> {
    if (record.logo_asset_id === null) return
    const loaded = await this.loadLogo({ tenantId, assetId: record.logo_asset_id })
    const reason = !loaded
      ? 'the file was not found among the workspace files'
      : loaded.bytes.length > PRESENTATION_TEMPLATE_LOGO_MAX_BYTES
        ? `the file is larger than ${PRESENTATION_TEMPLATE_LOGO_MAX_BYTES / (1024 * 1024)} MB`
        : presentationLogoFromBytes(loaded.bytes) === null
          ? 'the file is neither a PNG nor a JPEG image'
          : null
    if (reason !== null) {
      throw new ArtifactTemplateError(
        'TEMPLATE_LOGO_NOT_USABLE',
        `The logo cannot be used: ${reason}. Allowed: PNG or JPEG up to ${PRESENTATION_TEMPLATE_LOGO_MAX_BYTES / (1024 * 1024)} MB.`,
        { logo_asset_id: record.logo_asset_id }
      )
    }
  }

  private async highestVersion(tenantId: string, key: string): Promise<number> {
    const rows = await this.db
      .selectFrom('artifact_template')
      .select('version')
      .where('tenant_id', '=', tenantId)
      .where('artifact_type', '=', PRESENTATION_TEMPLATE_ARTIFACT_TYPE)
      .where('template_key', '=', key)
      .execute()
    return Math.max(
      0,
      ...rows.map((row) => row.version),
      ...listBuiltinPresentationTemplates()
        .filter((builtin) => builtin.key === key)
        .map((builtin) => builtin.version)
    )
  }

  /** Moves `is_active` to the new version and inserts it, in one transaction. */
  private async insertVersion(
    tenantId: string,
    userId: string,
    key: string,
    version: number,
    record: PresentationTemplateRecord
  ): Promise<PresentationTemplateView> {
    const { kind, name, description, ...spec } = record
    try {
      const row = await this.db.transaction().execute(async (trx) => {
        // Earlier versions of the key stay as history. If they were in the trash (a deleted
        // override of a built-in key that is now edited again) they come back with the new
        // version, so one key never has a live and a trashed history side by side.
        await trx
          .updateTable('artifact_template')
          .set({ is_active: false, deleted_at: null, deleted_by: null, purge_at: null })
          .where('tenant_id', '=', tenantId)
          .where('artifact_type', '=', PRESENTATION_TEMPLATE_ARTIFACT_TYPE)
          .where('template_key', '=', key)
          .execute()
        return trx
          .insertInto('artifact_template')
          .values({
            tenant_id: tenantId,
            artifact_type: PRESENTATION_TEMPLATE_ARTIFACT_TYPE,
            template_key: key,
            version,
            kind,
            name,
            description,
            spec,
            is_active: true,
            created_by_user_id: userId,
          })
          .returningAll()
          .executeTakeFirstOrThrow()
      })
      return viewFromRow(row)
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code === '23505') {
        throw new ArtifactTemplateError(
          'TEMPLATE_VERSION_CONFLICT',
          `The template '${key}' was changed at the same time; reload it and apply the change again.`,
          { key, version }
        )
      }
      throw error
    }
  }

  private notFound(key: string): ArtifactTemplateError {
    return new ArtifactTemplateError(
      'TEMPLATE_NOT_FOUND',
      `Presentation template '${key}' does not exist.`,
      { template: key }
    )
  }
}

let sharedService: ArtifactTemplateService | null = null

/** Process-wide instance on the shared database handle (created on first use). */
export function getArtifactTemplateService(): ArtifactTemplateService {
  sharedService ??= new ArtifactTemplateService()
  return sharedService
}

export { builtinPresentationTemplate }
