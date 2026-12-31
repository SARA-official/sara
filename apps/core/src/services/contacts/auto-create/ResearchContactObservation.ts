import { z } from 'zod'

export const RESEARCH_CONTACT_OBSERVATION_CONTRACT = 'sara.research-contact-observation.v1'

const field = z.string().trim().min(1).max(256)
const url = z.string().trim().min(1).max(2_048).url().refine((value) => {
  const parsed = new URL(value)
  return ['https:', 'http:'].includes(parsed.protocol) && !parsed.username && !parsed.password
}, 'An unauthenticated HTTP(S) URL is required.')
const provenance = {
  source_ref: z.string().trim().min(1).max(2_048),
  source_url: url,
  source_quote: z.string().min(1).max(1_500),
}
const sharedFields = {
  address: z.string().trim().min(1).max(1_000).optional(),
  email: field.email().optional(),
  phone: field.optional(),
  mobile: field.optional(),
  industry: field.optional(),
  size: field.optional(),
}

/** The evaluation stage supplies typed observations; the creator never extracts names. */
export const researchContactObservationSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('person'),
    first_name: field,
    last_name: field,
    title_before: field.optional(),
    title_after: field.optional(),
    company_name: field.optional(),
    company_website: url.optional(),
    linkedin_url: url.optional(),
    website: url.optional(),
    role: field.optional(),
    ...sharedFields,
    ...provenance,
  }),
  z.strictObject({
    kind: z.literal('company'),
    name: field,
    website: url,
    linkedin_url: url.optional(),
    ...sharedFields,
    ...provenance,
  }),
])

const sourcePins = {
  source_version: z.string().min(1).max(256),
  source_hash: z.string().regex(/^[a-f0-9]{64}$/u),
}
/** Native source pins are server-only and never appear in the evaluation model contract. */
export const storedResearchContactObservationSchema = z.discriminatedUnion('kind', [
  researchContactObservationSchema.options[0].extend(sourcePins),
  researchContactObservationSchema.options[1].extend(sourcePins),
])
export type StoredResearchContactObservation = z.infer<typeof storedResearchContactObservationSchema>

export type ResearchContactObservation = z.infer<typeof researchContactObservationSchema>
export type ResearchContactObservationRejectionReason =
  | 'crm_entities_invalid_shape'
  | 'crm_entities_limit_exceeded'
  | 'crm_entity_invalid_shape'
  | 'crm_entity_source_not_cited'
  | 'crm_entity_quote_not_in_source'
  | 'crm_entity_source_url_not_grounded'
  | 'crm_entity_field_not_in_quote'
  | 'crm_entities_budget_exceeded'

interface CitedResearchFinding {
  summary_text?: string | null
  source_refs?: string[]
  metadata?: Record<string, unknown>
}

// Keep observations below the existing 32 KiB metadata envelope, leaving room for provenance.
export const RESEARCH_CONTACT_OBSERVATION_MAX_BYTES = 24_000
const storedObservationsSchema = z.array(storedResearchContactObservationSchema).max(16).refine(
  (value) => Buffer.byteLength(JSON.stringify(value), 'utf8') <= RESEARCH_CONTACT_OBSERVATION_MAX_BYTES,
  'CRM observations exceed the bounded metadata allowance.'
)

function literal(value: string): string {
  return value.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim()
}

/** Compare complete literal fields, so e.g. "Dr" is not grounded by "Adresse". */
function containsField(quote: string, value: string, identifier = false): boolean {
  const needle = literal(value)
  let index = quote.indexOf(needle)
  while (index !== -1) {
    const before = Array.from(quote.slice(0, index)).at(-1) ?? ''
    const after = Array.from(quote.slice(index + needle.length))[0] ?? ''
    const boundary = identifier ? /[\p{L}\p{N}._~:/?#@!$&*+=%+-]/u : /[\p{L}\p{N}]/u
    if (!boundary.test(before) && !boundary.test(after)) return true
    index = quote.indexOf(needle, index + 1)
  }
  return false
}

/** Already-grounded stored metadata remains strict; malformed arrays grant no create authority. */
export function readStoredResearchContactObservations(value: unknown): StoredResearchContactObservation[] {
  const parsed = storedObservationsSchema.safeParse(value)
  return parsed.success ? parsed.data : []
}

/** Optional CRM failures never invalidate research findings or add a model repair call. */
export function parseResearchContactObservations(
  value: unknown,
  citedFindings: readonly CitedResearchFinding[],
  rejected: (reason: ResearchContactObservationRejectionReason) => void = () => undefined
): ResearchContactObservation[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) {
    rejected('crm_entities_invalid_shape')
    return []
  }
  if (value.length > 16) {
    rejected('crm_entities_limit_exceeded')
    return []
  }
  const accepted: ResearchContactObservation[] = []
  for (const item of value) {
    const parsed = researchContactObservationSchema.safeParse(item)
    if (!parsed.success) {
      rejected('crm_entity_invalid_shape')
      continue
    }
    const observation = parsed.data
    const sources = citedFindings.filter((finding) =>
      finding.source_refs?.includes(observation.source_ref)
    )
    if (sources.length === 0) {
      rejected('crm_entity_source_not_cited')
      continue
    }
    const quotedSources = sources.filter((finding) => [
      finding.summary_text,
      // Only named source excerpts already included in the evaluation request count as text.
      ...['source_excerpt', 'excerpt', 'source_text', 'snippet'].map((key) => finding.metadata?.[key]),
    ].some((text) => typeof text === 'string' && text.includes(observation.source_quote)))
    if (quotedSources.length === 0) {
      rejected('crm_entity_quote_not_in_source')
      continue
    }
    const quote = literal(observation.source_quote)
    // The page identity may sit beside its excerpt instead of inside the quotation itself.
    const sourceUrlGrounded = quotedSources.some((finding) => {
      const urls = ['source_url', 'url', 'website'].map((key) => finding.metadata?.[key])
      return urls.includes(observation.source_url) ||
        finding.source_refs?.includes(observation.source_url) ||
        containsField(quote, observation.source_url, true)
    })
    if (!sourceUrlGrounded) {
      rejected('crm_entity_source_url_not_grounded')
      continue
    }
    const fields = Object.entries(observation).filter(([key]) =>
      !['kind', 'source_ref', 'source_url', 'source_quote'].includes(key)
    )
    if (fields.some(([key, text]) => typeof text === 'string' && !containsField(quote, text,
          ['email', 'website', 'company_website', 'linkedin_url'].includes(key))) ||
        (observation.kind === 'person' &&
          !containsField(quote, `${observation.first_name} ${observation.last_name}`))) {
      rejected('crm_entity_field_not_in_quote')
      continue
    }
    if (Buffer.byteLength(JSON.stringify([...accepted, observation]), 'utf8') > RESEARCH_CONTACT_OBSERVATION_MAX_BYTES) {
      rejected('crm_entities_budget_exceeded')
      continue
    }
    accepted.push(observation)
  }
  return accepted
}
