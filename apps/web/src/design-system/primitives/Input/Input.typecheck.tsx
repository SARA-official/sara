import { Input } from './Input'

void (<Input size="xs" invalid />)
void (<Input size="lg" loading />)

void (<Input appearance="bare" />)

// @ts-expect-error Appearance accepts only boxed or bare.
void (<Input appearance="flat" />)
// @ts-expect-error Frozen size axes reject unregistered values.
void (<Input size="xl" />)
// @ts-expect-error Native numeric size is replaced by the frozen semantic size axis.
void (<Input size={24} />)
// @ts-expect-error Frozen size axes do not accept CVA's nullable escape hatch.
void (<Input size={null} />)
// @ts-expect-error Input has no visual variant axis.
void (<Input variant="primary" />)
