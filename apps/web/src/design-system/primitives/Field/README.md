# Field

`Field` is the accessible composition boundary for one label, one clonable control, optional
description, and optional error. It generates stable IDs, preserves existing control props (including
`react-hook-form` registration props), and appends description then error IDs to `aria-describedby`.
Errors also receive `role="alert"`, `aria-live="polite"`, and `aria-errormessage` wiring.
Field-owned required and invalid truth takes precedence over an explicit `false` on the child, while
external descriptor IDs remain first in the stable `aria-describedby` order.

```tsx
<Field
  label={copy.email}
  description={copy.emailDescription}
  error={errors.email?.message}
  required
  requiredText={copy.required}
>
  <input {...register('email')} />
</Field>
```

`Field` does not create or own a form. The child remains the `react-hook-form` registration target,
while the forwarded `Field` ref points to the composition root.

Composition rhythm responds to the frozen density factor. Description and error copy consume the
reading letter- and word-spacing tokens, so compact density and increased reading spacing require no
component props.

The colocated accessibility test uses the canonical `test/a11y/helpers` barrel. jsdom can prove DOM
association, live-region semantics, descriptor order, and non-colour state proxies. It cannot prove
announcement timing in a real screen reader or painted contrast; those remain 4B browser/manual
checks.
