-- =====================================================================
-- Standalone product: what differs from maintenance inside the HR system
-- =====================================================================
-- The cmms_* migrations before this one are the HR system's own text. These
-- are the few rules that make them a product of their own, kept apart so the
-- copied files stay comparable with their source.
--
--   1. Maintenance is the product, not a paid add-on: every company has it
--      switched on from the moment it is created. (cmms_enabled() and the row
--      security built on it are kept as they are — they now always find the
--      switch on, unless the operator turns one company's off by hand.)
--   2. Labour is priced at an operational hourly rate only. Pricing an hour
--      from an employee's salary needs a payroll, and there is none here.
--   3. Privileges are closed as well as row security. Supabase opens every
--      new table and function in `public` to its API roles and relies on row
--      security alone. Here a visitor who is not signed in (anon) holds no
--      privilege on anything, and a signed-in user may only read tables —
--      every write goes through the API. Row security stays as the second
--      lock, not the only one.
-- =====================================================================

BEGIN;

-- ---------------------------------------------------------------------
-- 1. Every company has maintenance
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.standalone_enable_maintenance()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  INSERT INTO public.company_addons (company_id, addon, enabled, enabled_at, notes)
  VALUES (NEW.id, 'maintenance', TRUE, NOW(), 'on by default: maintenance is the product')
  ON CONFLICT (company_id, addon) DO NOTHING;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS companies_enable_maintenance ON public.companies;
CREATE TRIGGER companies_enable_maintenance AFTER INSERT ON public.companies
  FOR EACH ROW EXECUTE FUNCTION public.standalone_enable_maintenance();

REVOKE ALL ON FUNCTION public.standalone_enable_maintenance() FROM PUBLIC, anon, authenticated;

-- Companies that exist already (none on a fresh database).
INSERT INTO public.company_addons (company_id, addon, enabled, enabled_at, notes)
SELECT c.id, 'maintenance', TRUE, NOW(), 'on by default: maintenance is the product'
  FROM public.companies c
ON CONFLICT (company_id, addon) DO NOTHING;

-- ---------------------------------------------------------------------
-- 2. Operational labour rates only
-- ---------------------------------------------------------------------
-- The column's own check still lists 'actual_salary' (it is the HR system's
-- text); this narrows it.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'public.cmms_settings'::regclass AND conname = 'cmms_settings_operational_rate_only'
  ) THEN
    ALTER TABLE public.cmms_settings
      ADD CONSTRAINT cmms_settings_operational_rate_only CHECK (labor_rate_mode = 'operational');
  END IF;
END $$;

-- ---------------------------------------------------------------------
-- 3. Privileges: closed, then opened by name
-- ---------------------------------------------------------------------
-- Tables. Nothing for a visitor; read-only for someone signed in (what they
-- read is then narrowed by each table's policies).
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM PUBLIC, anon;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON ALL TABLES IN SCHEMA public FROM authenticated;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM PUBLIC, anon, authenticated;

-- Functions. Nobody but the API (service role) calls one — except the few
-- that row-security policies themselves are written with, which run as the
-- signed-in user who is reading. What the service role may call is left as
-- the migrations above set it: some internal helpers are closed even to it.
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA public FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION
  public.current_company_id(),
  public.current_employee_id(),
  public.get_user_role(),
  public.is_system_owner(),
  public.has_payroll_access(),
  public.cmms_enabled(),
  public.cmms_my_roles(),
  public.cmms_my_scope(),
  public.cmms_is_assigned_wo(UUID),
  public.cmms_current_employee_active()
TO authenticated;

-- A later migration starts from Supabase's open defaults again: it must
-- close what it adds. supabase/tests/security.sql fails when one does not.

COMMIT;
