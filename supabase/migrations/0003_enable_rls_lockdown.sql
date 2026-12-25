-- AL-THURAYA: lock every public table away from Supabase's public REST/GraphQL API.
-- Only the Node.js server (connecting with DATABASE_URL as the table owner) reads
-- and writes these tables. Without RLS, anyone holding the project's public anon
-- key could read users, sessions and messages through PostgREST.
DO $$
DECLARE
  t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'users', 'otp_challenges', 'email_challenges', 'sessions', 'chats', 'chat_members',
    'messages', 'message_receipts', 'message_hidden_for', 'calls', 'statuses', 'status_views',
    'blocks', 'reports', 'audit_logs', 'server_metrics'
  ] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
      EXECUTE format('REVOKE ALL ON TABLE public.%I FROM anon', t);
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
      EXECUTE format('REVOKE ALL ON TABLE public.%I FROM authenticated', t);
    END IF;
  END LOOP;
END $$;
