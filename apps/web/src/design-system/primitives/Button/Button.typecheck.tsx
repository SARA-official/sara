import { Button } from './Button'

const accessibleName: string = String()
const content = <span />

void (<Button>{content}</Button>)
void (
  <Button variant="danger" size="lg">
    {content}
  </Button>
)
void (<Button iconOnly icon="action.create" aria-label={accessibleName} />)
void (
  <Button asChild onClick={(event) => event.preventDefault()}>
    <a href="/destination" onClick={(event) => event.preventDefault()}>
      {content}
    </a>
  </Button>
)

// @ts-expect-error Frozen variant axes reject unregistered values.
void (<Button variant="quiet">{content}</Button>)
// @ts-expect-error Frozen size axes reject unregistered values.
void (<Button size="xl">{content}</Button>)
// @ts-expect-error Frozen variant axes do not accept CVA's nullable escape hatch.
void (<Button variant={null}>{content}</Button>)
// @ts-expect-error Frozen size axes do not accept CVA's nullable escape hatch.
void (<Button size={null}>{content}</Button>)
// @ts-expect-error Icon-only controls require an accessible name.
void (<Button iconOnly icon="action.create" />)
// @ts-expect-error asChild requires exactly one React element.
void (<Button asChild />)
void (
  (
    // @ts-expect-error asChild cannot compose multiple sibling elements.
    <Button asChild>
      <a href="/one">{content}</a>
      <a href="/two">{content}</a>
    </Button>
  )
)
// An icon-only link: the empty link element gets the glyph and needs a name like every icon-only control.
void (
  <Button asChild iconOnly icon="action.create" aria-label={accessibleName}>
    <a href="/destination" />
  </Button>
)
void (
  (
    // @ts-expect-error An icon-only link still requires an accessible name.
    <Button asChild iconOnly icon="action.create">
      <a href="/destination" />
    </Button>
  )
)
