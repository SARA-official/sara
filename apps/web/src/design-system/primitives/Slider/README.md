# Slider

Single or range slider (Radix inside, tokens only). Pass `thumbLabel` (or `thumbLabels` for a range)
so each thumb has an accessible name. The visible thumb is small, its pointer target is the density
hit target (44 px). Disabled is faded and dashed. Fill, track and thumb use theme tokens, so every
preset and density works. Value text is the consumer's job: show it next to the slider.

Legacy `components/ui/slider` re-exports this one with the same props.
