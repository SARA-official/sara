# MobileNavigation

`MobileBar` is the 52px place bar and `MobileNavigation` is the 64px tab bar, matching the two
separate AppFrame slots. Area order is fixed to Today, Work, Relations, Ask; Knowledge remains
available through the command palette. `visibleAreas` can remove unavailable capabilities for UX
truth, but it is not authorization.

The optional `menu` prop adds a rightmost fifth tab — a burger (`navigation.menu`) that opens the
caller's sheet. It is a tab, not a bar action: same icon-over-label grammar, same column width,
same hit target, so the row reads as one set rather than four plus a stowaway. It carries
`aria-expanded` and `aria-haspopup="dialog"`, and `triggerRef` hands the caller the node to return
focus to. The four areas are still exactly four; the menu is a fifth item, not a fifth area.

Tabs are individually tabbable, use semantic `SaraIcon` names, and convey selection with
`aria-current`, accent colour, and weight 600, with no pill or indicator. The top bar accepts at
most three caller-owned 44px actions.

A list route may show its number behind the title with `MobileBarCount` (the slot sits inside the heading; the title is
cut before the number). Without a known number nothing is drawn.
