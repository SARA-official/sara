import { RadioGroup, RadioGroupItem } from './RadioGroup'

const validRadioGroup = (
  <RadioGroup aria-label="typecheck" invalid loading={false}>
    <RadioGroupItem value="valid" />
  </RadioGroup>
)

// @ts-expect-error Looping is frozen on so arrow-key navigation always wraps.
const invalidLoopOverride = <RadioGroup loop={false} />

// @ts-expect-error Invalid belongs to the group, not an individual item.
const invalidItemState = <RadioGroupItem value="invalid" invalid />

// @ts-expect-error RadioGroupItem owns its indicator content and does not accept children.
const invalidItemChildren = <RadioGroupItem value="invalid">{null}</RadioGroupItem>

void validRadioGroup
void invalidLoopOverride
void invalidItemState
void invalidItemChildren
