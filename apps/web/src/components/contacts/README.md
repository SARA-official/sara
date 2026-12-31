# apps/web/src/components/contacts

What is left of the legacy contacts UI. The contacts surface itself lives in
`apps/web/src/features/contacts`; the old page, detail, dialogs and panels were removed once
nothing mounted them any more (September 2026).

## Files

- `ContactCombobox.tsx` - contact picker used by the task dialog. Exports `ContactCombobox`.
- `RemoteContactCombobox.tsx` - server-searched contact picker used by the company people list. Exports `RemoteContactCombobox`.
- `contactDisplayLabels.ts` - display label for a contact in pickers. Exports `contactDisplayLabel`.
