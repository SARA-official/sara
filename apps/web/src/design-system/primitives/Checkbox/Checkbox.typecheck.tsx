import { Checkbox } from './Checkbox'

const validCheckbox = <Checkbox aria-label="typecheck" invalid loading={false} />

// @ts-expect-error Checkbox has one fixed 44px target and exposes no size axis.
const invalidCheckboxSize = <Checkbox aria-label="typecheck" size="xl" />

// @ts-expect-error Loading is a boolean interactive state.
const invalidCheckboxLoading = <Checkbox aria-label="typecheck" loading="true" />

// @ts-expect-error Checkbox owns its indicator content and does not accept children.
const invalidCheckboxChildren = <Checkbox aria-label="typecheck">{null}</Checkbox>

const validRound = <Checkbox shape="round" aria-label="typecheck" />

// @ts-expect-error A round mark needs a name.
const invalidRound = <Checkbox shape="round" />

void validRound
void invalidRound
void validCheckbox
void invalidCheckboxSize
void invalidCheckboxLoading
void invalidCheckboxChildren
