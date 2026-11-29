-- =====================================================================
-- The whole schema, after every migration: who holds what
-- =====================================================================
-- Run on a disposable database built by local-supabase.sql + the migrations
-- (psql -v ON_ERROR_STOP=1). It reads the catalogue only; nothing is written.
--
-- These hold for every table and function in `public`, including ones a
-- future migration adds — which is the point: Supabase opens new objects to
-- its API roles, and a migration that forgets to close one fails here.
DO $$
DECLARE
  v_list TEXT;
  -- The functions row-security policies are written with. They run as the
  -- signed-in user who is reading, so that user must be able to call them.
  v_policy_functions CONSTANT TEXT[] := ARRAY[
    'current_company_id', 'current_employee_id', 'get_user_role', 'is_system_owner', 'has_payroll_access',
    'cmms_enabled', 'cmms_my_roles', 'cmms_my_scope', 'cmms_is_assigned_wo', 'cmms_current_employee_active'];
BEGIN
  -- 1. Every table has row security on.
  SELECT string_agg(c.relname, ', ' ORDER BY c.relname) INTO v_list
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND NOT c.relrowsecurity;
  ASSERT v_list IS NULL, 'tables without row security: ' || v_list;

  -- 2. A visitor who is not signed in holds nothing: no table, no sequence, no function.
  SELECT string_agg(DISTINCT c.relname, ', ') INTO v_list
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'S')
     AND (has_table_privilege('anon', c.oid, 'SELECT') OR has_table_privilege('anon', c.oid, 'UPDATE')
          OR (c.relkind <> 'S' AND (has_table_privilege('anon', c.oid, 'INSERT')
                                    OR has_table_privilege('anon', c.oid, 'DELETE')
                                    OR has_table_privilege('anon', c.oid, 'TRUNCATE'))));
  ASSERT v_list IS NULL, 'anon holds a privilege on: ' || v_list;

  SELECT string_agg(p.proname, ', ' ORDER BY p.proname) INTO v_list
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'public' AND has_function_privilege('anon', p.oid, 'EXECUTE');
  ASSERT v_list IS NULL, 'anon may execute: ' || v_list;

  -- 3. Someone signed in reads, and only reads. (What they read is narrowed by the policies.)
  SELECT string_agg(DISTINCT c.relname, ', ') INTO v_list
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm')
     AND (has_table_privilege('authenticated', c.oid, 'INSERT') OR has_table_privilege('authenticated', c.oid, 'UPDATE')
          OR has_table_privilege('authenticated', c.oid, 'DELETE') OR has_table_privilege('authenticated', c.oid, 'TRUNCATE'));
  ASSERT v_list IS NULL, 'authenticated may write directly to: ' || v_list;

  -- 4. …and calls only the functions policies need.
  SELECT string_agg(p.proname, ', ' ORDER BY p.proname) INTO v_list
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'public' AND has_function_privilege('authenticated', p.oid, 'EXECUTE')
     AND p.proname <> ALL (v_policy_functions);
  ASSERT v_list IS NULL, 'authenticated may execute more than the policy functions: ' || v_list;

  SELECT string_agg(f, ', ') INTO v_list
    FROM unnest(v_policy_functions) AS f
   WHERE NOT EXISTS (
     SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public' AND p.proname = f AND has_function_privilege('authenticated', p.oid, 'EXECUTE'));
  ASSERT v_list IS NULL, 'authenticated cannot execute a function its policies need: ' || v_list;

  -- 5. No policy lets anyone write: every policy is a read policy. (Writes are the API's.)
  SELECT string_agg(tablename || '.' || policyname, ', ') INTO v_list
    FROM pg_policies WHERE schemaname = 'public' AND cmd <> 'SELECT'
     -- The one exception: the operator switching a company's access on or off.
     AND NOT (tablename = 'company_addons' AND policyname = 'company_addons_owner_write');
  ASSERT v_list IS NULL, 'write policies: ' || v_list;

  -- 6. The API (service role) calls every function meant to be called — and
  --    none of the internal helpers (cmms__…), which only run inside those.
  SELECT string_agg(p.proname, ', ' ORDER BY p.proname) INTO v_list
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'public' AND p.prorettype <> 'trigger'::regtype AND p.proname NOT LIKE 'cmms\_\_%'
     AND NOT has_function_privilege('service_role', p.oid, 'EXECUTE');
  ASSERT v_list IS NULL, 'service_role cannot execute: ' || v_list;

  SELECT string_agg(p.proname, ', ' ORDER BY p.proname) INTO v_list
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'public' AND p.proname LIKE 'cmms\_\_%'
     AND has_function_privilege('service_role', p.oid, 'EXECUTE');
  ASSERT v_list IS NULL, 'an internal helper is callable through the API: ' || v_list;

  -- 7. Functions that run with their owner's rights pin their search_path
  --    (otherwise a caller's schema could stand in for a table they read).
  SELECT string_agg(p.proname, ', ' ORDER BY p.proname) INTO v_list
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'public' AND p.prosecdef
     AND NOT EXISTS (SELECT 1 FROM unnest(coalesce(p.proconfig, '{}')) AS cfg WHERE cfg LIKE 'search_path=%');
  ASSERT v_list IS NULL, 'SECURITY DEFINER without a fixed search_path: ' || v_list;
END $$;
