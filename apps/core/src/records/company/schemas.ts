// The argument schemas of the company_create and company_update tools, made from the field definitions.
import { z } from 'zod'
import { COMPANY_FIELD_NAMES, COMPANY_FIELDS } from './fields'

const uuidSchema = z.string().uuid()
const form = Object.fromEntries(COMPANY_FIELD_NAMES.map(name => [name, COMPANY_FIELDS[name].form])) as
  { [Name in keyof typeof COMPANY_FIELDS]: (typeof COMPANY_FIELDS)[Name]['form'] }
const shared = {
  contact_id: uuidSchema.optional(),
  source_refs: z.array(z.object({ref:z.string().url().max(2048),run_id:uuidSchema,step_id:uuidSchema}).strict()).max(20).optional(),
}

export const companyCreateSchema = z.object({ ...form, ...shared }).strict()
export const companyUpdateSchema = z
  .object({ company_id: uuidSchema.describe('The company to change, with at least one field or a contact_id'),
    ...form, name: form.name.optional(), ...shared })
  .strict()
  .superRefine((value, ctx) => {
    const changes = [...COMPANY_FIELD_NAMES, 'source_refs' as const].some(name => value[name] !== undefined)
    if (!changes && value.contact_id === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['contact_id'],
        message: 'Provide at least one company field to update or a contact_id to link.',
      })
    }
  })
