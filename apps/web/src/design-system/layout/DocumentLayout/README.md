# DocumentLayout

`DocumentLayout` implements the `document` route layout contract. It owns one named page-scrolling
region, constrains content to the shared content measure, and accepts optional sticky header and
bottom-bar slots.

Consumer routes provide all visible copy. They must not add another full-height scrolling container;
a development warning reports marked or computed nested scroll owners. When sticky slots are present,
token-based scroll padding keeps keyboard-focused content clear of them.

The root accepts only an optional `id`; it intentionally has no `style` or `className` escape hatch
for route-local height and overflow overrides. Sticky slots use the frozen command-bar and hit-target
measures so their reserved scroll padding and rendered size remain identical.
