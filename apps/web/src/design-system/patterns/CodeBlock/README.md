# CodeBlock

Preformatted machine text: JSON, logs, commands, stack traces. `label` names the region for assistive technology and
is required. It scrolls inside itself in both directions, `wrap` breaks long lines, `maxHeight` `sm` 160, `md` 320,
`lg` 560 px. `tone="danger"` for an error text, `action` for a copy `Button` (`size="xs" variant="ghost"`).

Content is never cut: a capped block scrolls. It replaces every hand-built `<pre>` box. Inline code stays `<code>`.
