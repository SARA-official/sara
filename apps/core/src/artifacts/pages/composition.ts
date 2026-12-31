/**
 * PPW-603 page composition (contract 2 §S9).
 *
 * `PageService.compose` is the governed entry for assembling a private page from EXACT pinned
 * artifact revisions: every reference is re-authorized at composition isolation through the
 * S1 read port (`REFERENCE_NOT_ACCESSIBLE` propagates unchanged — a foreign or revoked child
 * fails the whole composition, never one section silently), the page persists as an ordinary
 * `artifact_type = 'page'` through `createWithFirstRevision` (source = the validated PageSpec,
 * no new table), and each binding becomes an `artifact_relation` edge:
 *
 * - page revision `renders_from` child revision — the dependency manifest the viewer re-checks
 *   on every read (spec/07:38 "jede Page-Lesung prüft Dependency-Zugriff neu");
 * - message_part `attached_to` page revision — the durable half of the 103 §7 dedup triple
 *   (message/turn, tool_call, artifact_revision), written with the causative tool-call id the
 *   DDL demands (V20260928180140:154-157) and absorbed idempotently by the edge UNIQUE.
 *
 * A page requests no file outputs: `page` has "keine Datei-Export-Implikation" (ppw-103 §2).
 */

import type { ArtifactCtx, ArtifactInstanceView, ArtifactReadPort } from '../ports'
import { canonicalArtifactService } from '../service'
import type { ArtifactReceipt, CreateArtifactInput } from '../types'
import { ArtifactError } from '../types'
import type { PageSpec, PageSectionSpec } from '../render/pageSpec'
import { parsePageSpec } from '../render/pageSpec'
import type { ArtifactPagesStore, RelationEdgeInput } from './store'
import { createArtifactPagesStore } from './store'

/**
 * The write side of Contract 1 that composition needs on top of the read seam
 * (`CanonicalArtifactService` satisfies it structurally; ppw-102-104 slice contract §S1).
 */
export interface PageArtifactPort extends ArtifactReadPort {
  createWithFirstRevision(input: CreateArtifactInput, ctx: ArtifactCtx): Promise<ArtifactReceipt>
}

/** Trusted causative identity for the durable message binding (103 §7); never model-supplied. */
export interface PageCausation {
  message_part_id: string
  tool_call_id: string
}

export interface PageComposeInput {
  /** Untrusted source payload; parsed and re-validated against `page.v1` here, not upstream. */
  spec: unknown
  causation?: PageCausation
  /** Canonical artifact metadata and idempotency identity from the calling capability. */
  creation?: Pick<
    CreateArtifactInput,
    'title' | 'summary' | 'outputs' | 'idempotency_key' | 'request_fingerprint'
  >
}

/** One section binding after authorization: the neutral title, nothing more (spec/04:51). */
export interface ResolvedSectionBinding {
  index: number
  artifact_ref: string
  revision_ref: string
  title: string
  revision_number: string
}

export interface PageRenderPlanSection {
  index: number
  kind: PageSectionSpec['kind']
  text?: string
  artifact_ref?: string
  revision_ref?: string
  /** Resolved from the referenced instance at composition time. */
  title?: string
  /** Revision number of the pinned revision, so the UI can label "v3" without another read. */
  revision_number?: string
}

export interface PageRenderPlan {
  artifact_ref: string
  revision_ref: string
  template: PageSpec['template']
  title: string
  summary: string | null
  sections: PageRenderPlanSection[]
}

export interface PageCompositionResult {
  receipt: ArtifactReceipt
  render_plan: PageRenderPlan
}

/** Relation vocabulary owned by the 102 contract (DDL header lists it open; these are the S9 uses). */
const RELATION_RENDERS_FROM = 'renders_from'
const RELATION_ATTACHED_TO = 'attached_to'

export interface PageServiceDependencies {
  artifacts?: PageArtifactPort
  store?: ArtifactPagesStore
}

export class PageService {
  private readonly artifacts: PageArtifactPort
  private readonly store: ArtifactPagesStore

  constructor(dependencies: PageServiceDependencies = {}) {
    this.artifacts = dependencies.artifacts ?? canonicalArtifactService
    this.store = dependencies.store ?? createArtifactPagesStore()
  }

  /**
   * Validates the spec, authorizes every pinned reference, persists the page artifact, binds the
   * relation edges and returns the receipt plus the render plan the UI consumes. Throws the
   * service codes of ppw-103 §5 (`SOURCE_INVALID`, `REFERENCE_NOT_ACCESSIBLE`,
   * `OWNER_CONTEXT_REQUIRED` from the port); no partial page is ever persisted.
   */
  async compose(input: PageComposeInput, ctx: ArtifactCtx): Promise<PageCompositionResult> {
    const spec = parsePageSpec(input.spec)
    const bindings = await this.authorizeSections(spec, ctx)

    const receipt = await this.artifacts.createWithFirstRevision(
      {
        type: 'page',
        title: input.creation?.title ?? spec.title,
        ...(input.creation?.summary === undefined
          ? spec.summary === undefined
            ? {}
            : { summary: spec.summary }
          : { summary: input.creation.summary }),
        source: spec,
        // Pages entered by an agent carry an agent_id in the trusted ctx; a direct user call
        // has none. There is no fallback in either direction (OWNER_CONTEXT_REQUIRED lives in
        // the service, spec/02:51).
        source_kind: ctx.agent_id ? 'agent_created' : 'user_created',
        source_schema_version: 1,
        outputs: input.creation?.outputs ?? [],
        ...(input.creation?.idempotency_key === undefined
          ? {}
          : { idempotency_key: input.creation.idempotency_key }),
        ...(input.creation?.request_fingerprint === undefined
          ? {}
          : { request_fingerprint: input.creation.request_fingerprint }),
        ...(input.causation === undefined
          ? {}
          : {
              delivery_binding: {
                message_part_id: input.causation.message_part_id,
                causative_tool_call_id: input.causation.tool_call_id,
              },
            }),
      },
      ctx
    )

    // receipt.revision_ref IS the artifact_revision uuid (identity-contract correction
    // 2026-09-28: revisions have no public id), which is exactly what the edge columns bind.
    const pageRevisionId = receipt.revision_ref
    await this.bindRelations(ctx, pageRevisionId, bindings, input.causation)

    return {
      receipt,
      render_plan: {
        artifact_ref: receipt.artifact_ref,
        revision_ref: pageRevisionId,
        template: spec.template,
        title: spec.title,
        summary: spec.summary ?? null,
        sections: spec.sections.map((section, index) => {
          const binding = bindings.find((entry) => entry.index === index)
          return {
            index,
            kind: section.kind,
            ...(section.text === undefined ? {} : { text: section.text }),
            ...(section.artifact_ref === undefined ? {} : { artifact_ref: section.artifact_ref }),
            ...(section.revision_ref === undefined ? {} : { revision_ref: section.revision_ref }),
            ...(binding ? { title: binding.title, revision_number: binding.revision_number } : {}),
          }
        }),
      },
    }
  }

  private async authorizeSections(
    spec: PageSpec,
    ctx: ArtifactCtx
  ): Promise<ResolvedSectionBinding[]> {
    const bindings: ResolvedSectionBinding[] = []
    for (let index = 0; index < spec.sections.length; index += 1) {
      const section = spec.sections[index]
      if (section.kind === 'text') {
        continue
      }
      // Both halves are guaranteed by parsePageSpec's strict refine; narrowed here for types.
      const artifactRef = section.artifact_ref
      const revisionRef = section.revision_ref
      if (artifactRef === undefined || revisionRef === undefined) {
        throw new ArtifactError(
          'SOURCE_INVALID',
          'A non-text section must pin both artifact_ref and revision_ref.',
          { index }
        )
      }
      // Port errors (REFERENCE_NOT_ACCESSIBLE / OWNER_CONTEXT_REQUIRED) propagate untouched —
      // identical denial shape for foreign and revoked refs, no existence leak (spec/04:51).
      const view: ArtifactInstanceView = await this.artifacts.resolve(artifactRef, ctx)
      const revisionNumber = await this.assertPinnedRevision(view, artifactRef, revisionRef, ctx)
      // `asset` presents a pinned output generically; typed sections must name the actual child
      // type. Check only after access and exact-pin authorization, before any page or edge write.
      if (section.kind !== 'asset' && section.kind !== view.artifact_type) {
        const message =
          view.artifact_type === 'page'
            ? `A page artifact cannot be used with kind "${section.kind}"; use a chart, diagram, document or presentation artifact with its matching kind.`
            : `Expected kind "${view.artifact_type}" for the referenced ${view.artifact_type} artifact; received "${section.kind}".`
        throw new ArtifactError(
          'SOURCE_INVALID',
          'The page section kind does not match its referenced artifact.',
          { issues: [{ path: `sections.${index}.kind`, message }] }
        )
      }
      bindings.push({
        index,
        artifact_ref: artifactRef,
        revision_ref: revisionRef,
        title: view.title,
        revision_number: revisionNumber,
      })
    }
    return bindings
  }

  /** The pinned revision must be the current one (port-visible) or a member row of the artifact. */
  private async assertPinnedRevision(
    view: ArtifactInstanceView,
    artifactRef: string,
    revisionRef: string,
    ctx: ArtifactCtx
  ): Promise<string> {
    if (
      view.current_revision.id === revisionRef ||
      view.current_revision.public_id === revisionRef
    ) {
      return view.current_revision.revision_number
    }
    const member = await this.store.findOwnedRevision(ctx.tenant_id, view.id, revisionRef)
    if (!member) {
      // Same neutral error shape as an inaccessible artifact: a page may never reference a
      // revision of a different owner's instance, even within the tenant.
      throw new ArtifactError(
        'REFERENCE_NOT_ACCESSIBLE',
        'The pinned revision does not resolve under this artifact for this owner.',
        { artifact_ref: artifactRef }
      )
    }
    return member.revision_number
  }

  private async bindRelations(
    ctx: ArtifactCtx,
    pageRevisionId: string,
    bindings: ResolvedSectionBinding[],
    causation?: PageCausation
  ): Promise<void> {
    const seen = new Set<string>()
    for (const binding of bindings) {
      const edge: RelationEdgeInput = {
        tenant_id: ctx.tenant_id,
        from_kind: 'artifact_revision',
        from_id: pageRevisionId,
        to_kind: 'artifact_revision',
        to_id: binding.revision_ref,
        relation_type: RELATION_RENDERS_FROM,
      }
      // The edge UNIQUE treats NULL causative ids as DISTINCT, so equal sections within one
      // composition must be folded before insert (two chart sections on the same revision).
      if (seen.has(edge.to_id)) {
        continue
      }
      seen.add(edge.to_id)
      await this.store.insertRelationEdge(edge)
    }
    if (causation) {
      await this.store.insertRelationEdge({
        tenant_id: ctx.tenant_id,
        from_kind: 'message_part',
        from_id: causation.message_part_id,
        to_kind: 'artifact_revision',
        to_id: pageRevisionId,
        causative_tool_call_id: causation.tool_call_id,
        relation_type: RELATION_ATTACHED_TO,
      })
    }
  }
}
