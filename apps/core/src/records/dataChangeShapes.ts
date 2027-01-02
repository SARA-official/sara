// The arguments of data.change in their one shape, before references are resolved and fields are checked.
import { companyCallShapes } from './company/shapes'
import { contactShapes } from './contact/shapes'
import { besideFields, isRow, type Row } from './shapes'

const contactCallShapes = (args: Row): Row => args.entity === 'contact' && isRow(args.fields)
  ? { ...args, fields: contactShapes(args.fields) } : args

export function shapeDataChange(value: unknown): unknown {
  let args = value
  if (typeof args === 'string') { try { args = JSON.parse(args) } catch { return value } }
  return isRow(args) ? contactCallShapes(companyCallShapes(besideFields(args))) : value
}
