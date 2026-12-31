/**
 * Browser-side mirror of the canonical `page.v1` shape. The authoritative schema is
 * apps/core/src/artifacts/render/pageSpec.ts (Zod strict); this guard exists only so the
 * viewer refuses to render anything that is not a controlled page source — it adds no policy
 * beyond "shape matches the persisted spec" and fails closed to null (the server already
 * rejected anything else on write, ADR10: templates are reviewed code, the spec carries data).
 */

export const PAGE_TEMPLATES = ['meeting_followup', 'weekly_review', 'report_cover', 'custom'] as const
export type PageTemplateId = (typeof PAGE_TEMPLATES)[number]

export const PAGE_SECTION_KINDS = ['text', 'chart', 'diagram', 'document', 'presentation', 'asset'] as const
export type PageSectionKind = (typeof PAGE_SECTION_KINDS)[number]

export interface PageSectionClient {
  kind: PageSectionKind
  text?: string
  artifact_ref?: string
  revision_ref?: string
}

export interface PageSpecClient {
  schema: 'page.v1'
  template: PageTemplateId
  title: string
  summary?: string
  sections: PageSectionClient[]
}

function isString(value: unknown): value is string {
  return typeof value === 'string'
}

function oneOf<T extends string>(value: unknown, vocabulary: readonly T[]): value is T {
  return isString(value) && (vocabulary as readonly string[]).includes(value)
}

const REVISION_UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

export function readPageSpec(source: Record<string, unknown>): PageSpecClient | null {
  if (
    source.schema !== 'page.v1' ||
    !oneOf(source.template, PAGE_TEMPLATES) ||
    !isString(source.title) ||
    source.title.trim().length === 0 ||
    !Array.isArray(source.sections) ||
    source.sections.length === 0 ||
    source.sections.length > 64
  ) {
    return null
  }
  if ('summary' in source && source.summary !== undefined && !isString(source.summary)) {
    return null
  }

  const sections: PageSectionClient[] = []
  for (const raw of source.sections as unknown[]) {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      return null
    }
    const section = raw as Record<string, unknown>
    if (!oneOf(section.kind, PAGE_SECTION_KINDS)) {
      return null
    }
    if ('text' in section && section.text !== undefined && !isString(section.text)) {
      return null
    }
    const hasArtifact = 'artifact_ref' in section && section.artifact_ref !== undefined
    const hasRevision = 'revision_ref' in section && section.revision_ref !== undefined
    if (hasArtifact !== hasRevision) {
      return null
    }
    if (hasArtifact && hasRevision) {
      if (!isString(section.artifact_ref) || !isString(section.revision_ref)) {
        return null
      }
      if (!REVISION_UUID.test(section.revision_ref)) {
        return null
      }
    }
    if (section.kind !== 'text' && !(hasArtifact && hasRevision)) {
      return null
    }
    sections.push({
      kind: section.kind,
      ...(isString(section.text) ? { text: section.text } : {}),
      ...(hasArtifact && hasRevision
        ? { artifact_ref: section.artifact_ref as string, revision_ref: section.revision_ref as string }
        : {}),
    })
  }

  return {
    schema: 'page.v1',
    template: source.template,
    title: source.title,
    ...('summary' in source && isString(source.summary) ? { summary: source.summary } : {}),
    sections,
  }
}
