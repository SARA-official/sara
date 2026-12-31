# apps/web/src/components/tasks

This README was regenerated from the current repository files on 2026-08-13. It is based on tracked source, manifests, configuration, migrations, and assets in this folder, not on older README text.

## Purpose

What is left of the pre-redesign task components after 6B. The `/tasks` surface lives in
`apps/web/src/features/tasks`; `TaskCard`, `TaskDetailDialog`, `TaskBoardManagerDialog` and the
barrel were deleted with the legacy board in the same merge.

Both remaining files are kept for one named consumer each, and neither is part of the rebuilt route.

## Subfolders

- None.

## Files

- `CreateTaskDialog.tsx` - Create-task dialog. Kept for `@/components/initiatives/HatInitiativeDetailPage`, which is not a redesigned surface. Exports/symbols: `CreateTaskDialog`.
- `TaskBoardCombobox.tsx` - Board picker. Kept because `CreateTaskDialog` imports it. Exports/symbols: `NO_TASK_BOARD_VALUE`, `TaskBoardCombobox`.

## Functions And Exports

- `CreateTaskDialog.tsx`: `CreateTaskDialog`
- `TaskBoardCombobox.tsx`: `NO_TASK_BOARD_VALUE`, `TaskBoardCombobox`
