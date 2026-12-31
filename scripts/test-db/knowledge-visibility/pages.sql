-- Same connection, same keyset boundary, fresh transactions and changing principals.
select pg_backend_pid() as backend, '00000000-0000-0000-0000-000000000000' as cursor_id \gset
prepare read_page(uuid,uuid,int,int) as
with visible as materialized (select id from public.atomic_unit where id > $1 and id=$2)
select 1/((pg_backend_pid()=$4 and (select count(*) from visible)=$3
  and (select count(*) from public.atomic_unit_page_parent_ids_v1() where unit_id=$2)=$3
  and (select count(*) from public.atomic_unit_edge_parent_ids_v1() where unit_id=$2)=$3
  and (select count(*) from public.atomic_unit_assessment where unit_id=$2)=$3
  and (select count(*) from public.atomic_unit_derivation_source where unit_id=$2)=5*$3
  and (select count(*) from public.atomic_unit_evidence where unit_id=$2)=4*$3)::int);
\set actor :colleague
\set expected 1
\ir snapshot.sql
update public.atomic_unit set label_key='sara.chat_note' where id=:'shared';
\set expected 0
\ir snapshot.sql
\set actor :owner
\set expected 1
\ir snapshot.sql
update public.atomic_unit set label_key='s7.shared' where id=:'shared';
\set actor :colleague
\ir snapshot.sql
deallocate read_page;
