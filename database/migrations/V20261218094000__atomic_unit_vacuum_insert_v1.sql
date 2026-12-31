-- Atomic_unit only receives inserts. Every bulk-shape RLS check reads the tenant's
-- visible unit set (atomic_unit_visible_parent_set_v1, atomic_unit_page_parent_ids_v1,
-- atomic_unit_edge_parent_ids_v1), which idx_atomic_unit_visible_parent_cover_v1 was built to
-- answer from the index alone. With the default insert scale factor (0.2) the first insert
-- autovacuum waits for ~10k new rows, so the visibility map stays empty and every set reads the heap
-- (measured on Demo 2026-12-18: relallvisible 0 of 8,286 pages, no vacuum since the 12-13 start,
-- 44,809 heap rows and ~100-250 ms per set; 6.3 s of 11.6 s server time in one owner topics read).
ALTER TABLE public.atomic_unit SET (autovacuum_vacuum_insert_scale_factor = 0.01, autovacuum_vacuum_insert_threshold = 1000);
