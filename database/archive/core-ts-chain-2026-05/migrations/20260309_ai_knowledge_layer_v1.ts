import { Kysely, sql } from 'kysely'
import { Database } from '../config/database'

export async function up(db: Kysely<Database>): Promise<void> {
  await sql`
    create table if not exists ai_knowledge_record (
      id uuid primary key,
      tenant_id uuid not null,
      record_type text not null,
      generation_mode text not null check (generation_mode in ('auto', 'signal_gated', 'manual', 'curated')),
      primary_entity_type text null,
      primary_entity_id text null,
      title text null,
      summary_short text null,
      summary_long text null,
      status_text text null,
      facts_json jsonb not null default '[]'::jsonb,
      decisions_json jsonb not null default '[]'::jsonb,
      action_items_json jsonb not null default '[]'::jsonb,
      risks_json jsonb not null default '[]'::jsonb,
      opportunities_json jsonb not null default '[]'::jsonb,
      entity_refs_json jsonb not null default '[]'::jsonb,
      metadata_json jsonb not null default '{}'::jsonb,
      time_range_start timestamptz null,
      time_range_end timestamptz null,
      language text null,
      signal_strength numeric(8,2) null,
      confidence_score numeric(8,2) null,
      freshness_score numeric(8,2) null,
      importance_score numeric(8,2) null,
      source_count integer not null default 0,
      source_hash text null,
      generation_model_provider text null,
      generation_model_name text null,
      generation_model_version text null,
      generation_prompt_version text null,
      supersedes_record_id uuid null references ai_knowledge_record(id) on delete set null,
      is_current boolean not null default true,
      refresh_after timestamptz null,
      stale_after timestamptz null,
      invalidated_at timestamptz null,
      generated_at timestamptz not null default now(),
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now()
    )
  `.execute(db)

  await sql`
    create table if not exists ai_knowledge_link (
      id uuid primary key,
      tenant_id uuid not null,
      knowledge_record_id uuid not null references ai_knowledge_record(id) on delete cascade,
      entity_type text not null,
      entity_id text not null,
      relation_type text not null check (relation_type in ('primary_scope', 'supporting_scope', 'related_entity', 'inferred_association', 'retrieval_anchor')),
      confidence_score numeric(8,2) null,
      is_primary boolean not null default false,
      metadata_json jsonb not null default '{}'::jsonb,
      created_at timestamptz not null default now()
    )
  `.execute(db)

  await sql`
    create table if not exists ai_knowledge_evidence (
      id uuid primary key,
      tenant_id uuid not null,
      knowledge_record_id uuid not null references ai_knowledge_record(id) on delete cascade,
      source_entity_type text not null,
      source_entity_id text not null,
      evidence_role text not null check (evidence_role in ('primary', 'supporting', 'contextual')),
      signal_score numeric(8,2) null,
      snippet_preview text null,
      source_hash text null,
      metadata_json jsonb not null default '{}'::jsonb,
      created_at timestamptz not null default now()
    )
  `.execute(db)

  await sql`
    create table if not exists ai_knowledge_embedding (
      id uuid primary key,
      tenant_id uuid not null,
      knowledge_record_id uuid not null references ai_knowledge_record(id) on delete cascade,
      chunk_index integer not null default 0,
      embedding_purpose text not null check (embedding_purpose in ('retrieval', 'clustering', 'dedupe')),
      text_projection text not null,
      text_projection_hash text not null,
      language text null,
      embedding_provider text not null,
      embedding_model text not null,
      embedding_dim integer not null,
      embedding vector(1536) not null,
      is_current boolean not null default true,
      generated_at timestamptz not null default now(),
      created_at timestamptz not null default now()
    )
  `.execute(db)

  await sql`
    create table if not exists ai_retrieval_trace (
      id uuid primary key,
      tenant_id uuid not null,
      consumer_type text not null check (consumer_type in ('chat', 'ai_employee', 'semantic_search', 'workflow', 'builder_preview')),
      consumer_id text null,
      query_text text null,
      query_hash text not null,
      scope_json jsonb not null default '{}'::jsonb,
      metadata_filters_json jsonb not null default '{}'::jsonb,
      lexical_results_json jsonb not null default '[]'::jsonb,
      vector_results_json jsonb not null default '[]'::jsonb,
      fused_results_json jsonb not null default '[]'::jsonb,
      selected_knowledge_record_ids jsonb not null default '[]'::jsonb,
      selected_evidence_json jsonb not null default '[]'::jsonb,
      token_estimate integer null,
      created_at timestamptz not null default now()
    )
  `.execute(db)

  await sql`
    create index if not exists idx_ai_knowledge_record_tenant_current
    on ai_knowledge_record (tenant_id, is_current, generated_at desc)
  `.execute(db)

  await sql`
    create index if not exists idx_ai_knowledge_record_tenant_entity
    on ai_knowledge_record (tenant_id, primary_entity_type, primary_entity_id)
  `.execute(db)

  await sql`
    create index if not exists idx_ai_knowledge_record_tenant_record_type
    on ai_knowledge_record (tenant_id, record_type, is_current)
  `.execute(db)

  await sql`
    create unique index if not exists idx_ai_knowledge_record_current_source_hash
    on ai_knowledge_record (
      tenant_id,
      coalesce(primary_entity_type, ''),
      coalesce(primary_entity_id, ''),
      record_type,
      coalesce(source_hash, ''),
      coalesce(generation_prompt_version, '')
    )
    where is_current = true
  `.execute(db)

  await sql`
    create index if not exists idx_ai_knowledge_record_search_gin
    on ai_knowledge_record
    using gin (
      to_tsvector(
        'simple',
        coalesce(title, '') || ' ' || coalesce(summary_short, '') || ' ' || coalesce(summary_long, '')
      )
    )
  `.execute(db)

  await sql`
    create index if not exists idx_ai_knowledge_link_tenant_entity
    on ai_knowledge_link (tenant_id, entity_type, entity_id)
  `.execute(db)

  await sql`
    create index if not exists idx_ai_knowledge_link_tenant_record
    on ai_knowledge_link (tenant_id, knowledge_record_id)
  `.execute(db)

  await sql`
    create index if not exists idx_ai_knowledge_evidence_tenant_source
    on ai_knowledge_evidence (tenant_id, source_entity_type, source_entity_id)
  `.execute(db)

  await sql`
    create index if not exists idx_ai_knowledge_evidence_tenant_record
    on ai_knowledge_evidence (tenant_id, knowledge_record_id)
  `.execute(db)

  await sql`
    create index if not exists idx_ai_knowledge_embedding_tenant_record
    on ai_knowledge_embedding (tenant_id, knowledge_record_id, is_current)
  `.execute(db)

  await sql`
    create index if not exists idx_ai_knowledge_embedding_hash
    on ai_knowledge_embedding (tenant_id, text_projection_hash, embedding_model)
  `.execute(db)

  await sql`
    create index if not exists idx_ai_knowledge_embedding_ivfflat
    on ai_knowledge_embedding
    using ivfflat (embedding vector_cosine_ops)
  `.execute(db)

  await sql`
    create index if not exists idx_ai_retrieval_trace_tenant_created
    on ai_retrieval_trace (tenant_id, created_at desc)
  `.execute(db)
}

export async function down(db: Kysely<Database>): Promise<void> {
  await sql`drop index if exists idx_ai_retrieval_trace_tenant_created`.execute(db)
  await sql`drop index if exists idx_ai_knowledge_embedding_ivfflat`.execute(db)
  await sql`drop index if exists idx_ai_knowledge_embedding_hash`.execute(db)
  await sql`drop index if exists idx_ai_knowledge_embedding_tenant_record`.execute(db)
  await sql`drop index if exists idx_ai_knowledge_evidence_tenant_record`.execute(db)
  await sql`drop index if exists idx_ai_knowledge_evidence_tenant_source`.execute(db)
  await sql`drop index if exists idx_ai_knowledge_link_tenant_record`.execute(db)
  await sql`drop index if exists idx_ai_knowledge_link_tenant_entity`.execute(db)
  await sql`drop index if exists idx_ai_knowledge_record_search_gin`.execute(db)
  await sql`drop index if exists idx_ai_knowledge_record_current_source_hash`.execute(db)
  await sql`drop index if exists idx_ai_knowledge_record_tenant_record_type`.execute(db)
  await sql`drop index if exists idx_ai_knowledge_record_tenant_entity`.execute(db)
  await sql`drop index if exists idx_ai_knowledge_record_tenant_current`.execute(db)
  await sql`drop table if exists ai_retrieval_trace`.execute(db)
  await sql`drop table if exists ai_knowledge_embedding`.execute(db)
  await sql`drop table if exists ai_knowledge_evidence`.execute(db)
  await sql`drop table if exists ai_knowledge_link`.execute(db)
  await sql`drop table if exists ai_knowledge_record`.execute(db)
}
