# apps/web/src/app/tasks

This README was regenerated from the current repository files on 2026-08-13. It is based on tracked source, manifests, configuration, migrations, and assets in this folder, not on older README text.

## Purpose

Next.js page route segment for `/tasks`. The route is thin: authentication, a Suspense boundary for
`useSearchParams`, and `TasksScreen` from `@/features/tasks`. Every narrowing — lens, view, filters,
sort, page, and the open task — lives in the query string, so `/tasks` is the canonical owner and
the two nested segments are redirects into it.

## Subfolders

- `[id]/` - Redirects `/tasks/<id>` to `/tasks?task=<id>`. Contains 1 file, 0 subfolders.
- `new/` - Redirects `/tasks/new` to `/tasks`. Contains 1 file, 0 subfolders.

## Files

- `page.tsx` - Next.js page component for route `/tasks`. Exports/symbols: `TasksPage`.

## Functions And Exports

- `page.tsx`: `TasksPage`
- `[id]/page.tsx`: `TaskLegacyDetailRoute`
- `new/page.tsx`: `TaskLegacyNewRoute`
