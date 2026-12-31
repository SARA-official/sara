# components/ui (legacy, almost gone)

The one UI system is `@/design-system`. Nobody imports from here in new code. The files left are only held by two parts without a
route: `components/layout/WorkspaceSwitcher.tsx` (combobox, with button, command, dialog and popover behind it) and
`components/mobile/IdentityBar.tsx` (avatar, skeleton). When these two are gone or converted, delete this folder.
Replacements: `design-system/catalog.ts` (`LEGACY`).
