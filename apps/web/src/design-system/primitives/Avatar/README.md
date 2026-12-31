# Avatar

Provide `name` for initials and the default accessible label, or a localized `label` when no name is
available. Set `decorative` when adjacent text already names the person. Image failures fall back to
initials; a nameless avatar falls back to a neutral semantic person icon rather than a broken image.

D-10 leaves commercial-use review of the existing agent portraits to the maintainer. This primitive
only accepts a caller-provided image URL and does not discover or wire repository photos. It never
generates colors from a name hash.

Sizes: `2xs` (20 px, inline beside a label, for example `Button leadingAvatar`), `compact` (22 px, no frame: the portrait beside a field in a docked bar, such as the Composer's SARA bar), `chat` (26 px, chat message author; a conversation that grows with the screen sets
`--sara-avatar-chat-size`), `xs` 28, `sm` 32, `md` (default), `lg`, `disc` (48 px, SARA in the floating phone footer), `stage` (56 px, no
frame: SARA at the centre of the chat waiting stage, which draws its own ring; a scene that grows with the
screen sets `--sara-avatar-stage-size`).

Since 2026-12-25: `xl` (64 px, profile header), `shape="square"` for companies, `initials` when the backend knows them better than the
name, `loading="lazy"` for lists of hundreds (initials until the picture is decoded, a 1 px answer counts as no picture).

Since 2026-12-29: the picture fills the whole circle in every size. The hairline lies over its edge (`::after`, translucent) instead of
being a border that took 2 px from the picture; `--avatar-line` is its colour, `compact`, `stage` and `ghost` have none.
