/**
 * Migration: Create Chat Feature Tables
 *
 * This migration creates the database schema for the Chat feature,
 * which includes threads (conversations) and messages with support for:
 * - Multi-context conversations (person, company, project, task)
 * - AI mode selection (brainstorm, research, structure, fact_check)
 * - Agent thoughts/reasoning tracking
 * - Prompt snippets usage tracking
 * - Source citation tracking (for RAG)
 *
 * Created: 2026-02-02
 */

export const up = `
-- ============================================================
-- Chat Threads Table
-- ============================================================

CREATE TABLE IF NOT EXISTS chat_threads (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,

    -- HARD Context (User explicitly selected this or navigated from it)
    -- 'none' = Freestyle Chat
    context_type TEXT CHECK (context_type IN ('none', 'inbox', 'task', 'contact', 'project', 'company')),
    context_id UUID,

    -- SOFT Context (AI detected these in Freestyle mode)
    -- JSON Array: [{ id: 'uuid', type: 'contact', name: 'Steve' }]
    detected_entities JSONB DEFAULT '[]'::jsonb,

    -- State & Identity
    hat_id UUID REFERENCES hats(id) ON DELETE SET NULL,      -- Tracks the Role active during creation
    current_mode TEXT DEFAULT 'standard', -- 'brainstorm', 'research', 'structure', 'fact_check'

    title TEXT, -- Auto-generated summary
    is_archived BOOLEAN DEFAULT FALSE,

    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Indexes for chat_threads
CREATE INDEX IF NOT EXISTS idx_chat_threads_lookup ON chat_threads(tenant_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_chat_threads_context ON chat_threads(tenant_id, context_type, context_id);
CREATE INDEX IF NOT EXISTS idx_chat_threads_hat_id ON chat_threads(hat_id);
CREATE INDEX IF NOT EXISTS idx_chat_threads_archived ON chat_threads(tenant_id, is_archived) WHERE is_archived = FALSE;

-- ============================================================
-- Chat Messages Table
-- ============================================================

CREATE TABLE IF NOT EXISTS chat_messages (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    thread_id UUID NOT NULL REFERENCES chat_threads(id) ON DELETE CASCADE,

    role TEXT CHECK (role IN ('user', 'assistant', 'system')),
    content TEXT,           -- The visible message
    reasoning_content TEXT, -- The hidden "Chain of Thought"

    -- Metadata for UI reconstruction
    used_snippets JSONB,    -- e.g., ["step_by_step", "summarize"]
    sources JSONB,          -- citations if RAG was used

    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Indexes for chat_messages
CREATE INDEX IF NOT EXISTS idx_chat_messages_thread_id ON chat_messages(thread_id, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_chat_messages_role ON chat_messages(thread_id, role);

-- ============================================================
-- Trigger for updated_at on chat_threads
-- ============================================================

CREATE OR REPLACE FUNCTION update_chat_threads_updated_at()
RETURNS TRIGGER AS $$
BEGIN
    NEW.updated_at = NOW();
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trigger_update_chat_threads_updated_at ON chat_threads;
CREATE TRIGGER trigger_update_chat_threads_updated_at
    BEFORE UPDATE ON chat_threads
    FOR EACH ROW
    EXECUTE FUNCTION update_chat_threads_updated_at();
`

export const down = `
-- Drop trigger
DROP TRIGGER IF EXISTS trigger_update_chat_threads_updated_at ON chat_threads;
DROP FUNCTION IF EXISTS update_chat_threads_updated_at();

-- Drop indexes
DROP INDEX IF EXISTS idx_chat_messages_role;
DROP INDEX IF EXISTS idx_chat_messages_thread_id;
DROP INDEX IF EXISTS idx_chat_threads_archived;
DROP INDEX IF EXISTS idx_chat_threads_hat_id;
DROP INDEX IF EXISTS idx_chat_threads_context;
DROP INDEX IF EXISTS idx_chat_threads_lookup;

-- Drop tables (messages will be cascade deleted via thread_id)
DROP TABLE IF EXISTS chat_messages;
DROP TABLE IF EXISTS chat_threads;
`
