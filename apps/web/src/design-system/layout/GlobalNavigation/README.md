# GlobalNavigation

The Calm Amber desktop sidebar renders five fixed areas and a route-owned Recents or Boards list. It
does not render the 21-module catalogue as rows. `activeModule` is resolved through the frozen D-14
mapping, while `visibleAreas` is a caller-owned UX visibility subset and is never authorization.

All links and buttons are individually tabbable. Dense desktop area links are non-overlapping 30px
rows with 1px between them (31px centre-to-centre), exceeding WCAG 2.5.8 AA's 24px target minimum.
They intentionally do not inherit the 44px target used by mobile tabs, TopHeader controls, sheets,
workspace controls, and other non-dense actions. Workspace switching and hat context remain
distinct props, and truncated workspace/context labels retain their full accessible name through
`aria-label` and `title`.

`RoleSwitcher` is the role ("hat") control the shell passes as `hatContext`: a trigger (tile, name,
chevrons) that opens a searchable menu. Its row is as high as the command bar and the window top bar
of a list page (`--sara-measure-command-bar`) and centres the trigger, so the sidebar's head and the
bar to its right share one centre line. On the collapsed rail the same trigger shows its tile
alone at the same height, so no row below it moves when the sidebar is toggled. Load errors and the
empty state are reported inside the menu for the same reason. The footer is one row — the reader's
name, with their picture when one is set — and leads to the profile and so into Settings.
