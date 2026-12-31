# Command

`Command` is the keyboard-first, `cmdk`-based action finder. Compose it from `CommandInput`,
`CommandList`, `CommandGroup`, `CommandItem`, `CommandEmpty`, `CommandSeparator`, and
`CommandShortcut`. `CommandDialog` adds the accepted design-system dialog boundary.

The default global binding is `Alt+Shift+K`. It avoids browser-reserved `Ctrl`/`Cmd` bindings and
common single-key screen-reader commands. Consumers may supply another `CommandShortcutBinding`, but
must review it against browser, operating-system, and assistive-technology shortcuts. Always print
the keyboard vocabulary through `keyboardHelp`; shortcut discovery must not depend on memory or a
tooltip.

Pass `resultCount` together with `resultCountLabel` to announce filtered result counts through a
polite live region. Every other visible string—title, description, input placeholder, empty state,
group headings, item labels, shortcuts, close label, and keyboard help—comes from the caller's i18n
boundary. The required `label` names the command input in the accessibility tree and also comes from
that boundary. The primitive does not own product copy.

`CommandDialog` is controlled. Its shortcut opens the dialog, while Radix Dialog retains Escape,
focus containment, and focus restoration behavior. Result activation remains owned by each
`CommandItem` consumer.

`appearance="bare"` draws no frame, shadow or ground: for a flush popover, a sheet or a drawer that is the panel already.
