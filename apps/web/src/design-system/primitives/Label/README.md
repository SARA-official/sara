# Label

`Label` wraps Radix Label, forwards its ref, and applies the frozen token typography contract. Pass
all visible and accessible copy as props. A required label must receive localized `requiredText`; the
visual `requiredIndicator` slot is hidden from assistive technology so a glyph is never the only
required-state signal.

Indicator rhythm responds to the frozen density factor, while label copy consumes the reading
letter- and word-spacing tokens. Both modes are inherited from root attributes without component
props.

```tsx
<Label htmlFor={controlId} required requiredText={copy.required}>
  {copy.name}
</Label>
```

The colocated accessibility test uses the canonical `test/a11y/helpers` barrel. jsdom proves label
association and accessible-name composition, but it cannot verify painted colour contrast or visual
alignment; those checks belong to the 4B browser harness.
