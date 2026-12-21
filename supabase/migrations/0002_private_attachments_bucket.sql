-- AL-THURAYA private attachment storage.
-- The Node.js API must upload/download via Supabase Storage using a server-only
-- service-role key and must issue authenticated signed URLs. Never expose the
-- service-role key in the Android app or public client configuration.
-- This migration provisions the bucket only; it does not yet change server.ts.

INSERT INTO storage.buckets (id, name, public, file_size_limit)
VALUES ('thuraya-attachments', 'thuraya-attachments', false, 52428800)
ON CONFLICT (id) DO UPDATE
SET public = EXCLUDED.public,
    file_size_limit = EXCLUDED.file_size_limit;
