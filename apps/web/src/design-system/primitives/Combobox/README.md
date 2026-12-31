# Combobox

`Combobox` is the required selector for searchable or high-cardinality option sets. Contact and
company selectors always use this primitive, never `Select` or `DropdownMenu`. Deterministic sets of
roughly ten options or fewer belong in `Select` (UI-002).

The component is controlled in both single and multiple modes. Static sources pass `options`; async
sources pass `loadOptions(query, signal)` plus distinct loading, failure, retry, and empty copy. The
async loader receives an `AbortSignal`, and the component also guards results with a monotonically
increasing request sequence so an older response can never replace newer results. A failed request
is never rendered as an empty result set.

`size` is the shared `xs | sm | md | lg` axis from `_contract.ts`, defaulting to `md`. It resolves
to the same `--sara-control-height-*` ladder as `Button`, `Input` and `Select`, so a combobox placed
in a form row with `size="sm"` controls renders at the same height as its neighbours. `md` and `lg`
are additionally floored at `--sara-density-hit-target` (44px).

All visible copy is caller-owned: accessible trigger and search labels, trigger placeholder, search
placeholder, loading message, empty message, error message, retry label, option labels, and
descriptions. Supply it from the route or feature i18n boundary.

No virtualization is included. Add it only after real measurements demonstrate that ordinary
rendering is a product bottleneck, and preserve the combobox/listbox accessibility relationships when
doing so. The current list uses native scrolling and keeps keyboard navigation with `cmdk`.

`trigger` replaces the field-style trigger with a caller element (for example an icon-only `Button`
wrapped in a `TooltipTrigger`); the primitive injects role, aria and ref, and the list opens at
`--sara-measure-sidebar` width. `sideOffset` (default 4 px) is the gap between trigger and list.
`showSearch` (default true) hides the search field for short lists.

The closed trigger answers the keyboard like a native select, for the field and for a custom `trigger`: an arrow key
opens the list, a character opens it already filtered by that character and the next one continues the word. Space and
Enter open it unfiltered. With `showSearch={false}` only the arrows, Space and Enter open. Each opening starts with a
fresh search (`defaultInputValue`); a controlled `inputValue` stays with its owner. Do not wrap the component for this.

Since 2026-12-25: `id` and `aria-labelledby` reach the element with the combobox role (`Field` works). Options take `leading`
(avatar, icon). Data the caller fetches itself: `optionsLoading` + `loadingMessage` and `shouldFilter={false}`; `loading` still
blocks the whole control. `note` is a quiet line under the options that says when the list is not complete, `debounceMs` delays
`loadOptions`. A single selection stays on one line, the full label is its tooltip; several selections wrap.

The search looks at `label`, `searchText`, a textual `description` and `groupLabel`, never at `value`. An ID or code that should be
found by typing it goes into `searchText`.

`showSelectedDescription` shows the description of the chosen option in the closed field too, for options that may share a name.
