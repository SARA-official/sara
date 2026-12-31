# SaraLogo

Use `<SaraLogo decorative />` next to the visible product name. Use
`<SaraLogo label={t('brand')} />` when the mark is the only accessible name.
The sizes xs, sm, md, lg and xl are 16, 24, 30, 40 and 48 CSS pixels at the default scale.

Auto follows the root theme. On a contrasting surface pass `surface="dark"` for light
ink or `surface="light"` for dark ink. The two transparent SVGs live in public/brand.
The filenames describe ink, not surface. Only the primitive owns the URLs.
Navigation launcher icons, PWA metadata, favicons, provider brands and portraits
retain their own contracts. The combined wordmark remains separate until approved.
The web design-system boundary check covers route code, styles and shared components.
