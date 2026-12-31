# Badge

Use `Badge` for labels and `StatusBadge` for machine-defined status. `StatusBadge` derives its tone
from `STATUS_TONE`, its translation key from `STATUS_TRANSLATION_KEY`, and never branches on rendered
copy. The consumer supplies the locale-aware translator.

Badges include a semantic icon/shape cue, wrap long localized labels, and do not expose a `color`
prop. Unknown runtime keys render visibly as neutral raw keys and warn in development.

`icon={false}` omits the glyph for a label that is not a status (for example a recipient chip); the default
neutral glyph is a clock and would read as "pending".
