# Alert

Inline, persistent message in the same family as Toast. Tones: `neutral`, `info`, `success`,
`warning`, `danger`, coloured only through `--sara-color-status-*` tokens, so every theme preset and
density works. Parts: `Alert` (also takes `title`, `description`, `icon`), `AlertTitle`,
`AlertDescription`.

- `tone="amber"`: soft amber notice. The tint, text and icon tokens of the amber chips (`--sara-color-status-warning-*`),
  no visible frame (transparent border keeps the box size). Use it for a calm hint; `warning` stays for a real warning.
- `density="compact"`: one-line notice. Padding `space-2` block / `space-3` inline (default `space-4`), text
  and any trailing action in one centred flex row. Give it a single content child; stacked title + description belong to the default density.
- The icon stands on the middle of the box while the content is one line (also beside a `sm` button), and on the first line as soon
  as there are more. Both densities, nothing to set.
- Role: `danger` and `warning` render `role="alert"`, the others `role="status"`. Pass `role` to override.
- Tone is never the only cue: give the alert an `icon` (SaraIcon name) and text.
- An svg child (legacy usage) is positioned in the icon slot the same way as the `icon` prop.
- Copy comes from the consumer. Not dismissible; use Toast for transient messages.

Legacy `components/ui/alert` maps `default` to `info` and `destructive` to `danger` and keeps
`role="alert"` so behaviour is unchanged.
