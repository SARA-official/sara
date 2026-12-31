# Separator

Separators are decorative by default and therefore expose `role="none"`. Set `decorative={false}`
only when the separator communicates a genuine region boundary. Orientation changes geometry and
the corresponding semantic attribute; horizontal separators use native `hr` semantics and vertical
separators use `role="separator"` with explicit orientation. All visual values come from SARA
tokens. The repository does
not currently own the optional Radix Separator package, so this bounded primitive implements the
same native separator contract without adding or changing dependencies.
