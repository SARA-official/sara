-- Sichtbarkeit der Wissenstabellen ohne Definer-Funktion je Zeile (Planer 30.11.2026, Messung
-- internal notes; Pruefung internal notes).
-- Gleiche Regel wie atomic_unit_visible_v1 und atomic_unit_object_ref_visible_v1: eine Zeile ist fuer sara_app
-- sichtbar genau dann, wenn sie im aktuellen Mandanten liegt und keiner ihrer Bezuege (Subjekt, Bereich, Wert,
-- Quellen, Belege der Einheit; bei Koepfen Subjekt und Bereich; bei Projektionen der Objektbezug) in object_ref
-- geloescht oder no_ai_usage ist. Exakt, weil jeder Bezug per zusammengesetztem FK (tenant_id, ...) NOT DEFERRABLE
-- mit ON DELETE RESTRICT/NO ACTION existiert, die Pflichtbezuege NOT NULL sind und object_ref.no_ai_usage NOT NULL ist.
-- Die gesperrten Bezuege liest eine Definer-Funktion einmal je Anweisung; welche Bezuege eine Einheit hat, liest
-- eine Sicht mit den Rechten ihres Eigentuemers sara_migration_admin, die der Planer inline plant (Indexzugriffe je
-- Zeile statt eines Funktionsaufrufs je Zeile). Direkt gelesen zeigen Sicht und Funktion sara_app die IDs gesperrter
-- Einheiten und gesperrter Bezuege des eigenen Mandanten (auch privater work-capture-Bezuege), keine Inhalte; dieselbe
-- Art Auskunft gibt atomic_unit_visible_set_v1() schon heute fuer sichtbare Einheiten (Pruefung 30.11.2026).
-- Bulk-Zweig: bei app.atomic_unit_visibility_mode = 'bulk' bleibt die Pruefung ueber atomic_unit_visible_set_v1()
-- wie bisher (sechs Policies); ganze Arbeitsbereichs-Lesungen waeren je Zeile 3- bis 5-mal langsamer (gemessen).
-- security_barrier: ohne ihn sah eine nicht LEAKPROOF Funktion im WHERE eines direkten SELECT auf die Sicht alle
-- 70.500 Bezugspaare des Mandanten statt der 98 gesperrten (gemessen).
-- Unveraendert: alle bestehenden Funktionen, alle INSERT- und UPDATE-Policies, die restriktiven Policies
-- sara_chat_note_owner_select, die Kandidaten-Policies, Policy-Namen, Rollen, Befehle, PERMISSIVE, Tabellenrechte.
-- OFFSET 0 in den NOT EXISTS haelt die Pruefung als Indexzugriff je Zeile: ohne OFFSET waehlt der Planer bei
-- mittleren Zeilenzahlen die ganze Sicht als Hash-Menge (gemessen 75 ms statt 20 ms bei 1.066 Koepfen).
-- Rueckbau: zuerst die 10 ALTER POLICY mit den alten USING-Texten, dann DROP VIEW und DROP FUNCTION, nie CASCADE
-- (CASCADE loescht die 8 Policies, die auf die Sicht verweisen).
SET LOCAL lock_timeout = '2s';
SET LOCAL search_path TO 'pg_catalog', 'public', 'pg_temp';

CREATE OR REPLACE FUNCTION public.atomic_unit_blocked_object_ref_set_v1()
 RETURNS TABLE(object_ref_id uuid)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public'
AS $function$
  -- Komplement von (deleted_at IS NULL AND no_ai_usage = FALSE), weil no_ai_usage NOT NULL ist.
  -- Nutzt den Teilindex idx_object_ref_blocked_visibility_v1.
  SELECT object_record.id
  FROM public.object_ref AS object_record
  WHERE object_record.tenant_id = public.app_current_tenant_id()
    AND (object_record.deleted_at IS NOT NULL OR object_record.no_ai_usage)
$function$;

ALTER FUNCTION public.atomic_unit_blocked_object_ref_set_v1() OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.atomic_unit_blocked_object_ref_set_v1() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.atomic_unit_blocked_object_ref_set_v1() TO sara_app;

CREATE VIEW public.atomic_unit_blocked_ref_use_v1 WITH (security_barrier = true) AS
  SELECT ref_use.tenant_id, ref_use.workspace_key, ref_use.unit_id, ref_use.object_ref_id
  FROM (
    SELECT u.tenant_id, u.workspace_key, u.id AS unit_id, unit_ref.object_ref_id FROM public.atomic_unit u
      CROSS JOIN LATERAL (VALUES (u.subject_object_ref_id), (u.primary_scope_object_ref_id), (u.value_object_ref_id)) AS unit_ref(object_ref_id)
    UNION ALL SELECT s.tenant_id, s.workspace_key, s.unit_id, s.source_object_ref_id FROM public.atomic_unit_derivation_source s
    UNION ALL SELECT e.tenant_id, e.workspace_key, e.unit_id, e.evidence_object_ref_id FROM public.atomic_unit_evidence e
  ) AS ref_use
  WHERE ref_use.tenant_id = public.app_current_tenant_id()
    AND (ref_use.object_ref_id IN (SELECT b.object_ref_id FROM public.atomic_unit_blocked_object_ref_set_v1() b)) IS TRUE;

ALTER VIEW public.atomic_unit_blocked_ref_use_v1 OWNER TO sara_migration_admin;
REVOKE ALL ON public.atomic_unit_blocked_ref_use_v1 FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.atomic_unit_blocked_ref_use_v1 TO sara_app;

-- Einheiten-Tabellen
ALTER POLICY sara_app_atomic_unit_select ON public.atomic_unit USING (
  (app_current_tenant_id() = tenant_id)
  AND CASE WHEN (current_setting('app.atomic_unit_visibility_mode'::text, true) = 'bulk'::text)
    THEN ((tenant_id, workspace_key, id) IN (SELECT visible.tenant_id, visible.workspace_key, visible.unit_id FROM public.atomic_unit_visible_set_v1() visible(tenant_id, workspace_key, unit_id)))
    ELSE NOT EXISTS (SELECT 1 FROM public.atomic_unit_blocked_ref_use_v1 blocked
    WHERE blocked.tenant_id = atomic_unit.tenant_id AND blocked.workspace_key = atomic_unit.workspace_key AND blocked.unit_id = atomic_unit.id OFFSET 0) END
);
ALTER POLICY sara_app_atomic_unit_select ON public.atomic_unit_assessment USING (
  (app_current_tenant_id() = tenant_id)
  AND CASE WHEN (current_setting('app.atomic_unit_visibility_mode'::text, true) = 'bulk'::text)
    THEN ((tenant_id, workspace_key, unit_id) IN (SELECT visible.tenant_id, visible.workspace_key, visible.unit_id FROM public.atomic_unit_visible_set_v1() visible(tenant_id, workspace_key, unit_id)))
    ELSE NOT EXISTS (SELECT 1 FROM public.atomic_unit_blocked_ref_use_v1 blocked
    WHERE blocked.tenant_id = atomic_unit_assessment.tenant_id AND blocked.workspace_key = atomic_unit_assessment.workspace_key AND blocked.unit_id = atomic_unit_assessment.unit_id OFFSET 0) END
);
ALTER POLICY sara_app_atomic_unit_select ON public.atomic_unit_transition USING (
  (app_current_tenant_id() = tenant_id)
  AND CASE WHEN (current_setting('app.atomic_unit_visibility_mode'::text, true) = 'bulk'::text)
    THEN ((tenant_id, workspace_key, unit_id) IN (SELECT visible.tenant_id, visible.workspace_key, visible.unit_id FROM public.atomic_unit_visible_set_v1() visible(tenant_id, workspace_key, unit_id)))
    ELSE NOT EXISTS (SELECT 1 FROM public.atomic_unit_blocked_ref_use_v1 blocked
    WHERE blocked.tenant_id = atomic_unit_transition.tenant_id AND blocked.workspace_key = atomic_unit_transition.workspace_key AND blocked.unit_id = atomic_unit_transition.unit_id OFFSET 0) END
);
ALTER POLICY sara_app_atomic_unit_select ON public.atomic_unit_derivation_source USING (
  (app_current_tenant_id() = tenant_id)
  AND CASE WHEN (current_setting('app.atomic_unit_visibility_mode'::text, true) = 'bulk'::text)
    THEN ((tenant_id, workspace_key, unit_id) IN (SELECT visible.tenant_id, visible.workspace_key, visible.unit_id FROM public.atomic_unit_visible_set_v1() visible(tenant_id, workspace_key, unit_id)))
    ELSE NOT EXISTS (SELECT 1 FROM public.atomic_unit_blocked_ref_use_v1 blocked
    WHERE blocked.tenant_id = atomic_unit_derivation_source.tenant_id AND blocked.workspace_key = atomic_unit_derivation_source.workspace_key AND blocked.unit_id = atomic_unit_derivation_source.unit_id OFFSET 0) END
  AND NOT (source_object_ref_id IN (SELECT blocked_ref.object_ref_id FROM public.atomic_unit_blocked_object_ref_set_v1() blocked_ref))
);
ALTER POLICY sara_app_atomic_unit_select ON public.atomic_unit_evidence USING (
  (app_current_tenant_id() = tenant_id)
  AND CASE WHEN (current_setting('app.atomic_unit_visibility_mode'::text, true) = 'bulk'::text)
    THEN ((tenant_id, workspace_key, unit_id) IN (SELECT visible.tenant_id, visible.workspace_key, visible.unit_id FROM public.atomic_unit_visible_set_v1() visible(tenant_id, workspace_key, unit_id)))
    ELSE NOT EXISTS (SELECT 1 FROM public.atomic_unit_blocked_ref_use_v1 blocked
    WHERE blocked.tenant_id = atomic_unit_evidence.tenant_id AND blocked.workspace_key = atomic_unit_evidence.workspace_key AND blocked.unit_id = atomic_unit_evidence.unit_id OFFSET 0) END
  AND NOT (evidence_object_ref_id IN (SELECT blocked_ref.object_ref_id FROM public.atomic_unit_blocked_object_ref_set_v1() blocked_ref))
);
ALTER POLICY sara_app_atomic_unit_select ON public.atomic_unit_head USING (
  (app_current_tenant_id() = tenant_id)
  AND (workspace_key = '00000000-0000-0000-0000-000000000000'::uuid)
  AND NOT (subject_object_ref_id IN (SELECT blocked_ref.object_ref_id FROM public.atomic_unit_blocked_object_ref_set_v1() blocked_ref))
  AND NOT (primary_scope_object_ref_id IN (SELECT blocked_ref.object_ref_id FROM public.atomic_unit_blocked_object_ref_set_v1() blocked_ref))
  AND ((current_unit_id IS NULL) OR CASE WHEN (current_setting('app.atomic_unit_visibility_mode'::text, true) = 'bulk'::text)
    THEN ((tenant_id, workspace_key, current_unit_id) IN (SELECT visible.tenant_id, visible.workspace_key, visible.unit_id FROM public.atomic_unit_visible_set_v1() visible(tenant_id, workspace_key, unit_id)))
    ELSE NOT EXISTS (SELECT 1 FROM public.atomic_unit_blocked_ref_use_v1 blocked
    WHERE blocked.tenant_id = atomic_unit_head.tenant_id AND blocked.workspace_key = atomic_unit_head.workspace_key AND blocked.unit_id = atomic_unit_head.current_unit_id OFFSET 0) END)
);
ALTER POLICY atomic_unit_object_link_read ON public.atomic_unit_object_link USING (
  (app_current_tenant_id() = tenant_id)
  AND app_can_access_tenant(tenant_id)
  AND NOT EXISTS (SELECT 1 FROM public.atomic_unit_blocked_ref_use_v1 blocked
    WHERE blocked.tenant_id = atomic_unit_object_link.tenant_id AND blocked.workspace_key = atomic_unit_object_link.workspace_key AND blocked.unit_id = atomic_unit_object_link.unit_id OFFSET 0)
  AND ((object_ref_id IS NULL) OR (EXISTS (SELECT 1 FROM object_ref target_ref
    WHERE target_ref.tenant_id = atomic_unit_object_link.tenant_id
      AND target_ref.id = atomic_unit_object_link.object_ref_id
      AND target_ref.no_ai_usage = false)))
);

-- Projektions-Tabellen
ALTER POLICY sara_app_object_projection_head_select ON public.object_projection_head USING (
  (app_current_tenant_id() = tenant_id)
  AND NOT (object_ref_id IN (SELECT blocked_ref.object_ref_id FROM public.atomic_unit_blocked_object_ref_set_v1() blocked_ref))
  AND ((current_projection_id IS NULL) OR object_projection_visible_flat_v1(tenant_id, workspace_key, current_projection_id))
);
ALTER POLICY sara_app_object_projection_transition_select ON public.object_projection_transition USING (
  (app_current_tenant_id() = tenant_id)
  AND NOT (object_ref_id IN (SELECT blocked_ref.object_ref_id FROM public.atomic_unit_blocked_object_ref_set_v1() blocked_ref))
);
ALTER POLICY sara_app_object_projection_unit_select ON public.object_projection_unit USING (
  ((tenant_id, workspace_key, projection_id) IN (SELECT visible_projection.tenant_id, visible_projection.workspace_key, visible_projection.projection_id
     FROM object_projection_visible_set_v1() visible_projection(tenant_id, workspace_key, projection_id)))
  AND (app_current_tenant_id() = tenant_id)
  AND NOT EXISTS (SELECT 1 FROM public.atomic_unit_blocked_ref_use_v1 blocked
    WHERE blocked.tenant_id = object_projection_unit.tenant_id AND blocked.workspace_key = object_projection_unit.workspace_key AND blocked.unit_id = object_projection_unit.unit_id OFFSET 0)
);
