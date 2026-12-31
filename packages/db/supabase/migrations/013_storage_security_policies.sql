-- Storage Security Policies for SARA
-- This migration creates Row Level Security policies for storage buckets

-- Note: RLS on storage.objects and storage.buckets is managed by Supabase
-- We only create policies here, don't try to enable RLS ourselves

-- Drop existing policies if they exist (for migration re-runs)
DROP POLICY IF EXISTS "Attachments: Public read access" ON storage.objects;
DROP POLICY IF EXISTS "Attachments: Authenticated upload" ON storage.objects;
DROP POLICY IF EXISTS "Attachments: Update own objects" ON storage.objects;
DROP POLICY IF EXISTS "Attachments: Delete own objects" ON storage.objects;
DROP POLICY IF EXISTS "Attachments: Service role full access" ON storage.objects;
DROP POLICY IF EXISTS "Documents: Authenticated read access" ON storage.objects;
DROP POLICY IF EXISTS "Documents: Authenticated upload" ON storage.objects;
DROP POLICY IF EXISTS "Documents: Update own objects" ON storage.objects;
DROP POLICY IF EXISTS "Documents: Delete own objects" ON storage.objects;
DROP POLICY IF EXISTS "Documents: Service role full access" ON storage.objects;
DROP POLICY IF EXISTS "Buckets: Public read" ON storage.buckets;
DROP POLICY IF EXISTS "Buckets: Service role full access" ON storage.buckets;

-- ============================================================================
-- ATTACHMENTS BUCKET POLICIES
-- ============================================================================

-- Allow public SELECT (read) for attachments (for anonymous access to public files)
CREATE POLICY "Attachments: Public read access"
ON storage.objects FOR SELECT
TO anon, authenticated
USING (bucket_id = 'attachments');

-- Allow authenticated users to INSERT (upload) to attachments
CREATE POLICY "Attachments: Authenticated upload"
ON storage.objects FOR INSERT
TO authenticated
WITH CHECK (
  bucket_id = 'attachments'
  AND (metadata->>'tenant_id')::uuid IS NOT NULL
);

-- Allow users to UPDATE their own attachments
CREATE POLICY "Attachments: Update own objects"
ON storage.objects FOR UPDATE
TO authenticated
USING (
  bucket_id = 'attachments'
  AND auth.uid()::text = (metadata->>'owner_id')
)
WITH CHECK (
  bucket_id = 'attachments'
  AND auth.uid()::text = (metadata->>'owner_id')
);

-- Allow users to DELETE their own attachments
CREATE POLICY "Attachments: Delete own objects"
ON storage.objects FOR DELETE
TO authenticated
USING (
  bucket_id = 'attachments'
  AND auth.uid()::text = (metadata->>'owner_id')
);

-- Service role can do everything
CREATE POLICY "Attachments: Service role full access"
ON storage.objects FOR ALL
TO service_role
USING (bucket_id = 'attachments')
WITH CHECK (bucket_id = 'attachments');

-- ============================================================================
-- DOCUMENTS BUCKET POLICIES
-- ============================================================================

-- Allow authenticated users to SELECT (read) documents
CREATE POLICY "Documents: Authenticated read access"
ON storage.objects FOR SELECT
TO authenticated
USING (
  bucket_id = 'documents'
  -- Add tenant isolation logic here when auth is implemented
);

-- Allow authenticated users to INSERT (upload) to documents
CREATE POLICY "Documents: Authenticated upload"
ON storage.objects FOR INSERT
TO authenticated
WITH CHECK (
  bucket_id = 'documents'
  AND (metadata->>'tenant_id')::uuid IS NOT NULL
);

-- Allow users to UPDATE their own documents
CREATE POLICY "Documents: Update own objects"
ON storage.objects FOR UPDATE
TO authenticated
USING (
  bucket_id = 'documents'
  AND auth.uid()::text = (metadata->>'owner_id')
)
WITH CHECK (
  bucket_id = 'documents'
  AND auth.uid()::text = (metadata->>'owner_id')
);

-- Allow users to DELETE their own documents
CREATE POLICY "Documents: Delete own objects"
ON storage.objects FOR DELETE
TO authenticated
USING (
  bucket_id = 'documents'
  AND auth.uid()::text = (metadata->>'owner_id')
);

-- Service role can do everything
CREATE POLICY "Documents: Service role full access"
ON storage.objects FOR ALL
TO service_role
USING (bucket_id = 'documents')
WITH CHECK (bucket_id = 'documents');

-- ============================================================================
-- BUCKET LEVEL POLICIES
-- ============================================================================

-- Allow public read on buckets (to list them)
CREATE POLICY "Buckets: Public read"
ON storage.buckets FOR SELECT
TO anon, authenticated
USING (true);

-- Service role full access on buckets
CREATE POLICY "Buckets: Service role full access"
ON storage.buckets FOR ALL
TO service_role
USING (true)
WITH CHECK (true);

-- Note: Policy comments removed due to permission restrictions
