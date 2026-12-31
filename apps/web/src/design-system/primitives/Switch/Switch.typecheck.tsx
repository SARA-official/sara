import { Switch } from './Switch'

const validSwitch = <Switch aria-label="typecheck" invalid loading={false} />

// @ts-expect-error Switch has one fixed 44px target and exposes no size axis.
const invalidSwitchSize = <Switch aria-label="typecheck" size="xl" />

// @ts-expect-error Switch has no visual variant axis.
const invalidSwitchVariant = <Switch aria-label="typecheck" variant="primary" />

void validSwitch
void invalidSwitchSize
void invalidSwitchVariant
