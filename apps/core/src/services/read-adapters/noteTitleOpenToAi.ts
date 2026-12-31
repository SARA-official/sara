import { sql } from 'kysely'

// Shared by the note and activity readers. Both scope n to live notes of this tenant first.
// A title needs a readable backing asset and version when present. Archived metadata may have neither.
export const noteTitleOpenToAi = sql<boolean>`((n.current_asset_id IS NULL AND n.current_asset_version_id IS NULL) OR EXISTS (
  SELECT 1 FROM public.assets a
  LEFT JOIN public.asset_versions v ON v.id = n.current_asset_version_id AND v.asset_id = a.id AND v.deleted_at IS NULL
  WHERE a.id = n.current_asset_id AND a.tenant_id = n.tenant_id
    AND a.deleted_at IS NULL AND a.status <> 'deleted' AND a.no_ai_usage = FALSE
    AND (n.current_asset_version_id IS NULL OR v.id IS NOT NULL)
))`
