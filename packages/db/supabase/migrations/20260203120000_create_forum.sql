-- ============================================================================
-- SARA Forum / Discussion Module
-- Migration: 20260203120000_create_forum.sql
-- Description: Create tables for forum threads, posts, and reactions
-- ============================================================================

-- Enable UUID extension if not already enabled
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";

-- ============================================================================
-- Forum Categories (optional, for future organization)
-- ============================================================================
CREATE TABLE IF NOT EXISTS forum_category (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    description TEXT,
    icon TEXT,
    color TEXT,
    sort_order INTEGER DEFAULT 0,
    thread_count INTEGER DEFAULT 0,
    is_public BOOLEAN DEFAULT TRUE,
    metadata JSONB DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    -- Ensure unique category names per tenant
    CONSTRAINT forum_category_unique_name UNIQUE(tenant_id, name)
);

COMMENT ON TABLE forum_category IS 'Forum categories for organizing discussions';
COMMENT ON COLUMN forum_category.tenant_id IS 'Multi-tenant isolation';
COMMENT ON COLUMN forum_category.name IS 'Category name (unique per tenant)';
COMMENT ON COLUMN forum_category.sort_order IS 'Display order for categories';
COMMENT ON COLUMN forum_category.thread_count IS 'Denormalized count of threads';

-- ============================================================================
-- Forum Threads (topics/discussions)
-- ============================================================================
CREATE TABLE IF NOT EXISTS forum_thread (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
    scope_type TEXT NOT NULL CHECK (scope_type IN ('global', 'project', 'company', 'contact', 'task')),
    scope_id UUID,  -- NULL for global threads, otherwise references entity ID
    category_id UUID REFERENCES forum_category(id) ON DELETE SET NULL,
    author_id UUID NOT NULL,
    author_type TEXT NOT NULL CHECK (author_type IN ('user', 'agent')),
    title TEXT NOT NULL,
    content TEXT NOT NULL,
    tags TEXT[],
    view_count INTEGER DEFAULT 0,
    reply_count INTEGER DEFAULT 0,
    like_count INTEGER DEFAULT 0,
    is_pinned BOOLEAN DEFAULT FALSE,
    is_locked BOOLEAN DEFAULT FALSE,
    status TEXT DEFAULT 'active' CHECK (status IN ('active', 'archived', 'deleted')),
    metadata JSONB DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    last_activity_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    -- Ensure global threads don't have a scope_id
    CONSTRAINT forum_thread_global_scope CHECK (
        (scope_type = 'global' AND scope_id IS NULL) OR
        (scope_type != 'global' AND scope_id IS NOT NULL)
    )
);

COMMENT ON TABLE forum_thread IS 'Forum discussion threads';
COMMENT ON COLUMN forum_thread.scope_type IS 'Entity scope: global, project, company, contact, or task';
COMMENT ON COLUMN forum_thread.scope_id IS 'ID of scoped entity (NULL for global)';
COMMENT ON COLUMN forum_thread.author_id IS 'ID of author (user or agent)';
COMMENT ON COLUMN forum_thread.author_type IS 'Type of author: user or agent';
COMMENT ON COLUMN forum_thread.tags IS 'Array of tags for filtering';
COMMENT ON COLUMN forum_thread.is_pinned IS 'Whether thread is pinned to top';
COMMENT ON COLUMN forum_thread.is_locked IS 'Whether thread is locked for new replies';
COMMENT ON COLUMN forum_thread.last_activity_at IS 'Timestamp of last activity (for sorting)';

-- ============================================================================
-- Forum Posts (replies/comments)
-- ============================================================================
CREATE TABLE IF NOT EXISTS forum_post (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
    thread_id UUID NOT NULL REFERENCES forum_thread(id) ON DELETE CASCADE,
    parent_id UUID REFERENCES forum_post(id) ON DELETE CASCADE,
    author_id UUID NOT NULL,
    author_type TEXT NOT NULL CHECK (author_type IN ('user', 'agent')),
    content TEXT NOT NULL,
    like_count INTEGER DEFAULT 0,
    is_deleted BOOLEAN DEFAULT FALSE,
    metadata JSONB DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    -- Prevent circular references in nested replies
    CONSTRAINT forum_post_no_self_reference CHECK (id != parent_id)
);

COMMENT ON TABLE forum_post IS 'Forum posts (replies to threads)';
COMMENT ON COLUMN forum_post.thread_id IS 'Thread this post belongs to';
COMMENT ON COLUMN forum_post.parent_id IS 'Parent post for nested replies (NULL for top-level)';
COMMENT ON COLUMN forum_post.is_deleted IS 'Soft delete flag';

-- ============================================================================
-- Forum Reactions (emoji reactions)
-- ============================================================================
CREATE TABLE IF NOT EXISTS forum_reaction (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
    user_id UUID NOT NULL,
    target_type TEXT NOT NULL CHECK (target_type IN ('thread', 'post')),
    target_id UUID NOT NULL,
    emoji TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    -- One reaction per user per target (toggle behavior)
    CONSTRAINT forum_reaction_unique UNIQUE(tenant_id, user_id, target_type, target_id, emoji)
);

COMMENT ON TABLE forum_reaction IS 'Emoji reactions on threads and posts';
COMMENT ON COLUMN forum_reaction.target_type IS 'Type of target: thread or post';
COMMENT ON COLUMN forum_reaction.target_id IS 'ID of target thread or post';
COMMENT ON COLUMN forum_reaction.emoji IS 'Emoji reaction (👍, ❤️, 🎉, etc.)';

-- ============================================================================
-- INDEXES
-- ============================================================================

-- Forum Category indexes
CREATE INDEX IF NOT EXISTS idx_forum_category_tenant ON forum_category(tenant_id);
CREATE INDEX IF NOT EXISTS idx_forum_category_sort_order ON forum_category(sort_order);

-- Forum Thread indexes
CREATE INDEX IF NOT EXISTS idx_forum_thread_tenant ON forum_thread(tenant_id);
CREATE INDEX IF NOT EXISTS idx_forum_thread_scope ON forum_thread(scope_type, scope_id);
CREATE INDEX IF NOT EXISTS idx_forum_thread_category ON forum_thread(category_id);
CREATE INDEX IF NOT EXISTS idx_forum_thread_author ON forum_thread(author_id);
CREATE INDEX IF NOT EXISTS idx_forum_thread_activity ON forum_thread(last_activity_at DESC NULLS LAST);
CREATE INDEX IF NOT EXISTS idx_forum_thread_status ON forum_thread(status);
CREATE INDEX IF NOT EXISTS idx_forum_thread_tags ON forum_thread USING GIN(tags);
CREATE INDEX IF NOT EXISTS idx_forum_thread_pinned ON forum_thread(is_pinned, last_activity_at DESC NULLS LAST);

-- Forum Post indexes
CREATE INDEX IF NOT EXISTS idx_forum_post_tenant ON forum_post(tenant_id);
CREATE INDEX IF NOT EXISTS idx_forum_post_thread ON forum_post(thread_id);
CREATE INDEX IF NOT EXISTS idx_forum_post_parent ON forum_post(parent_id);
CREATE INDEX IF NOT EXISTS idx_forum_post_author ON forum_post(author_id);
CREATE INDEX IF NOT EXISTS idx_forum_post_created ON forum_post(created_at DESC);

-- Forum Reaction indexes
CREATE INDEX IF NOT EXISTS idx_forum_reaction_target ON forum_reaction(target_type, target_id);
CREATE INDEX IF NOT EXISTS idx_forum_reaction_user ON forum_reaction(user_id);
CREATE INDEX IF NOT EXISTS idx_forum_reaction_tenant ON forum_reaction(tenant_id);

-- ============================================================================
-- ROW LEVEL SECURITY (RLS)
-- ============================================================================

-- Enable RLS on all forum tables
ALTER TABLE forum_category ENABLE ROW LEVEL SECURITY;
ALTER TABLE forum_thread ENABLE ROW LEVEL SECURITY;
ALTER TABLE forum_post ENABLE ROW LEVEL SECURITY;
ALTER TABLE forum_reaction ENABLE ROW LEVEL SECURITY;

-- Forum Category RLS policies
CREATE POLICY "Categories are viewable by tenant members"
    ON forum_category FOR SELECT
    USING (tenant_id IN (
        SELECT tenant_id FROM user_profiles WHERE user_id = auth.uid()
    ));

CREATE POLICY "Categories can be created by tenant members"
    ON forum_category FOR INSERT
    WITH CHECK (tenant_id IN (
        SELECT tenant_id FROM user_profiles WHERE user_id = auth.uid()
    ));

CREATE POLICY "Categories can be updated by tenant members"
    ON forum_category FOR UPDATE
    USING (tenant_id IN (
        SELECT tenant_id FROM user_profiles WHERE user_id = auth.uid()
    ));

-- Forum Thread RLS policies
CREATE POLICY "Threads are viewable by tenant members"
    ON forum_thread FOR SELECT
    USING (tenant_id IN (
        SELECT tenant_id FROM user_profiles WHERE user_id = auth.uid()
    ));

CREATE POLICY "Threads can be created by tenant members"
    ON forum_thread FOR INSERT
    WITH CHECK (tenant_id IN (
        SELECT tenant_id FROM user_profiles WHERE user_id = auth.uid()
    ));

CREATE POLICY "Threads can be updated by authors or tenant admins"
    ON forum_thread FOR UPDATE
    USING (
        tenant_id IN (
            SELECT tenant_id FROM user_profiles WHERE user_id = auth.uid()
        )
        AND (
            author_id = auth.uid()
            OR EXISTS (
                SELECT 1 FROM user_profiles
                WHERE user_id = auth.uid()
                AND tenant_id = forum_thread.tenant_id
                AND (metadata->>'role') = 'admin'
            )
        )
    );

CREATE POLICY "Threads can be deleted by authors or tenant admins"
    ON forum_thread FOR DELETE
    USING (
        tenant_id IN (
            SELECT tenant_id FROM user_profiles WHERE user_id = auth.uid()
        )
        AND (
            author_id = auth.uid()
            OR EXISTS (
                SELECT 1 FROM user_profiles
                WHERE user_id = auth.uid()
                AND tenant_id = forum_thread.tenant_id
                AND (metadata->>'role') = 'admin'
            )
        )
    );

-- Forum Post RLS policies
CREATE POLICY "Posts are viewable by tenant members"
    ON forum_post FOR SELECT
    USING (tenant_id IN (
        SELECT tenant_id FROM user_profiles WHERE user_id = auth.uid()
    ));

CREATE POLICY "Posts can be created by tenant members"
    ON forum_post FOR INSERT
    WITH CHECK (tenant_id IN (
        SELECT tenant_id FROM user_profiles WHERE user_id = auth.uid()
    ));

CREATE POLICY "Posts can be updated by authors or tenant admins"
    ON forum_post FOR UPDATE
    USING (
        tenant_id IN (
            SELECT tenant_id FROM user_profiles WHERE user_id = auth.uid()
        )
        AND (
            author_id = auth.uid()
            OR EXISTS (
                SELECT 1 FROM user_profiles
                WHERE user_id = auth.uid()
                AND tenant_id = forum_post.tenant_id
                AND (metadata->>'role') = 'admin'
            )
        )
    );

CREATE POLICY "Posts can be deleted by authors or tenant admins"
    ON forum_post FOR DELETE
    USING (
        tenant_id IN (
            SELECT tenant_id FROM user_profiles WHERE user_id = auth.uid()
        )
        AND (
            author_id = auth.uid()
            OR EXISTS (
                SELECT 1 FROM user_profiles
                WHERE user_id = auth.uid()
                AND tenant_id = forum_post.tenant_id
                AND (metadata->>'role') = 'admin'
            )
        )
    );

-- Forum Reaction RLS policies
CREATE POLICY "Reactions are viewable by tenant members"
    ON forum_reaction FOR SELECT
    USING (tenant_id IN (
        SELECT tenant_id FROM user_profiles WHERE user_id = auth.uid()
    ));

CREATE POLICY "Reactions can be created by tenant members"
    ON forum_reaction FOR INSERT
    WITH CHECK (
        tenant_id IN (
            SELECT tenant_id FROM user_profiles WHERE user_id = auth.uid()
        )
        AND user_id = auth.uid()
    );

CREATE POLICY "Reactions can be deleted by owners"
    ON forum_reaction FOR DELETE
    USING (
        tenant_id IN (
            SELECT tenant_id FROM user_profiles WHERE user_id = auth.uid()
        )
        AND user_id = auth.uid()
    );

-- ============================================================================
-- FUNCTIONS AND TRIGGERS
-- ============================================================================

-- Function to update updated_at timestamp
CREATE OR REPLACE FUNCTION update_forum_updated_at()
RETURNS TRIGGER AS $$
BEGIN
    NEW.updated_at = NOW();
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- Apply updated_at trigger to forum tables
CREATE TRIGGER forum_category_updated_at
    BEFORE UPDATE ON forum_category
    FOR EACH ROW
    EXECUTE FUNCTION update_forum_updated_at();

CREATE TRIGGER forum_thread_updated_at
    BEFORE UPDATE ON forum_thread
    FOR EACH ROW
    EXECUTE FUNCTION update_forum_updated_at();

CREATE TRIGGER forum_post_updated_at
    BEFORE UPDATE ON forum_post
    FOR EACH ROW
    EXECUTE FUNCTION update_forum_updated_at();

-- Function to update thread's last_activity_at and reply_count
CREATE OR REPLACE FUNCTION update_thread_activity()
RETURNS TRIGGER AS $$
BEGIN
    -- Update last_activity_at
    UPDATE forum_thread
    SET last_activity_at = NOW()
    WHERE id = NEW.thread_id;

    -- Update reply_count (only for new posts, not deleted)
    IF TG_OP = 'INSERT' AND NOT NEW.is_deleted THEN
        UPDATE forum_thread
        SET reply_count = reply_count + 1
        WHERE id = NEW.thread_id;
    ELSIF TG_OP = 'UPDATE' THEN
        -- Adjust count if post was deleted/restored
        IF OLD.is_deleted != NEW.is_deleted THEN
            IF NEW.is_deleted THEN
                UPDATE forum_thread
                SET reply_count = GREATEST(reply_count - 1, 0)
                WHERE id = NEW.thread_id;
            ELSE
                UPDATE forum_thread
                SET reply_count = reply_count + 1
                WHERE id = NEW.thread_id;
            END IF;
        END IF;
    ELSIF TG_OP = 'DELETE' AND NOT OLD.is_deleted THEN
        UPDATE forum_thread
        SET reply_count = GREATEST(reply_count - 1, 0)
        WHERE id = OLD.thread_id;
    END IF;

    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- Apply activity trigger to forum_post
CREATE TRIGGER forum_post_activity_update
    AFTER INSERT OR UPDATE OR DELETE ON forum_post
    FOR EACH ROW
    EXECUTE FUNCTION update_thread_activity();

-- ============================================================================
-- GRANTS
-- ============================================================================

-- Grant access to authenticated users
GRANT USAGE ON SCHEMA public TO authenticated;
GRANT ALL ON forum_category TO authenticated;
GRANT ALL ON forum_thread TO authenticated;
GRANT ALL ON forum_post TO authenticated;
GRANT ALL ON forum_reaction TO authenticated;
GRANT USAGE, SELECT ON SEQUENCE forum_category_id_seq TO authenticated;
GRANT USAGE, SELECT ON SEQUENCE forum_thread_id_seq TO authenticated;
GRANT USAGE, SELECT ON SEQUENCE forum_post_id_seq TO authenticated;
GRANT USAGE, SELECT ON SEQUENCE forum_reaction_id_seq TO authenticated;

-- ============================================================================
-- SAMPLE DATA (optional - for development)
-- ============================================================================

-- Insert a general category for each tenant
-- This is commented out but can be enabled for testing
/*
INSERT INTO forum_category (tenant_id, name, description, icon, color, sort_order)
SELECT
    tenant_id,
    'General' as name,
    'General discussions' as description,
    '💬' as icon,
    '#3b82f6' as color,
    0 as sort_order
FROM (
    SELECT DISTINCT tenant_id FROM tenant
    LIMIT 1
) tenants
ON CONFLICT (tenant_id, name) DO NOTHING;
*/

-- ============================================================================
-- END OF MIGRATION
-- ============================================================================
