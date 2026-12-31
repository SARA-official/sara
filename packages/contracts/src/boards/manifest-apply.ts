import { z } from 'zod'

import {
  BoardManifestDryRunDiagnosticSchema,
  BoardManifestDryRunManifestSummarySchema,
  BoardManifestDryRunTargetSchema,
} from './manifest-dry-run'

export const BOARD_MANIFEST_APPLY_CONTRACT_V1 = 'board-manifest-apply.v1' as const

/** Keep one response bounded even when normalization reports many independent issues. */
export const BOARD_MANIFEST_APPLY_MAX_DIAGNOSTICS = 100

const BoardManifestHashSchema = z.string().regex(/^[0-9a-f]{64}$/)

const BoardManifestApplyRequestObjectSchema = z.strictObject({
  target: BoardManifestDryRunTargetSchema,
  // Match the dry-run contract: preserve the canonical normalizer's detailed diagnostics.
  manifest: z.unknown().refine((value) => value !== undefined, 'manifest is required'),
  /** Null asserts the source/key is unbound; otherwise this is exact binding-hash CAS. */
  expected_current_hash: BoardManifestHashSchema.nullable(),
})

/** The caller selects a target and confirms the current install hash; it supplies no tenant authority. */
export const BoardManifestApplyRequestSchema = BoardManifestApplyRequestObjectSchema.strict()

export type BoardManifestApplyRequest = z.infer<typeof BoardManifestApplyRequestSchema>

/** CoreEngine-only action payload after the direct-human route derives confirmation. */
export const BoardManifestApplyConfirmedRequestSchema =
  BoardManifestApplyRequestObjectSchema.extend({ confirmed: z.literal(true) }).strict()

export type BoardManifestApplyConfirmedRequest = z.infer<
  typeof BoardManifestApplyConfirmedRequestSchema
>

/** Actual Board identity returned after target resolution, including newly created Boards. */
export const BoardManifestApplyTargetResultSchema = z.discriminatedUnion('mode', [
  z.strictObject({
    mode: z.literal('new'),
    board_id: z.string().uuid(),
    name: z.string().min(1),
  }),
  z.strictObject({
    mode: z.literal('existing'),
    board_id: z.string().uuid(),
    name: z.string().min(1),
  }),
])

export type BoardManifestApplyTargetResult = z.infer<typeof BoardManifestApplyTargetResultSchema>

/**
 * Manifest counts describe normalized input content, not the number of database writes. Apply
 * results deliberately do not label these counts as an applied-resource summary.
 */
export const BoardManifestApplyDiagnosticsSchema = z
  .array(BoardManifestDryRunDiagnosticSchema)
  .max(BOARD_MANIFEST_APPLY_MAX_DIAGNOSTICS)

const BoardManifestApplySuccessDiagnosticsSchema = BoardManifestApplyDiagnosticsSchema.superRefine(
  (diagnostics, context) => {
    diagnostics.forEach((diagnostic, index) => {
      if (diagnostic.kind === 'conflict' || diagnostic.kind === 'unavailable') {
        context.addIssue({
          code: 'custom',
          message: 'Successful Apply responses cannot include blocking diagnostics',
          path: [index, 'kind'],
        })
      }
    })
  }
)

export type BoardManifestApplyDiagnostic = z.infer<typeof BoardManifestDryRunDiagnosticSchema>

const BoardManifestApplySuccessResponseSchema = z.discriminatedUnion('status', [
  z.strictObject({
    contract: z.literal(BOARD_MANIFEST_APPLY_CONTRACT_V1),
    status: z.literal('applied'),
    target: BoardManifestApplyTargetResultSchema,
    manifest: BoardManifestDryRunManifestSummarySchema,
    diagnostics: BoardManifestApplySuccessDiagnosticsSchema,
  }),
  z.strictObject({
    contract: z.literal(BOARD_MANIFEST_APPLY_CONTRACT_V1),
    status: z.literal('no_op'),
    target: BoardManifestApplyTargetResultSchema,
    manifest: BoardManifestDryRunManifestSummarySchema,
    diagnostics: BoardManifestApplySuccessDiagnosticsSchema,
  }),
])

const BoardManifestApplyFailureResponseSchema = z.discriminatedUnion('status', [
  z.strictObject({
    contract: z.literal(BOARD_MANIFEST_APPLY_CONTRACT_V1),
    status: z.literal('conflict'),
    target: BoardManifestApplyTargetResultSchema.nullable(),
    manifest: BoardManifestDryRunManifestSummarySchema.nullable(),
    diagnostics: BoardManifestApplyDiagnosticsSchema.min(1),
  }),
  z.strictObject({
    contract: z.literal(BOARD_MANIFEST_APPLY_CONTRACT_V1),
    status: z.literal('unavailable'),
    target: BoardManifestApplyTargetResultSchema.nullable(),
    manifest: BoardManifestDryRunManifestSummarySchema.nullable(),
    diagnostics: BoardManifestApplyDiagnosticsSchema.min(1),
  }),
])

/** Only an atomic canonical write may return `applied`; all non-success outcomes carry diagnostics. */
export const BoardManifestApplyResponseSchema = z.union([
  BoardManifestApplySuccessResponseSchema,
  BoardManifestApplyFailureResponseSchema,
])

export type BoardManifestApplyResponse = z.infer<typeof BoardManifestApplyResponseSchema>
