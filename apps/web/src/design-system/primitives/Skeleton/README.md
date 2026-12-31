# Skeleton

Skeletons are decorative placeholders, never the only loading announcement. Put them inside a named
`aria-busy` region with localized status text. Choose the closest frozen size and use a consumer
class to match the final content dimensions so loading does not cause layout jumps.

The shimmer uses `--sara-motion-spinner` and stops while preserving the placeholder under both the
OS reduced-motion preference and SARA's explicit reduced-motion mode.
