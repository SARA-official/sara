// What is said when a value of a company cannot be taken: what is allowed and what to send instead.
import type { z } from 'zod'
import { COMPANY_SIZES } from './fields'

const LISTS = {
  postal_addresses: { names: 'existing, remove, line_1, line_2, postal_code, locality, region, country_code, label, primary', example: '{line_1: "Musterweg 1", postal_code: "1010", locality: "Wien"}' },
  phones: { names: 'existing, remove, number, label, primary, verified', example: '{number: "+43 1 5550100"}' },
  emails: { names: 'existing, remove, address, label, primary', example: '{address: "office@musterwerk.example"}' },
}

/** Undefined where the general wording says it already. */
export function companyRefusal(issue: z.ZodIssue): string | undefined {
  const [top, name, , inner] = issue.path
  if (top !== 'fields') return
  if (name === 'size' && issue.code === 'invalid_value')
    return `fields.size must be one of ${COMPANY_SIZES.map(size => `"${size}"`).join(', ')}, send "1-10" for a one-person business`
  const list = typeof name === 'string' && Object.hasOwn(LISTS, name) ? LISTS[name as keyof typeof LISTS] : undefined
  if (!list || inner !== undefined) return
  if (issue.code === 'invalid_type') return `fields.${String(name)} takes a list of objects such as ${list.example}, send the parts separately`
  if (issue.code === 'unrecognized_keys') return `${issue.keys.map(key => `"${key}"`).join(', ')} is unknown in fields.${String(name)}, send only ${list.names}`
}
