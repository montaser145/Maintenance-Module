-- =====================================================================
-- A plain PostgreSQL database made to look like an empty Supabase project
-- =====================================================================
-- FOR DISPOSABLE LOCAL TEST DATABASES ONLY. Never run this on Supabase: every
-- object here already exists there.
--
-- Supabase gives a project the three API roles, the auth and storage schemas
-- and auth.uid(). The migrations rely on them, so a bare PostgreSQL needs
-- stand-ins before the migrations can run:
--
--   createdb mm_test
--   psql -v ON_ERROR_STOP=1 -d mm_test -f supabase/tests/local-supabase.sql
--   for f in supabase/migrations/*.sql; do psql -v ON_ERROR_STOP=1 -q -d mm_test -f "$f"; done
--
-- auth.uid() answers the setting `test.uid`, so a test can act as a user:
--   SET LOCAL ROLE authenticated; SET LOCAL test.uid = '<uuid>';
-- =====================================================================

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    CREATE ROLE service_role NOLOGIN BYPASSRLS;
  END IF;
END $$;

CREATE SCHEMA IF NOT EXISTS auth;
CREATE SCHEMA IF NOT EXISTS storage;
CREATE SCHEMA IF NOT EXISTS extensions;

CREATE TABLE IF NOT EXISTS auth.users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email TEXT,
  raw_app_meta_data JSONB NOT NULL DEFAULT '{}'::JSONB
);

CREATE OR REPLACE FUNCTION auth.uid() RETURNS UUID LANGUAGE sql STABLE AS $$
  SELECT nullif(current_setting('test.uid', true), '')::UUID;
$$;

CREATE TABLE IF NOT EXISTS storage.buckets (
  id TEXT PRIMARY KEY,
  name TEXT,
  public BOOLEAN,
  file_size_limit BIGINT,
  allowed_mime_types TEXT[]
);
CREATE TABLE IF NOT EXISTS storage.objects (
  name TEXT,
  bucket_id TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

GRANT USAGE ON SCHEMA public, auth, extensions TO anon, authenticated, service_role;
GRANT USAGE ON SCHEMA storage TO service_role;
GRANT EXECUTE ON FUNCTION auth.uid() TO anon, authenticated, service_role;

-- As on Supabase: everything created in public is, by default, open to the
-- three API roles — row security and the migrations' own REVOKEs are what
-- close it. A test database without these defaults would hide a missing
-- REVOKE or a table left without row security.
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON FUNCTIONS TO anon, authenticated, service_role;
