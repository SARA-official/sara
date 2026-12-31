# Sheet

Below 768 px, SheetContent delegates to the canonical MobileDrawer. Phone lists and forms use three heights, short action menus use mobileFit="content". The drawer covers the application footer and handles scrolling, focus, dismissal and the safe area. SheetTrigger and SheetClose work at both widths.

## Desktop from 768 px

`SheetContent` is a modal Dialog wrapper with required visible title and localized close label. Its
`side` axis supports all four viewport edges; its `size` axis uses the frozen `xs` through `lg`
primitive sizes.

`headerTone="panel"` (opt-in, default `"default"`) paints the header band with `--sara-color-bg-panel`, the app navigation colour.

The content uses `100dvh`, a contained scroll owner, scroll padding for the focused control, the
retained `safe-area-inset-bottom` global utility for bottom sheets, and side-specific safe-area
environment insets for the other three edges. Real software-keyboard and safe-area measurement is
routed to the 4B browser harness. Swipe dismissal is intentionally not provided; every sheet has a
keyboard-operable close button.

`flush` drops the body padding. `visuallyHiddenHeader` keeps title, description and the close control for assistive technology and
the keyboard only (the control appears when focused), for content with its own heading and way out.

Opening focuses the first control. The text of a prefilled field is not selected, the cursor stands at its end, so the next key never
replaces a value. `autoFocus` on a field and an own `onOpenAutoFocus` (with `preventDefault`) decide for themselves.

`size="reader"` is 672 px, for the hosted mail reader only.
