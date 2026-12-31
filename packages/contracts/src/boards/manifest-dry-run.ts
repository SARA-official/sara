import { z } from 'zod'

/** Explicit target selection for the canonical manifest dry-run endpoint. */
export const BoardManifestDryRunTargetSchema = z.discriminatedUnion('mode', [
  z.strictObject({ mode: z.literal('new') }),
  z.strictObject({ mode: z.literal('existing'), board_id: z.string().uuid() }),
])

export type BoardManifestDryRunTarget = z.infer<typeof BoardManifestDryRunTargetSchema>

/** The route accepts unknown manifest input so the canonical normalizer can return its issues. */
export const BoardManifestDryRunRequestSchema = z.strictObject({
  target: BoardManifestDryRunTargetSchema,
  manifest: z.unknown().refine((value) => value !== undefined, 'manifest is required'),
})

export type BoardManifestDryRunRequest = z.infer<typeof BoardManifestDryRunRequestSchema>

export const BoardManifestDryRunDiagnosticSchema = z.strictObject({
  kind: z.enum(['manifest', 'change', 'conflict', 'unavailable']),
  code: z.string().min(1),
  path: z.array(z.union([z.string(), z.number()])),
  message: z.string().min(1),
})

export type BoardManifestDryRunDiagnostic = z.infer<typeof BoardManifestDryRunDiagnosticSchema>

export const BoardManifestDryRunTargetResultSchema = z.discriminatedUnion('mode', [
  z.strictObject({
    mode: z.literal('new'),
    board_key: z.string().min(1),
    name: z.string().min(1),
    primary_entity_type_key: z.string().min(1),
  }),
  z.strictObject({
    mode: z.literal('existing'),
    board_id: z.string().uuid(),
    name: z.string().min(1),
    primary_entity_type_id: z.string().uuid().nullable(),
  }),
])

export type BoardManifestDryRunTargetResult = z.infer<typeof BoardManifestDryRunTargetResultSchema>

export const BoardManifestDryRunManifestSummarySchema = z.strictObject({
  board_key: z.string().min(1),
  name: z.string().min(1),
  primary_entity_type_key: z.string().min(1),
  /** SHA-256 over the existing normalizer's canonical hash_input; it is not an apply token. */
  manifest_hash: z.string().regex(/^[0-9a-f]{64}$/),
  source: z.string().min(1),
  revision: z.string().nullable(),
  counts: z.strictObject({
    entity_types: z.number().int().nonnegative(),
    fields: z.number().int().nonnegative(),
    views: z.number().int().nonnegative(),
    relations: z.number().int().nonnegative(),
    formulas: z.number().int().nonnegative(),
    templates: z.number().int().nonnegative(),
    seed_records: z.number().int().nonnegative(),
  }),
})

export type BoardManifestDryRunManifestSummary = z.infer<
  typeof BoardManifestDryRunManifestSummarySchema
>

/** Canonical compare-and-set state for this tenant's existing source/portable-key installation. */
export const BoardManifestDryRunInstallBindingSchema = z.discriminatedUnion('state', [
  z.strictObject({ state: z.literal('unbound') }),
  z.strictObject({
    state: z.literal('bound'),
    board_id: z.string().uuid(),
    current_hash: z.string().regex(/^[0-9a-f]{64}$/),
  }),
  z.strictObject({ state: z.literal('unavailable') }),
])

export type BoardManifestDryRunInstallBinding = z.infer<
  typeof BoardManifestDryRunInstallBindingSchema
>

export const BoardManifestDryRunResponseSchema = z.strictObject({
  contract: z.literal('board-manifest-dry-run.v1'),
  status: z.enum(['ready', 'invalid', 'blocked', 'unavailable']),
  target: BoardManifestDryRunTargetResultSchema.nullable(),
  manifest: BoardManifestDryRunManifestSummarySchema.nullable(),
  diagnostics: z.array(BoardManifestDryRunDiagnosticSchema),
  /** Absent on older producers; Apply must fail closed when this authority is missing. */
  install_binding: BoardManifestDryRunInstallBindingSchema.optional(),
})

export type BoardManifestDryRunResponse = z.infer<typeof BoardManifestDryRunResponseSchema>
