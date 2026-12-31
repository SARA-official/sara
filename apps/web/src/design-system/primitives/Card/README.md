# Card

Cards are flat surfaces: one hairline border, `--sara-radius-lg`, and no shadow variant. Use them only
when a bounded record or grouping benefits from a surface. Routine sections should remain directly on
the page—the design system deliberately avoids “card everything”.

An interactive card is keyboard-operable through `interactive` plus `onActivate`. Do not put buttons,
links, or other controls inside an interactive card. When a card contains controls, leave the card
non-interactive and make those controls the only interaction targets. `disabled` blocks pointer and
keyboard activation and adds both semantic and non-colour state cues.

`flush` drops the padding and clips rows at the radius. `selected` marks the open card of a list (fill, border, and
`aria-pressed` on an interactive card). A card with a title is `PanelCard`, a number is `StatTile`.
