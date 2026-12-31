# apps/web/src/app/hats/[id]

## Purpose

Canonical Next.js App Router segment for Hat detail routes under `/hats/[id]`.

## Route ownership

- `page.tsx` owns `/hats/[id]`.
- `initiatives/page.tsx` owns `/hats/[id]/initiatives`.
- `initiatives/[initiativeId]/page.tsx` owns
  `/hats/[id]/initiatives/[initiativeId]`.
- `snippets/page.tsx` owns `/hats/[id]/snippets`.

All descendants use the same `[id]` slug name. Next.js treats sibling dynamic directory names as
the same URL position, so a second owner such as `[hatId]` must not be introduced here.
