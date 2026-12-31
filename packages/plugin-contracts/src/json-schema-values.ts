import Ajv2020 from 'ajv/dist/2020'
import addFormats from 'ajv-formats'
import { z } from 'zod'
import { JsonValueSchema, type JsonValue } from './common'

const ajv = new Ajv2020({ allErrors: true, strict: true, validateSchema: true })
addFormats(ajv)

const JsonObjectSchema = z.record(z.string(), JsonValueSchema)

/** Shape only. This does not establish that the embedded value is a valid JSON Schema. */
export const JsonSchemaDocumentStructuralSchema = JsonObjectSchema

export const JsonSchemaDocumentSchema = JsonSchemaDocumentStructuralSchema.superRefine(
  (schema, ctx) => {
    try {
      ajv.compile(schema)
    } catch {
      ctx.addIssue({ code: 'custom', message: 'PLUGIN_JSON_SCHEMA_INVALID' })
    }
  }
)

export type JsonSchemaDocument = z.infer<typeof JsonSchemaDocumentSchema>

export const validateJsonSchemaDocument = (
  schema: JsonSchemaDocument
): { success: true } | { success: false; code: 'PLUGIN_JSON_SCHEMA_INVALID' } => {
  try {
    ajv.compile(schema)
    return { success: true }
  } catch {
    return { success: false, code: 'PLUGIN_JSON_SCHEMA_INVALID' }
  }
}

export const validateJsonSchemaDefault = (
  schema: JsonSchemaDocument,
  value: JsonValue
): { success: true } | { success: false; code: 'PLUGIN_JSON_SCHEMA_INVALID' } => {
  try {
    const validate = ajv.compile(schema)
    return validate(value)
      ? { success: true }
      : { success: false, code: 'PLUGIN_JSON_SCHEMA_INVALID' }
  } catch {
    return { success: false, code: 'PLUGIN_JSON_SCHEMA_INVALID' }
  }
}
