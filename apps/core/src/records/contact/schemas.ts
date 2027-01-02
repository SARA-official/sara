// One postal address of a contact as the contact tools take it.
import { z } from 'zod'

export const crmContactPostalAddressSchema = z.object({
  value_raw: z.string().trim().min(1).max(1000),
  line_1: z.string().trim().max(200).nullable().optional(),
  line_2: z.string().trim().max(200).nullable().optional(),
  locality: z.string().trim().max(200).nullable().optional(),
  region: z.string().trim().max(200).nullable().optional(),
  postal_code: z.string().trim().max(200).nullable().optional(),
  country_code: z.string().trim().max(200).nullable().optional(),
  label: z.string().trim().max(80).nullable().optional(),
  primary: z.boolean().optional(),
}).strict()
