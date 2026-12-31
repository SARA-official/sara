import { Textarea } from './Textarea'

void (<Textarea size="xs" invalid />)
void (<Textarea size="lg" disabled />)

void (<Textarea appearance="bare" />)

// @ts-expect-error Appearance accepts only boxed or bare.
void (<Textarea appearance="flat" />)
// @ts-expect-error Frozen size axes reject unregistered values.
void (<Textarea size="xl" />)
// @ts-expect-error Frozen size axes do not accept CVA's nullable escape hatch.
void (<Textarea size={null} />)
// @ts-expect-error Textarea has no visual variant axis.
void (<Textarea variant="primary" />)
// @ts-expect-error Textarea does not expose a loading state.
void (<Textarea loading />)
