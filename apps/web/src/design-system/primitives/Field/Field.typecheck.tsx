import { Field } from './Field'

declare const labelCopy: string
declare const requiredCopy: string
declare const invalidControlCopy: string

const field = (
  <Field label={labelCopy}>
    <input />
  </Field>
)
const requiredField = (
  <Field label={labelCopy} required requiredText={requiredCopy}>
    <input />
  </Field>
)
const requiredErrorFieldOverridesChildFalse = (
  <Field label={labelCopy} error={invalidControlCopy} required requiredText={requiredCopy}>
    <input required={false} aria-required={false} aria-invalid={false} />
  </Field>
)

const inaccessibleRequiredField = (
  // @ts-expect-error Required fields must receive localized accessible required text.
  <Field label={labelCopy} required>
    <input />
  </Field>
)

// @ts-expect-error Field accepts one clonable control element, not plain copy.
const invalidControl = <Field label={labelCopy}>{invalidControlCopy}</Field>

void field
void requiredField
void requiredErrorFieldOverridesChildFalse
void inaccessibleRequiredField
void invalidControl
