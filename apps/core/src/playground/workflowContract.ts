import { z } from 'zod'

const maxSteps = 100
export const workflowSumMaxItems = 100
const expression = z.unknown()
const workflowStepSchema = z.strictObject({
  id: z
    .string()
    .max(80)
    .regex(/^[A-Za-z][\w-]*$/)
    .describe('A unique step identifier starting with a letter.'),
  tool: z.string().max(100).regex(/\S/).describe('A name from the supplied tool catalogue.'),
  args: expression
    .optional()
    .describe('The tool arguments, which can contain references to earlier results.'),
  idempotencyKey: expression
    .optional()
    .describe('A stable key for simulated writes. Omit it for allPages.'),
  when: expression.optional().describe('An optional condition that must resolve to a boolean.'),
  allPages: z
    .boolean()
    .optional()
    .describe(
      'On a .list step, true follows every cursor. Omit cursor and limit from args. A bounded preview uses the normal .list tool and limit without allPages.'
    ),
  fields: z
    .array(z.string())
    .nullish()
    .describe(
      'Optional projection for a .list step. Use either step.fields or args.fields once, including for allPages. For .read_all use args.fields.'
    ),
})
export const workflowPlanSchema = z.strictObject({
  steps: z.array(workflowStepSchema).max(maxSteps),
  return: expression.optional(),
})

const workflowFieldSpec = z.strictObject({ items: expression, field: z.string() })
const workflowOperators = {
  $ref: z.string().describe('Read a prior output by path, for example {"$ref":"page.items"}.'),
  $count: expression.describe('Count the entries of an array expression.'),
  $sum: workflowFieldSpec.describe(
    `Add a field across an array of at most ${workflowSumMaxItems} items, for example {"$sum":{"items":{"$ref":"page.items"},"field":"amount"}}. Finite numbers are added directly. Booleans contribute 1 for true and 0 for false.`
  ),
  $groupCount: workflowFieldSpec.describe(
    'Count each string group, for example {"$groupCount":{"items":{"$ref":"page.items"},"field":"status"}}.'
  ),
  $before: workflowFieldSpec
    .extend({ date: z.string() })
    .describe(
      'Select entries earlier than an ISO calendar day, for example {"$before":{"items":{"$ref":"page.items"},"field":"due_date","date":"2026-11-22"}}.'
    ),
  $testScope: z
    .strictObject({
      items: expression,
      mode: z.enum(['items', 'excludedTestCount']),
      limit: z.number().int().positive().optional(),
    })
    .describe(
      'Apply the task test-data rule to an ordered array whose projection includes is_test. Use {"$testScope":{"items":{"$ref":"page.items"},"mode":"items"}} for non-test rows, or mode "excludedTestCount" for the number excluded. An optional limit stops the prefix at that many non-test rows. For an overdue scope apply $before to items first.'
    ),
  $eq: z.tuple([expression, expression]).describe('Compare two primitive values for equality.'),
}
type WorkflowOperator = keyof typeof workflowOperators

export function checkWorkflowOperator(value: Record<string, unknown>) {
  const keys = Object.keys(value)
  const operator = keys.find((key): key is WorkflowOperator =>
    Object.hasOwn(workflowOperators, key)
  )
  if (!operator) {
    if (keys.some((key) => key.startsWith('$'))) throw new Error('Unsupported workflow operator.')
    return undefined
  }
  if (keys.length !== 1)
    throw new Error(
      `Workflow ${operator} must be the only key in its object. Nest it under a named field.`
    )
  workflowOperators[operator].parse(value[operator])
  return operator
}

export function workflowGuide(controlled: boolean) {
  const stepGuide = Object.entries(workflowStepSchema.shape).map(
    ([name, schema]) => `${name}: ${schema.description}`
  )
  const operatorGuide = Object.entries(workflowOperators)
    .filter(([name]) => controlled || name !== '$testScope')
    .map(([name, schema]) => `${name}: ${schema.description}`)
  return [
    `Author a workflow for the typed interpreter. You have no callable tools. Return a JSON object with at most ${maxSteps} steps and an explicit return expression.`,
    'Example shape: {"steps":[{"id":"page","tool":"tasks.list","args":{"status":"open","limit":3}}],"return":{"items":{"$ref":"page.items"}}}.',
    ...stepGuide,
    controlled
      ? 'Prefer the shared .read_all operation for complete reads, with scope and mode inside args. Example: {"id":"page","tool":"projects.read_all","args":{"status":"active","mode":"items","fields":["id","name","status"]}}. Batch count mode returns total and coverage.testRecords without presenting the records.'
      : 'For complete lists use one allPages step, for example {"id":"page","tool":"projects.list","args":{"status":"active","fields":["id","name","status"]},"allPages":true}. An unpaid synthetic invoices.list step can set status to unpaid and return items and amountTotal.',
    'List steps return items, nextCursor, total and sources. A normal tenant page also exposes its single source object. Use the available catalogue and include only the fields needed for the request.',
    'Each operator object must have exactly one key. Nest operators under named fields when returning more than one value.',
    ...operatorGuide,
    'The return expression resolves to the final answer. Return actual values and the coverage required by the request.',
  ].join(' ')
}
