# Primitive API contract

This contract is frozen at F7. Every design-system primitive must satisfy all nine rules.

1. Accept `className` for host placement and integration, merge it last, and forward `ref`.
   The public variant and its tokens own the primitive's appearance. Put surrounding layout on
   the feature wrapper and use the public API for size, colour, border, padding and state styling.
2. Take all user-facing copy as props or from the primitive's own message namespace. Never hardcode a string.
3. Derive every visual value from Layer-2 tokens. Do not use hex values, arbitrary Tailwind colors, `dark:` classes, or inline color styles.
4. Respond to density, text scale, and reading spacing through tokens, never numeric props.
5. Expose `disabled`, `loading`, and `invalid` where meaningful. Each state must be visually distinct and conveyed by more than color alone.
6. Provide a visible focus indicator with at least a 2px visual perimeter and at least 3:1 indicator contrast; sticky or overlay content must not clip it.
7. Provide at least a 44×44 CSS pixel target for navigation, toolbar, and standalone touch controls. Dense desktop-only inline controls may use at least 24×24 CSS pixels when sufficient spacing remains. The target may exceed the visible glyph.
8. Never import a feature, a route, or another primitive's internals. Radix is permitted only inside `primitives/`.
9. Ship a unit test, an accessibility test, and a preview example.

## Frozen public axes

- Every primitive accepts the `className` and `data-testid` base fields when applicable.
- Variants use `primary`, `secondary`, `ghost`, or `danger`.
- Sizes use `xs`, `sm`, `md`, or `lg`.
- Appearance (`Input`, `Textarea` only) uses `boxed` (default) or `bare`. `bare` removes border, background, padding and focus paint and inherits typography, so a host row can position the field and own its focus cue.
- Tones use `neutral`, `info`, `success`, `warning`, or `danger`.
- Typed interactive state is `invalid`, not `error`.

## State precedence

When both `loading` and `disabled` are true, loading wins visually and the control remains non-interactive. A non-form primitive ignores `invalid` and must not expose that prop in its concrete public API.
