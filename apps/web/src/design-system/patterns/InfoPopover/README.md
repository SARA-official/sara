# InfoPopover

Canonical information composition: `InfoPopover` → bare `PopoverTrigger` → `InfoButton`.
InfoButton owns the ghost appearance: token16 glyph,28px layout slot, invisible44px touch target,
no painted frame or background. Popover owns the anchored panel, keyboard focus and dismissal.
Supply a localized `label` and panel `children`; trigger and dialog share the accessible name.

`trigger="text"` makes the `label` itself the target: a link in the line of text with a chevron ("Show details"),
for an explanation that belongs to a sentence or an error message. The default stays the (i).

`triggerProps` forwards native events and metadata attributes. It lets a content adapter retain
its marker or stop click propagation without rebuilding the trigger. Do not restyle the control
from a feature. StandInfo supplies Today freshness text; TestMarkerInfo supplies distinct explicit
marker reasons. Both use this composition. The no-details Stand line remains plain text.

The existing `/design-system` InfoPopover preview renders this same composition.
