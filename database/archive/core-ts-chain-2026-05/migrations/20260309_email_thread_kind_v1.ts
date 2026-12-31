import { Kysely, sql } from 'kysely'
import { Database } from '../config/database'

export async function up(db: Kysely<Database>): Promise<void> {
  await sql`
    alter table email_thread
    add column if not exists thread_kind text
  `.execute(db)

  await sql`
    update email_thread
    set thread_kind = case
      when coalesce(message_count, 0) > 1 then 'multi_message'
      else 'single_message'
    end
    where thread_kind is null
       or thread_kind not in ('single_message', 'multi_message')
  `.execute(db)

  await sql`
    alter table email_thread
    alter column thread_kind set default 'single_message'
  `.execute(db)

  await sql`
    alter table email_thread
    alter column thread_kind set not null
  `.execute(db)

  await sql`
    do $$
    begin
      if not exists (
        select 1
        from pg_constraint
        where conname = 'email_thread_thread_kind_check'
      ) then
        alter table email_thread
        add constraint email_thread_thread_kind_check
        check (thread_kind in ('single_message', 'multi_message'));
      end if;
    end
    $$;
  `.execute(db)

  await sql`
    create index if not exists idx_email_thread_tenant_kind_last_message
    on email_thread (tenant_id, thread_kind, last_message_at desc)
    where deleted_at is null
  `.execute(db)
}

export async function down(db: Kysely<Database>): Promise<void> {
  await sql`
    drop index if exists idx_email_thread_tenant_kind_last_message
  `.execute(db)

  await sql`
    alter table email_thread
    drop constraint if exists email_thread_thread_kind_check
  `.execute(db)

  await sql`
    alter table email_thread
    drop column if exists thread_kind
  `.execute(db)
}
