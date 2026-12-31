/**
 * Artifact read model for the browser (PPW-104).
 *
 * The receipt shape is copied — not imported — from the S1 types in
 * `docs/plans/pages-presentation/ppw-102-104-slice-contract.md`: `apps/core` is a server package
 * and the browser must not couple to its module graph. K1 of the contract binds the vocabularies
 * below: receipt and output states are Core's service projections (`pending→queued`,
 * `retired→cancelled`), never raw DB column values, so nothing in this file may accept the DB
 * words `pending` or `retired`.
 *
 * Parsing is fail-closed in the repo's sense: a shape this build cannot fully understand yields a
 * typed read error, never a partially trusted object cast into the UI.
 */

export type ArtifactReceiptState =
  | 'ready'
  | 'queued'
  | 'rendering'
  | 'partial'
  | 'failed'
  | 'cancelled'

export type ArtifactOutputFormat = 'svg' | 'png' | 'pdf' | 'docx' | 'pptx'
export type ArtifactType = 'chart' | 'diagram' | 'document' | 'presentation' | 'page'

/** Output-slot projection vocabulary. `validating` exists only on slots, never on the receipt. */
export type ArtifactOutputState =
  | 'queued'
  | 'rendering'
  | 'validating'
  | 'ready'
  | 'failed'
  | 'cancelled'

export interface ArtifactOutputSlot {
  format: ArtifactOutputFormat
  state: ArtifactOutputState
  output_ref: string | null
  /**
   * Core's per-slot role, present only when the receipt projection carries one. A rendered deck
   * names its page images `slide-page-001`… so a viewer can address one page without guessing
   * from slot order; every other slot simply has no role.
   */
  role?: string
  /** Sealed byte size when Core projects one; absent or null while the slot is unsealed. */
  size_bytes?: number | null
}

/**
 * Owner-language names of the five output formats. Locale-invariant on purpose: three are acronyms
 * and two are product names, so neither catalogue translates them — the sentence around them does.
 * A reader is never shown the internal lowercase format token (`pdf`, `pptx`) as a label.
 */
export const ARTIFACT_FORMAT_LABEL: Readonly<Record<ArtifactOutputFormat, string>> = {
  svg: 'SVG',
  png: 'PNG',
  pdf: 'PDF',
  docx: 'Word',
  pptx: 'PowerPoint',
}

export interface ArtifactWarning {
  code: string
  message: string
}

export interface ArtifactReceipt {
  artifact_ref: string
  revision_ref: string
  operation_ref: string | null
  state: ArtifactReceiptState
  outputs: ArtifactOutputSlot[]
  warnings: ArtifactWarning[]
}

/**
 * The documented response of `GET /api/artifacts/:ref`. The card uses `instance.title` as the
 * user-facing artifact identity; `source_json` remains the persisted revision source used by
 * viewers. Core is a server package, so this browser type mirrors only the consumed projection.
 */
export interface ArtifactRevisionRead {
  receipt: ArtifactReceipt
  source_json: Record<string, unknown>
  /** Already sealed first-page PNG, delivered with the authorized revision read. */
  document_preview?: { output_ref: string; mime_type: 'image/png'; data_url: string }
  instance: { artifact_type?: ArtifactType; title: string }
  /**
   * The revision's own projection. `template_pin` is the stored `<key>@<version>` this revision was
   * built with — its immutable statement, unlike a live job's current template — and is absent on a
   * Core that does not project it yet, so it normalizes to null rather than failing the whole read.
   * `created_at` is the revision's stored creation time (ISO 8601), on the same footing.
   */
  revision?: {
    requested_outputs?: Array<'pdf' | 'pptx'>
    revision_number?: string
    template_pin: string | null
    created_at: string | null
    output_capability?: { formats: Array<'pdf' | 'pptx'>; reason: 'NATIVE_TEMPLATE_PPTX_ONLY' }
  }
}

/**
 * Persisted identity and receipt state stored in a chat message's `message_params`. Every field
 * survives reload byte-identically, so revision identity stays stable without a client-minted ref.
 */
export interface ArtifactRevisionParams {
  artifact_ref: string | null
  revision_ref: string
  operation_ref: string | null
  state: ArtifactReceiptState
}

export const ARTIFACT_RECEIPT_STATES: readonly ArtifactReceiptState[] = [
  'ready',
  'queued',
  'rendering',
  'partial',
  'failed',
  'cancelled',
] as const

export const ARTIFACT_OUTPUT_STATES: readonly ArtifactOutputState[] = [
  'queued',
  'rendering',
  'validating',
  'ready',
  'failed',
  'cancelled',
] as const

export const ARTIFACT_OUTPUT_FORMATS: readonly ArtifactOutputFormat[] = [
  'svg',
  'png',
  'pdf',
  'docx',
  'pptx',
] as const

export function isArtifactReceiptState(value: unknown): value is ArtifactReceiptState {
  return (
    typeof value === 'string' && ARTIFACT_RECEIPT_STATES.includes(value as ArtifactReceiptState)
  )
}

export function isArtifactOutputState(value: unknown): value is ArtifactOutputState {
  return typeof value === 'string' && ARTIFACT_OUTPUT_STATES.includes(value as ArtifactOutputState)
}

export function isArtifactOutputFormat(value: unknown): value is ArtifactOutputFormat {
  return (
    typeof value === 'string' && ARTIFACT_OUTPUT_FORMATS.includes(value as ArtifactOutputFormat)
  )
}

function isArtifactType(value: unknown): value is ArtifactType {
  return value === 'chart' || value === 'diagram' || value === 'document' || value === 'presentation' || value === 'page'
}

/* Public-id discipline after the DDL finding (contract 102 §identity): `artifact_revision` has
   no public_id column — a revision reference IS the persisted uuid primary key, immutable and
   non-countable. Only the instance ref carries the `art_` + 22-character public id (Crockford
   alphabet without i, l, o, 0, 1, 9). The browser knows these shapes only to reject references
   it could not address; it never mints an id. */
const REF_ALPHABET = '[abcdefghjkmnpqrstuvwxyz2345678]{22}'
export const ARTIFACT_REF_PATTERN = new RegExp(`^art_${REF_ALPHABET}$`, 'u')
export const ARTIFACT_REVISION_REF_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u

export function isArtifactRevisionRef(value: unknown): value is string {
  return typeof value === 'string' && ARTIFACT_REVISION_REF_PATTERN.test(value)
}

/** A read of the artifact endpoint that did not produce the documented shape. */
export class ArtifactReadError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ArtifactReadError'
  }
}

function asRecord(value: unknown, path: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new ArtifactReadError(`Expected an object at ${path}`)
  }
  return value as Record<string, unknown>
}

function asString(value: unknown, path: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new ArtifactReadError(`Expected a non-empty string at ${path}`)
  }
  return value
}

function asNullableString(value: unknown, path: string): string | null {
  if (value === null) return null
  return asString(value, path)
}

function asArray(value: unknown, path: string): unknown[] {
  if (!Array.isArray(value)) {
    throw new ArtifactReadError(`Expected an array at ${path}`)
  }
  return value
}

function parseOutputSlot(raw: unknown, path: string): ArtifactOutputSlot {
  const slot = asRecord(raw, path)
  if (!isArtifactOutputFormat(slot.format)) {
    throw new ArtifactReadError(`Unknown output format at ${path}.format`)
  }
  if (!isArtifactOutputState(slot.state)) {
    throw new ArtifactReadError(`Unknown output state at ${path}.state`)
  }
  // A role this build cannot read as a non-empty string is treated as no role at all: it carries
  // no value the projection would otherwise guess, and dropping it hides no persisted content.
  const role = slot.role
  /* Same discipline for the byte size: a finite number or nothing. A size this build cannot read
     is omitted rather than defaulted to 0, because 0 bytes is a claim about the stored file. */
  const size = slot.size_bytes
  return {
    format: slot.format,
    state: slot.state,
    output_ref: asNullableString(slot.output_ref, `${path}.output_ref`),
    ...(typeof role === 'string' && role.trim() !== '' ? { role } : {}),
    ...(size === undefined || size === null
      ? {}
      : typeof size === 'number' && Number.isFinite(size)
        ? { size_bytes: size }
        : {}),
  }
}

function parseWarning(raw: unknown, path: string): ArtifactWarning {
  const warning = asRecord(raw, path)
  return {
    code: asString(warning.code, `${path}.code`),
    message: asString(warning.message, `${path}.message`),
  }
}

/** Parses one receipt from an endpoint body. Unknown extra fields are ignored — Core may add to
    the receipt without breaking this projection, and nothing here guesses a value it did not get. */
export function parseArtifactReceipt(raw: unknown): ArtifactReceipt {
  const receipt = asRecord(raw, '$')
  if (!isArtifactReceiptState(receipt.state)) {
    throw new ArtifactReadError(`Unknown receipt state at $.state`)
  }
  return {
    artifact_ref: asString(receipt.artifact_ref, '$.artifact_ref'),
    revision_ref: asString(receipt.revision_ref, '$.revision_ref'),
    operation_ref: asNullableString(receipt.operation_ref, '$.operation_ref'),
    state: receipt.state,
    outputs: asArray(receipt.outputs, '$.outputs').map((slot, index) =>
      parseOutputSlot(slot, `$.outputs[${index}]`)
    ),
    warnings: asArray(receipt.warnings, '$.warnings').map((warning, index) =>
      parseWarning(warning, `$.warnings[${index}]`)
    ),
  }
}

export function parseArtifactRevisionRead(raw: unknown): ArtifactRevisionRead {
  const body = asRecord(raw, '$')
  const instance = asRecord(body.instance, '$.instance')
  const artifactType = isArtifactType(instance.artifact_type) ? instance.artifact_type : undefined
  const revision = body.revision
  const projected =
    revision !== null && typeof revision === 'object' && !Array.isArray(revision)
      ? (revision as Record<string, unknown>)
      : null
  const capability = projected?.output_capability as Record<string, unknown> | undefined
  const pin = projected?.template_pin
  /* A creation time this build cannot read as a real instant is projected as none: a details list
     then omits the line instead of printing an invalid date or guessing "now". */
  const createdAt = projected?.created_at
  const revisionNumber = projected?.revision_number
  const exactRevisionNumber =
    typeof revisionNumber === 'string' && /^[1-9]\d*$/u.test(revisionNumber)
      ? revisionNumber
      : undefined
  const receipt = parseArtifactReceipt(body.receipt)
  const preview = body.document_preview
  const savedPreview =
    preview !== null && typeof preview === 'object' && !Array.isArray(preview)
      ? (preview as Record<string, unknown>)
      : null
  // Never accept a remote URL or bytes attributed to a different/unsealed output. Older Core
  // versions omit this additive projection; an unusable preview keeps the sealed-reader fallback.
  const documentPreview =
    savedPreview?.mime_type === 'image/png' &&
    typeof savedPreview.output_ref === 'string' &&
    typeof savedPreview.data_url === 'string' &&
    /^data:image\/png;base64,iVBORw0KGgo[A-Za-z0-9+/]*={0,2}$/u.test(savedPreview.data_url) &&
    receipt.outputs.some(
      slot => slot.output_ref === savedPreview.output_ref &&
        slot.format === 'png' && slot.state === 'ready' && slot.role === 'slide-page-001'
    )
      ? {
          output_ref: savedPreview.output_ref,
          mime_type: 'image/png' as const,
          data_url: savedPreview.data_url,
        }
      : undefined
  return {
    receipt,
    ...(documentPreview ? { document_preview: documentPreview } : {}),
    source_json: asRecord(body.source_json, '$.source_json'),
    instance: {
      ...(artifactType ? { artifact_type: artifactType } : {}),
      title: asString(instance.title, '$.instance.title'),
    },
    revision: {
      ...(Array.isArray(projected?.requested_outputs) && projected.requested_outputs.every(format => format === 'pdf' || format === 'pptx')
        ? { requested_outputs: projected.requested_outputs as Array<'pdf' | 'pptx'> } : {}),
      ...(exactRevisionNumber ? { revision_number: exactRevisionNumber } : {}),
      ...(capability?.reason === 'NATIVE_TEMPLATE_PPTX_ONLY' && Array.isArray(capability.formats) &&
        capability.formats.length === 1 && capability.formats[0] === 'pptx'
        ? { output_capability: { formats: ['pptx' as const], reason: 'NATIVE_TEMPLATE_PPTX_ONLY' as const } } : {}),
      template_pin: typeof pin === 'string' && pin.trim() !== '' ? pin : null,
      created_at:
        typeof createdAt === 'string' && !Number.isNaN(Date.parse(createdAt)) ? createdAt : null,
    },
  }
}
