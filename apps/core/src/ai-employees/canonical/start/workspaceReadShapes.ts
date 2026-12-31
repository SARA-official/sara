// The accepted shape of a read, one per domain, from the schema that also checks the call.
import { compileProviderSafeJsonSchema, workspaceReadSingleSchema } from '../tools/schemas'

let shapes: Record<string, unknown>[] | undefined
export const workspaceReadShapes = () => shapes ??= (() => {
  const compiled = workspaceReadSingleSchema.options.map(option => compileProviderSafeJsonSchema(option))
  const calendar = compiled.find(shape => {
    const domain = (shape.properties as Record<string, unknown> | undefined)?.domain
    return Boolean(domain && typeof domain === 'object' && !Array.isArray(domain) &&
      (domain as Record<string, unknown>).const === 'calendar')
  })
  if (!calendar) throw new Error('Calendar read schema is missing')
  const timeRange = (calendar.properties as Record<string, unknown>).time_range
  if (!timeRange || typeof timeRange !== 'object' || Array.isArray(timeRange)) throw new Error('Calendar time_range schema is missing')
  const timeRangeSchema = timeRange as Record<string, unknown>
  // The generic provider-safe converter flattens this nested Zod union into three optional keys.
  // Restore the exact alternatives on the shape that is later sent to the Chat provider.
  timeRangeSchema.oneOf = [
    { required: ['start', 'end'], maxProperties: 2 },
    { required: ['calendar_days'], maxProperties: 1 },
  ]
  return compiled
})()
