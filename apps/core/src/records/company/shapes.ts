// The other names and shapes under which company fields are taken, before they are checked.
import { entryList, isRow, renamed, textList, type Row } from '../shapes'

const NAMES = { address: 'postal_addresses', addresses: 'postal_addresses', postal_address: 'postal_addresses',
  phone: 'phones', email: 'emails', uid: 'vat_id' }
const ADDRESS = { street: 'line_1', city: 'locality', zip: 'postal_code', zip_code: 'postal_code', postcode: 'postal_code', country: 'country_code' }

export function companyShapes(fields: Row): Row {
  const result = renamed(fields, NAMES)
  if (result.services !== undefined) result.services = textList(result.services)
  if (result.postal_addresses !== undefined) result.postal_addresses = entryList(result.postal_addresses, undefined, ADDRESS)
  if (result.phones !== undefined) result.phones = entryList(result.phones, 'number', { value: 'number', phone: 'number' })
  if (result.emails !== undefined) result.emails = entryList(result.emails, 'address', { value: 'address', email: 'address' })
  for (const name of ['relationship_type', 'organisation_kind']) if (typeof result[name] === 'string') result[name] = (result[name] as string).trim().toLowerCase()
  if (result.is_active === 'true' || result.is_active === 'false') result.is_active = result.is_active === 'true'
  return result
}

/** The whole call of data.change for a company. */
export const companyCallShapes = (args: Row): Row => args.entity === 'company' && isRow(args.fields)
  ? { ...args, fields: companyShapes(args.fields) } : args
