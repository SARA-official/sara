import { z } from 'zod'

const webSourceSchema = z
  .object({
    kind: z.literal('web'),
    url: z.string().url(),
  })
  .strict()

const sourceSchema = z.discriminatedUnion('kind', [
  webSourceSchema,
  z
    .object({
      kind: z.literal('email'),
      id: z.string().uuid(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('asset'),
      id: z.string().uuid(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('note'),
      id: z.string().uuid(),
    })
    .strict(),
])

const confidenceScoreSchema = z.number().min(0).max(1)
const observedFingerprintSchema = z.string().nullable()

const scalarCompanySetupFindingSchema = z
  .object({
    field: z.enum(['name', 'website', 'industry', 'size']),
    proposedValue: z.string().trim().min(1).max(500),
    observedCurrentValue: z.string().nullable(),
    confidenceScore: confidenceScoreSchema,
    source: sourceSchema,
  })
  .strict()

const addressCompanySetupFindingSchema = z
  .object({
    field: z.literal('address'),
    proposedValue: z
      .object({
        line_1: z.string(),
        line_2: z.string().nullable().optional(),
        postal_code: z.string().nullable().optional(),
        locality: z.string().nullable().optional(),
        region: z.string().nullable().optional(),
        country_code: z.string().nullable().optional(),
        label: z.string().nullable().optional(),
        is_primary: z.boolean().optional(),
      })
      .strict(),
    observedCurrentFingerprint: observedFingerprintSchema,
    confidenceScore: confidenceScoreSchema,
    source: sourceSchema,
  })
  .strict()

const phoneCompanySetupFindingSchema = z
  .object({
    field: z.literal('phone'),
    proposedValue: z
      .object({
        value: z.string().trim().min(1).max(100),
        label: z.string().nullable().optional(),
        is_primary: z.boolean().optional(),
      })
      .strict(),
    observedCurrentFingerprint: observedFingerprintSchema,
    confidenceScore: confidenceScoreSchema,
    source: sourceSchema,
  })
  .strict()

const logoCompanySetupFindingSchema = z
  .object({
    field: z.literal('logo'),
    proposedValue: z.object({ sourceUrl: z.string().url() }).strict(),
    observedCurrentAssetId: z.string().uuid().nullable(),
    confidenceScore: confidenceScoreSchema,
    source: webSourceSchema,
  })
  .strict()

export const companySetupFindingSchema = z.discriminatedUnion('field', [
  scalarCompanySetupFindingSchema,
  addressCompanySetupFindingSchema,
  phoneCompanySetupFindingSchema,
  logoCompanySetupFindingSchema,
])

function checkUniqueCompanySetupFindings(
  findings: CompanySetupFindingInput[],
  ctx: z.RefinementCtx
) {
  const seen = new Set<string>()
  findings.forEach((finding, index) => {
    if (seen.has(finding.field)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [index, 'field'],
        message: 'Company Setup accepts at most one finding per field.',
      })
    }
    seen.add(finding.field)
  })
}

export const companySetupFindingsSchema = z
  .array(companySetupFindingSchema)
  .max(7)
  .superRefine(checkUniqueCompanySetupFindings)

const nonEmptyCompanySetupFindingsSchema = z
  .array(companySetupFindingSchema)
  .min(1)
  .max(7)
  .superRefine(checkUniqueCompanySetupFindings)

export const companySetupFindingsSubmissionSchema = z.discriminatedUnion('final_submission', [
  z
    .object({
      findings: nonEmptyCompanySetupFindingsSchema,
      final_submission: z.literal(false),
    })
    .strict(),
  z
    .object({
      findings: companySetupFindingsSchema,
      final_submission: z.literal(true),
    })
    .strict(),
])

export type CompanySetupFindingInput = z.infer<typeof companySetupFindingSchema>
export type CompanySetupFindingsSubmission = z.infer<typeof companySetupFindingsSubmissionSchema>

/**
 * Model-facing tool DTO. The model reports only what it found and where. The current Company
 * values the service compares against (`observedCurrent*`) are server state: the tool executor
 * reads them itself, so they are optional here and any model-supplied value is discarded.
 */
const toolSourceSchema = z.object({ kind: z.literal('web'), url: z.string().url() }).strict()
const toolConfidenceSchema = z.number().min(0).max(1)
// Measured on Demo 2026-10-08: the model sends address, phone and logo as plain text first in every
// run ("Ring 1a, 3100 St. Pölten, AT"), and one run ended on that refusal without retrying. The
// text form is therefore part of the tool contract; the executor turns it into the structured
// value before the service sees it.
const toolTextValueSchema = z.string().trim().min(1).max(500)

/**
 * One usable finding, after the executor has normalised what the model sent. Not the model-facing
 * schema: see `companySetupToolSubmissionSchema`.
 */
export const companySetupToolFindingSchema = z.discriminatedUnion('field', [
  z
    .object({
      field: z.enum(['name', 'website', 'industry', 'size']),
      proposedValue: z.string().trim().min(1).max(500),
      observedCurrentValue: z.string().nullable().optional(),
      confidenceScore: toolConfidenceSchema,
      source: toolSourceSchema,
    })
    .strict(),
  z
    .object({
      field: z.literal('address'),
      proposedValue: z.union([
        addressCompanySetupFindingSchema.shape.proposedValue,
        toolTextValueSchema,
      ]),
      observedCurrentFingerprint: z.string().nullable().optional(),
      confidenceScore: toolConfidenceSchema,
      source: toolSourceSchema,
    })
    .strict(),
  z
    .object({
      field: z.literal('phone'),
      proposedValue: z.union([
        phoneCompanySetupFindingSchema.shape.proposedValue,
        z.string().trim().min(1).max(100),
      ]),
      observedCurrentFingerprint: z.string().nullable().optional(),
      confidenceScore: toolConfidenceSchema,
      source: toolSourceSchema,
    })
    .strict(),
  z
    .object({
      field: z.literal('logo'),
      proposedValue: z.union([
        z.object({ sourceUrl: z.string().url() }).strict(),
        z.string().trim().url(),
      ]),
      observedCurrentAssetId: z.string().uuid().nullable().optional(),
      confidenceScore: toolConfidenceSchema,
      source: toolSourceSchema.optional(),
    })
    .strict(),
])

/**
 * Model-facing submission. Deliberately flat and lenient.
 *
 * The provider manifest cannot carry a per-field union: `mergeUnionSchemas` keeps the first
 * branch's definition of each property, so the model was always shown `proposedValue: string`
 * while this schema demanded objects for address, phone and logo. Measured on Demo 2026-10-08:
 * three of three runs were refused on their first submission (plain text twice, JSON written
 * into a string once), and two of them ended right there without a retry.
 *
 * So the contract is what the model is shown: every `proposedValue` is text. The executor turns it
 * into the structured value (it also accepts an object or JSON text), applies every usable finding
 * and reports the ones it had to drop. One unusable finding never refuses the whole submission.
 */
export const companySetupToolSubmissionSchema = z.object({
  findings: z
    .array(
      z.object({
        field: z.enum(['name', 'website', 'industry', 'size', 'address', 'phone', 'logo']),
        proposedValue: z
          .string()
          .describe(
            'Text. name/website/industry/size: the value. address: one line "Street 1, 1010 City, AT". phone: the number as written. logo: the image URL.'
          ),
        confidenceScore: z.number().describe('Between 0 and 1.'),
        source: z
          .object({ kind: z.literal('web'), url: z.string() })
          .optional()
          .describe('The page the value was read from. Not needed for logo.'),
      })
    )
    .max(20),
  final_submission: z.boolean(),
})

/**
 * What the executor parses. Same shape, but `proposedValue` may also arrive as an object: a model
 * that follows an older instruction or example must not be refused for it.
 */
export const companySetupToolSubmissionExecutionSchema = z.object({
  findings: z
    .array(
      z.object({
        field: z.string(),
        proposedValue: z.unknown(),
        confidenceScore: z.unknown().optional(),
        source: z.unknown().optional(),
      })
    )
    .max(20),
  final_submission: z.boolean(),
})

export type CompanySetupToolFinding = z.infer<typeof companySetupToolFindingSchema>
export type CompanySetupToolSubmission = z.infer<typeof companySetupToolSubmissionExecutionSchema>
