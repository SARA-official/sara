import { getApiBaseUrl } from '../api-config'
import { getAuthHeaders } from '../auth-utils'

/**
 * Presentation templates (Settings → Prozesse → "Audio → Präsentation" → Vorlagen).
 * Mirrors `apps/core/src/routes/settings-presentation-templates.ts` and the record of
 * `apps/core/src/artifacts/templates/presentationTemplate.ts`.
 */
export const PRESENTATION_TEMPLATE_LAYOUTS = [
  'title',
  'bullets',
  'figure',
  'split',
  'table',
  'metrics',
] as const
export type PresentationTemplateLayout = (typeof PRESENTATION_TEMPLATE_LAYOUTS)[number]

export const PRESENTATION_TEMPLATE_LAYOUT_USES = ['prefer', 'allow', 'avoid'] as const
export type PresentationTemplateLayoutUse = (typeof PRESENTATION_TEMPLATE_LAYOUT_USES)[number]

export const PRESENTATION_TEMPLATE_SLIDE_SIZES = ['16:9', '4:3'] as const
export type PresentationTemplateSlideSize = (typeof PRESENTATION_TEMPLATE_SLIDE_SIZES)[number]

/** "Textanpassung": `fixed` keeps the sizes as designed, `fit` lets them move inside a range. */
export const PRESENTATION_TEMPLATE_FIT_MODES = ['fixed', 'fit'] as const
export type PresentationTemplateFitMode = (typeof PRESENTATION_TEMPLATE_FIT_MODES)[number]

export const PRESENTATION_TEMPLATE_FIT_ALIGNS = ['top', 'middle'] as const
export type PresentationTemplateFitVerticalAlign = (typeof PRESENTATION_TEMPLATE_FIT_ALIGNS)[number]

/** The text roles a deck sizes; the editor renders one group of four inputs per role. */
export const PRESENTATION_TEMPLATE_FIT_ROLES = [
  'title',
  'body',
  'table_cell',
  'metric_value',
  'metric_label',
] as const
export type PresentationTemplateFitRole = (typeof PRESENTATION_TEMPLATE_FIT_ROLES)[number]

/** One role's range: font size in pt, line spacing as a factor of the font size. */
export interface PresentationTemplateFitRoleRange {
  min_font_pt: number
  max_font_pt: number
  min_line_spacing: number
  max_line_spacing: number
}

export interface PresentationTemplateFit {
  mode: PresentationTemplateFitMode
  vertical_align: PresentationTemplateFitVerticalAlign
  roles: Record<PresentationTemplateFitRole, PresentationTemplateFitRoleRange>
}

/**
 * The zone roles of an uploaded master (Core `presentationMasterZoneSchema`). `protected` marks a
 * rectangle SARA must never write into (a logo, a fixed diagram); the others name the text they
 * carry. `fit_role` says which "Textanpassung" range sizes that zone.
 */
export const PRESENTATION_MASTER_ZONE_ROLES = ['title', 'body', 'table', 'metrics', 'protected'] as const
export type PresentationMasterZoneRole = (typeof PRESENTATION_MASTER_ZONE_ROLES)[number]

/**
 * The named limits of a master intake, mirrored from Core's own intake report so the input and the
 * refusal say the same numbers: at most 50 MB, at most 30 pages, rasterised at 150 dpi.
 */
export const PRESENTATION_MASTER_LIMITS = {
  pdfMaxBytes: 50 * 1024 * 1024,
  pdfMaxPages: 30,
  rasterDpi: 150,
  pdfMime: 'application/pdf',
  pptxMime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  zoneIdMaxChars: 40,
  /** Core's zone bounds in inches (`presentationMasterZoneSchema`). */
  zoneIn: { min: 0, max: 100, minSize: 0.1, step: 0.05 },
} as const

/** One rectangle on a master page, in inches from the page's top-left corner. */
export interface PresentationMasterZone {
  id: string
  role: PresentationMasterZoneRole
  fit_role: PresentationTemplateFitRole | null
  x_in: number
  y_in: number
  w_in: number
  h_in: number
}

/** One page of the template PDF: its rasterised background, the layouts it serves, its zones. */
export interface PresentationMasterPage {
  page_index: number
  page_asset_id: string
  /** Which of the six slide layouts this page serves; one page may serve several. */
  roles: PresentationTemplateLayout[]
  /** All zones of a page are confirmed together; an unconfirmed page never renders. */
  confirmed: boolean
  zones: PresentationMasterZone[]
}

export interface PresentationMasterTheme {
  colours: Record<string, string> | null
  heading_font: string | null
  body_font: string | null
}

/** The uploaded template (kind 'master'): its PDF, optionally the matching PPTX, its pages. */
export interface PresentationMaster {
  pdf_asset_id: string
  pptx_asset_id: string | null
  slide_size: { w_in: number; h_in: number }
  raster_dpi: number
  theme: PresentationMasterTheme | null
  pages: PresentationMasterPage[]
}

/** Why a master cannot render or become the default; `null` = usable. Mirrors Core's function. */
export type PresentationMasterProblemCode =
  | 'MASTER_UNCONFIRMED_PAGES'
  | 'MASTER_NO_BULLETS_PAGE'
  | 'MASTER_TITLE_NO_BODY_ZONE'

/**
 * Port of `masterTemplateProblem` in Core's `presentationTemplate.ts:281`. The two must agree: the
 * editor refuses the same save the backend refuses, and the default-template select disables an
 * entry for the same reason the backend would not render it.
 */
export function masterTemplateProblem(
  record: Pick<PresentationTemplateRecord, 'kind' | 'master'>
): PresentationMasterProblemCode | null {
  if (record.kind !== 'master' || record.master === undefined || record.master === null) return null
  if (!record.master.pages.some((page) => page.roles.includes('bullets'))) {
    return 'MASTER_NO_BULLETS_PAGE'
  }
  if (record.master.pages.some((page) => !page.confirmed)) return 'MASTER_UNCONFIRMED_PAGES'
  if (
    record.master.pages.some(
      (page) => page.roles.includes('title') && !page.zones.some((zone) => zone.role === 'body')
    )
  ) {
    return 'MASTER_TITLE_NO_BODY_ZONE'
  }
  return null
}

/**
 * Whether a template may be the process default or start a deck, and why not. One owner of the
 * rule: the default-template select and the master editor both read it, so a disabled entry and
 * the sentence in the editor can never disagree.
 */
export function templateUseGuard(
  record: Pick<PresentationTemplateRecord, 'kind' | 'master'>
): { disabled: boolean; problem: PresentationMasterProblemCode | null; reasonKey: string | null } {
  const problem = masterTemplateProblem(record)
  return {
    disabled: problem !== null,
    problem,
    reasonKey: problem ? `audioPresentation.templates.master.problem.${problem}` : null,
  }
}

/** The limits the backend enforces; shown next to the fields they apply to. */
export const PRESENTATION_TEMPLATE_LIMITS = {
  nameMaxChars: 120,
  descriptionMaxChars: 2_000,
  footerMaxChars: 100,
  layoutHintMaxChars: 500,
  outlineInstructionMaxChars: 12_000,
  fontMaxChars: 60,
  logoMaxBytes: 2 * 1024 * 1024,
  logoMimes: ['image/png', 'image/jpeg'],
} as const

/** Native PowerPoint layout catalogue; editable fields are purpose and enabled only. */
export interface PresentationNativeField {
  field: string
  idx: number
  type: string
  placeholder_name: string
  kind: 'text' | 'list'
  font_pt: number
  chars_per_line: number
  max_lines: number
  max_chars: number
  numbered: boolean
  bulleted: boolean
  off_slide: boolean
}

export interface PresentationNativeLayout {
  id: string
  index: number
  name: string
  kind: string
  purpose: string
  enabled: boolean
  fields: PresentationNativeField[]
}

export interface PresentationNative {
  pptx_asset_id: string
  pptx_asset_version_id: string
  sha256: string
  catalogue: {
    schema: 'native-pptx-catalogue.v1'
    slide_size_emu: [number, number]
    layouts: PresentationNativeLayout[]
  }
}

export const PRESENTATION_NATIVE_LIMITS = {
  maxBytes: 50 * 1024 * 1024,
  purposeMaxChars: 2_000,
  pptxMime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  potxMime: 'application/vnd.openxmlformats-officedocument.presentationml.template',
} as const

export interface PresentationTemplateRecord {
  kind: 'data' | 'master'
  name: string
  description: string
  /** Words or phrases used to select this template; legacy records read as an empty list. */
  keywords?: string[]
  /** Exactly the keys the record has; the editor renders one input per key. */
  colours: Record<string, string>
  heading_font: string
  body_font: string
  logo_asset_id: string | null
  footer_text: string | null
  slide_size: PresentationTemplateSlideSize
  layout_hints: Record<
    PresentationTemplateLayout,
    { use: PresentationTemplateLayoutUse; hint: string }
  >
  outline_instruction: string
  /**
   * Optional. Absent or `null` keeps today's behaviour: the sizes the template was designed with.
   * A block carries the whole "Textanpassung" setting; a PATCH sends the block or `null`.
   */
  fit?: PresentationTemplateFit | null
  /**
   * Optional. Present only for kind 'master': the uploaded PDF, the matching PPTX when there is
   * one, and the pages with their layout roles and zones. Absent for kind 'data'.
   */
  master?: PresentationMaster | null
  native?: PresentationNative | null
}

export type PresentationTemplateOrigin = 'builtin' | 'tenant'

export interface PresentationTemplate extends PresentationTemplateRecord {
  key: string
  version: number
  pin: string
  /** Where THIS version comes from. */
  origin: PresentationTemplateOrigin
  /** True when the key is one of the built-in templates (also after the workspace edited it). */
  is_builtin_key: boolean
  is_active: boolean
  created_at: string | null
  created_by_user_id: string | null
  deleted_at: string | null
  deleted_by: string | null
  purge_at: string | null
}

export interface PresentationTemplateDetail extends PresentationTemplate {
  versions: Array<{ version: number; origin: PresentationTemplateOrigin; is_active: boolean }>
}

export type PresentationTemplatePatch = Partial<
  Omit<PresentationTemplateRecord, 'colours' | 'layout_hints' | 'master' | 'native'>
> & {
  colours?: Record<string, string>
  layout_hints?: Partial<
    Record<PresentationTemplateLayout, { use?: PresentationTemplateLayoutUse; hint?: string }>
  >
  /**
   * The whole block, or `null` to clear it. Core's patch schema takes `master` as an open record
   * (`presentationTemplate.ts:306`), so the existing PATCH route already carries it.
   */
  master?: PresentationMaster | null
  native?: PresentationNative | null
}

export class PresentationTemplateApiError extends Error {
  constructor(
    message: string,
    public readonly code: string,
    public readonly status: number,
    public readonly details?: unknown
  ) {
    super(message)
    this.name = 'PresentationTemplateApiError'
  }
}

const BASE = '/api/settings/presentation-templates'

async function toError(response: Response): Promise<PresentationTemplateApiError> {
  const payload = await response.json().catch(() => ({}))
  const message =
    typeof payload?.error === 'string'
      ? payload.error
      : (payload?.error?.message ?? payload?.message ?? response.statusText)
  const code =
    typeof payload?.code === 'string'
      ? payload.code
      : (payload?.error?.code ?? 'PRESENTATION_TEMPLATE_FAILED')
  return new PresentationTemplateApiError(message, code, response.status, payload?.details)
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${getApiBaseUrl()}${path}`, {
    ...init,
    headers: await getAuthHeaders(),
    cache: 'no-store',
  })
  if (!response.ok) throw await toError(response)
  return response.json() as Promise<T>
}

const keyPath = (key: string) => `${BASE}/${encodeURIComponent(key)}`

export const presentationTemplatesApi = {
  list(options: { includeDeleted?: boolean } = {}): Promise<{ templates: PresentationTemplate[] }> {
    return request(options.includeDeleted ? `${BASE}?include_deleted=true` : BASE)
  },
  get(key: string, version?: number): Promise<PresentationTemplateDetail> {
    return request(version ? `${keyPath(key)}?version=${version}` : keyPath(key))
  },
  create(template: PresentationTemplateRecord, key?: string): Promise<PresentationTemplate> {
    return request(BASE, {
      method: 'POST',
      body: JSON.stringify(key ? { key, template } : { template }),
    })
  },
  /** Stores the next version. 409 `TEMPLATE_VERSION_CONFLICT` when someone else saved first. */
  update(
    key: string,
    expectedVersion: number,
    changes: PresentationTemplatePatch
  ): Promise<PresentationTemplate> {
    return request(keyPath(key), {
      method: 'PATCH',
      body: JSON.stringify({ expected_version: expectedVersion, changes }),
    })
  },
  duplicate(key: string, name?: string): Promise<PresentationTemplate> {
    return request(`${keyPath(key)}/duplicate`, {
      method: 'POST',
      body: JSON.stringify(name ? { name } : {}),
    })
  },
  /** Soft delete: 30 days in the trash, restorable. */
  remove(key: string): Promise<PresentationTemplate> {
    return request(keyPath(key), { method: 'DELETE', body: JSON.stringify({}) })
  },
  restore(key: string): Promise<PresentationTemplate> {
    return request(`${keyPath(key)}/restore`, { method: 'POST', body: JSON.stringify({}) })
  },
  /** The six-slide sample deck as a PDF. `draft` previews unsaved edits. */
  async preview(
    key: string,
    input: { version?: number; draft?: PresentationTemplatePatch } = {}
  ): Promise<Blob> {
    const response = await fetch(`${getApiBaseUrl()}${keyPath(key)}/preview`, {
      method: 'POST',
      headers: await getAuthHeaders(),
      body: JSON.stringify(input),
      cache: 'no-store',
    })
    if (!response.ok) throw await toError(response)
    return response.blob()
  },

  /**
   * Turns an uploaded template PDF (and optionally the matching PPTX) into the `master` block: the
   * rasterised page assets, the slide size, the theme read from the PPTX, and a first guess of the
   * zones per page. The files are already DAM assets — this call only names them.
   *
   * Served by Core since 2026-10-10 (U10): `POST /api/settings/presentation-templates/master-intake`
   * in `apps/core/src/routes/settings-presentation-templates.ts`, and `parsePresentationTemplateRecord`
   * stores a kind 'master' record once it carries the block this call returns. Every page comes back
   * `confirmed: false`; the editor keeps the result in the draft, the person assigns the layout roles
   * and confirms the zones, and only then may the template render or become the process default.
   */
  nativeIntake(input: { pptx_asset_id: string }): Promise<{ native: PresentationNative }> {
    return request(`${BASE}/native-intake`, { method: 'POST', body: JSON.stringify(input) })
  },
  masterIntake(input: {
    pdf_asset_id: string
    pptx_asset_id: string | null
  }): Promise<{ master: PresentationMaster }> {
    return request(`${BASE}/master-intake`, { method: 'POST', body: JSON.stringify(input) })
  },
}

/** Font families the render host has; `unknown` when it could not be measured (never "none"). */
export type RenderHostFonts =
  | { state: 'measured'; families: string[]; measured_at: string }
  | { state: 'unknown'; families: null; measured_at: null }

export async function getRenderHostFonts(): Promise<RenderHostFonts> {
  return request('/api/settings/presentation-template-fonts')
}

export function isPresentationTemplateVersionConflict(error: unknown): boolean {
  return error instanceof PresentationTemplateApiError && error.code === 'TEMPLATE_VERSION_CONFLICT'
}
