import { Label } from './Label'

declare const labelCopy: string
declare const requiredCopy: string

const optionalLabel = <Label>{labelCopy}</Label>
const requiredLabel = (
  <Label required requiredText={requiredCopy}>
    {labelCopy}
  </Label>
)

// @ts-expect-error Required labels must receive localized accessible required text.
const inaccessibleRequiredLabel = <Label required>{labelCopy}</Label>

void optionalLabel
void requiredLabel
void inaccessibleRequiredLabel
