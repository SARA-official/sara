/**
 * PPW artifact seam — the ONLY cross-slice coupling surface.
 *
 * Slices S4-S9 import interfaces from this file and NEVER from sibling-slice
 * internals. S1's CanonicalArtifactService implements ArtifactReadPort/
 * ArtifactSealPort structurally; the render registry holds RendererAdapter.
 * Contract anchors: docs/plans/pages-presentation/ppw-102-104-slice-contract.md
 * (K1/K5 projection map) and ppw-103-artifact-create-contract.md.
 */
import type {
  ArtifactType,
  ArtifactReadCoverage,
  OutputFormat,
  ArtifactRenderSettlementAuthority,
  ArtifactSealOutputInput,
  ArtifactFailOutputInput,
} from './types'
export type { ArtifactRenderSettlementAuthority } from './types'

/** Trusted execution context; owner_user_id null => OWNER_CONTEXT_REQUIRED downstream. */
export interface ArtifactCtx {
  tenant_id: string
  owner_user_id: string | null
  agent_id?: string | null
  /** Joint-shape rules live in the DDL causal_shape_check; incomplete triples drop to NULL with a receipt warning. */
  causative?: { session_id?: string | null; run_id?: string | null; step_id?: string | null }
  /** Runtime only, frozen into the operational manifest; never a model/tool argument. */
  session_reader_sources?: import('./readerLineage').ArtifactSessionReaderSources
}

/** DB-vocab output state (artifact_output_state_check). Never receipt vocab here. */
export type DbOutputState = 'pending' | 'ready' | 'failed' | 'retired'

export interface ArtifactOutputSlot {
  id: string
  format: OutputFormat
  role: string
  state: DbOutputState
  asset_version_id: string | null
  byte_sha256: string | null
  mime: string | null
  size_bytes: number | null
  native_preview_failure?: boolean
}

/** Sealed-slot payload for cards/viewers (Main's binding correction, 2026-09-28). */
export interface ArtifactOutputBytes {
  bytes: Buffer
  mime: string
  size_bytes: number
}

export interface ArtifactRevisionView {
  id: string
  /** artifact_revision carries no public_id column (DDL): this field is the revision uuid itself. */
  public_id: string
  revision_number: string
  source_kind: string
  source_schema_version: number
  source_json: Record<string, unknown>
  /** Server metadata, kept out of authored source and its digest/parser contract. */
  read_coverage?: ArtifactReadCoverage
  outputs: ArtifactOutputSlot[]
}

export interface ArtifactInstanceView {
  id: string
  public_id: string
  artifact_type: ArtifactType
  title: string
  summary: string | null
  /** Selected revision: the head by default, or the exact pin supplied to resolve. */
  current_revision: ArtifactRevisionView
}

/** Read side for renderers, bridge (S8) and pages (S9). Owner-scoped by implementation (RLS). */
export interface ArtifactReadPort {
  /** Omit revisionRef for the head; an explicit pin must belong to the authorized instance. */
  resolve(
    artifactRef: string,
    ctx: ArtifactCtx,
    revisionRef?: string
  ): Promise<ArtifactInstanceView>
  /** Bytes of a sealed output slot; rejects non-ready slots. */
  loadOutputBytes(outputRef: string, ctx: ArtifactCtx): Promise<ArtifactOutputBytes>
}

/**
 * One DERIVED slide-page preview of a presentation deck (G1). Not a requested output: the format is
 * fixed to `png` by the service and the role must be `slide-page-<NNN>` (1-based, zero-padded to
 * three digits so lexical order == page order). `sealOutput` cannot carry it because that path
 * settles a slot the creation path already persisted for a format inside
 * `requested_formats_json` / `SUPPORTED_OUTPUT_FORMATS` — both of which describe what a caller may
 * REQUEST, and a page preview is never requested.
 */
export interface ArtifactPagePreviewInput {
  revision_ref: string
  role: string
  asset_version_id: string
  byte_sha256: string
  mime: string
  size_bytes: number
  evidence?: Record<string, unknown>
}

/** Seal side for the render worker (S4). K2/K5: ready requires all four bindings. */
export interface ArtifactSealPort {
  sealOutput(
    input: ArtifactSealOutputInput,
    ctx: ArtifactCtx,
    authority: ArtifactRenderSettlementAuthority
  ): Promise<ArtifactOutputSlot>
  failOutput(
    input: ArtifactFailOutputInput,
    ctx: ArtifactCtx,
    authority: ArtifactRenderSettlementAuthority
  ): Promise<ArtifactOutputSlot>
  /**
   * Optional so existing seal-port fakes stay valid. Absent ⇒ the worker registers no slide-page
   * previews, which is exactly the documented raster-failure behaviour: a deck never fails over a
   * preview.
   */
  /** Native PDF failure only: retain the actual generated PPTX under the same claim fence. */
  sealNativeFallbackPptxOutput?(
    input: ArtifactSealOutputInput,
    ctx: ArtifactCtx,
    authority: ArtifactRenderSettlementAuthority
  ): Promise<ArtifactOutputSlot>
  sealPagePreviewOutput?(
    input: ArtifactPagePreviewInput,
    ctx: ArtifactCtx,
    authority: ArtifactRenderSettlementAuthority
  ): Promise<ArtifactOutputSlot>
}

/** Renderer contract (contract 2). Implementations live in artifacts/render/*.ts. */
export interface RenderInput {
  tenantId: string
  artifactType: ArtifactType
  sourceJson: unknown
  format: OutputFormat
  role: string
  revisionRef: string
  /** Instance owner from the worker's loaded row; figure loaders need it for RLS-scoped reads. */
  owner_user_id: string | null
  /** The revision's stored `template_pin`; renderers with templates re-render the pinned version. */
  templatePin?: string | null
}

export interface RenderedBytes {
  buffer: Buffer
  mime: string
  evidence?: Record<string, unknown>
}

/**
 * Figure loader injected into document/presentation renderers (S6/S7).
 * Missing or non-ready figure => renderer records evidence.missing_figure_refs
 * and continues with placeholder (partial success, never silent drop).
 */
export type FigureLoader = (
  figure: { artifact_ref: string; revision_ref: string; format: 'svg' | 'png' },
  ctx: ArtifactCtx
) => Promise<{ bytes: Buffer; mime: string } | null>

export interface RendererAdapter {
  key: string
  supports(type: ArtifactType, format: OutputFormat): boolean
  render(input: RenderInput): Promise<RenderedBytes>
}
