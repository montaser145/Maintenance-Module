-- =====================================================================
-- Core: companies, people, sign-ins
-- =====================================================================
-- The ground the maintenance schema (the cmms_* migrations that follow)
-- stands on. In the HR system this ground is the HR database itself; here it
-- is only what maintenance needs:
--
--   companies       the tenants. Every other row belongs to one.
--   employees       the people of a company: a name, a code, whether they are
--                   still with the company. No HR file — no salary, leave,
--                   attendance or documents.
--   profiles        which company and which person a sign-in (auth.users) is.
--   system_owners   the operator's own sign-ins, across companies.
--
-- and the functions row security is written with:
--   current_company_id(), current_employee_id(), get_user_role(),
--   is_system_owner(), has_payroll_access()
-- and core_sign_in_user(), which finds the sign-in behind a company name and
-- an employee code.
--
-- Identity is read from the live profile on every check, never from the
-- token: a token outlives a change (someone moved, removed or re-linked) for
-- up to an hour, and would keep answering with the old company or person.
--
-- Writes to these tables go through the API (service role) after it has
-- checked who is asking. Signed-in users get read policies only.
-- =====================================================================

BEGIN;

-- gen_random_bytes(), used for the tokens on QR labels.
CREATE SCHEMA IF NOT EXISTS extensions;
CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA extensions;

-- ---------------------------------------------------------------------
-- 1. Shared trigger: updated_at
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.update_updated_at_column()
RETURNS TRIGGER LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END $$;

-- ---------------------------------------------------------------------
-- 2. Companies
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.companies (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL CHECK (btrim(name) <> ''),
  -- suspended / cancelled: nobody of the company can use the app.
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended', 'cancelled')),
  -- IANA name. Working hours, SLA clocks and "today" are counted in it.
  timezone TEXT NOT NULL DEFAULT 'Asia/Hebron',
  -- ISO 4217. Chosen when the company is created: there is no safe default.
  currency TEXT NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  settings JSONB NOT NULL DEFAULT '{}'::JSONB,
  logo_url TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  -- Set instead of deleting: the company's history stays.
  deleted_at TIMESTAMPTZ
);

-- A technician signs in with company name + employee code + password, so a
-- name must lead to one company: no two live companies share one, whatever
-- its letter case or the spaces around it.
CREATE UNIQUE INDEX IF NOT EXISTS companies_name_key
  ON public.companies (lower(btrim(name))) WHERE deleted_at IS NULL;

DROP TRIGGER IF EXISTS companies_updated_at ON public.companies;
CREATE TRIGGER companies_updated_at BEFORE UPDATE ON public.companies
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

-- ---------------------------------------------------------------------
-- 3. People
-- ---------------------------------------------------------------------
-- Named "employees" as in the HR system, so the maintenance schema is the
-- same text in both code bases.
CREATE TABLE IF NOT EXISTS public.employees (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  -- How a technician signs in. Filled by the trigger below when left empty.
  employee_code TEXT NOT NULL,
  first_name TEXT NOT NULL CHECK (btrim(first_name) <> ''),
  father_name TEXT,
  grandfather_name TEXT,
  last_name TEXT NOT NULL CHECK (btrim(last_name) <> ''),
  email TEXT,
  phone TEXT,
  -- Only 'active' people can sign in, be assigned work or be on the team.
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'inactive', 'terminated')),
  hire_date DATE NOT NULL DEFAULT CURRENT_DATE,
  termination_date DATE,
  -- Written by the account-creation function shared with the HR system, where
  -- they switch attendance and daily reports on. Neither exists here: both
  -- are always false and nothing reads them.
  tracks_attendance BOOLEAN NOT NULL DEFAULT FALSE,
  requires_daily_report BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  -- Lets other tables point at a person *of the same company* (company_id, id):
  -- a row of one company can then never reference a person of another.
  CONSTRAINT employees_company_id_id_key UNIQUE (company_id, id)
);

-- One code per person in a company, whatever its letter case.
CREATE UNIQUE INDEX IF NOT EXISTS employees_company_code_key
  ON public.employees (company_id, lower(employee_code));
CREATE INDEX IF NOT EXISTS employees_company_status_idx ON public.employees (company_id, status);

-- The next code in the company's own numbering style:
--   plain digits only ("0060")  → the next number at the same width ("0061");
--   otherwise                   → EMP-<n>, four digits wide.
-- A code that was typed in is kept as it is. One company's inserts are
-- serialized, so two people added at the same moment never get one code.
CREATE OR REPLACE FUNCTION public.generate_employee_code()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_next BIGINT;
  v_code TEXT;
  v_emp_count BIGINT;
  v_digit_max BIGINT;
  v_width INTEGER;
BEGIN
  IF NEW.employee_code IS NOT NULL AND btrim(NEW.employee_code) <> '' THEN
    RETURN NEW;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('employee_code_seq'), hashtext(NEW.company_id::TEXT));

  SELECT count(*) FILTER (WHERE employee_code ~ '^EMP-[0-9]{1,18}$'),
         MAX(CAST(employee_code AS BIGINT)) FILTER (WHERE employee_code ~ '^[0-9]{1,18}$')
    INTO v_emp_count, v_digit_max
    FROM public.employees
   WHERE company_id = NEW.company_id;

  IF v_emp_count = 0 AND v_digit_max IS NOT NULL THEN
    SELECT length(employee_code) INTO v_width
      FROM public.employees
     WHERE company_id = NEW.company_id
       AND employee_code ~ '^[0-9]{1,18}$'
       AND CAST(employee_code AS BIGINT) = v_digit_max
     ORDER BY length(employee_code) DESC
     LIMIT 1;
    v_next := v_digit_max + 1;
    LOOP
      v_code := LPAD(v_next::TEXT, v_width, '0');
      EXIT WHEN NOT EXISTS (
        SELECT 1 FROM public.employees
         WHERE company_id = NEW.company_id AND lower(employee_code) = lower(v_code));
      v_next := v_next + 1;
    END LOOP;
  ELSE
    SELECT COALESCE(MAX(CAST(SUBSTRING(employee_code FROM '^EMP-([0-9]+)$') AS BIGINT)), 0) + 1
      INTO v_next
      FROM public.employees
     WHERE company_id = NEW.company_id
       AND employee_code ~ '^EMP-[0-9]{1,18}$';
    LOOP
      v_code := 'EMP-' || LPAD(v_next::TEXT, 4, '0');
      EXIT WHEN NOT EXISTS (
        SELECT 1 FROM public.employees
         WHERE company_id = NEW.company_id AND lower(employee_code) = lower(v_code));
      v_next := v_next + 1;
    END LOOP;
  END IF;

  NEW.employee_code := v_code;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS employees_generate_code ON public.employees;
CREATE TRIGGER employees_generate_code BEFORE INSERT ON public.employees
  FOR EACH ROW EXECUTE FUNCTION public.generate_employee_code();

DROP TRIGGER IF EXISTS employees_updated_at ON public.employees;
CREATE TRIGGER employees_updated_at BEFORE UPDATE ON public.employees
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

-- A person never moves to another company: every reference to them carries
-- the company, and would be left pointing across companies.
CREATE OR REPLACE FUNCTION public.core_lock_company()
RETURNS TRIGGER LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF NEW.company_id IS DISTINCT FROM OLD.company_id THEN
    RAISE EXCEPTION 'company_id cannot change' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS employees_lock_company ON public.employees;
CREATE TRIGGER employees_lock_company BEFORE UPDATE OF company_id ON public.employees
  FOR EACH ROW EXECUTE FUNCTION public.core_lock_company();

-- ---------------------------------------------------------------------
-- 4. Sign-ins
-- ---------------------------------------------------------------------
-- A sign-in with no profile, or a profile with no company, sees nothing.
CREATE TABLE IF NOT EXISTS public.profiles (
  id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  company_id UUID REFERENCES public.companies(id) ON DELETE CASCADE,
  -- The person this sign-in is. NULL: an administrator who is not on the team.
  employee_id UUID,
  -- company_admin / admin run the company's maintenance settings and team.
  -- What someone does in maintenance (technician, dispatcher, …) is not here:
  -- it is their row in cmms_staff.
  role TEXT NOT NULL DEFAULT 'employee' CHECK (role IN ('company_admin', 'admin', 'employee')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  -- The person must be of the same company as the sign-in.
  CONSTRAINT profiles_employee_same_company
    FOREIGN KEY (company_id, employee_id) REFERENCES public.employees (company_id, id) ON DELETE SET NULL (employee_id),
  CONSTRAINT profiles_employee_needs_company CHECK (employee_id IS NULL OR company_id IS NOT NULL)
);

-- One sign-in per person.
CREATE UNIQUE INDEX IF NOT EXISTS profiles_employee_key ON public.profiles (employee_id) WHERE employee_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS profiles_company_idx ON public.profiles (company_id);

DROP TRIGGER IF EXISTS profiles_updated_at ON public.profiles;
CREATE TRIGGER profiles_updated_at BEFORE UPDATE ON public.profiles
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

-- The operator's sign-ins: they see every company and switch its access on
-- or off. Rows are added by hand, by whoever runs the database.
CREATE TABLE IF NOT EXISTS public.system_owners (
  user_id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ---------------------------------------------------------------------
-- 5. Who is asking
-- ---------------------------------------------------------------------
-- SECURITY DEFINER: they read profiles for the caller, whatever row security
-- the caller is under. Each answers for auth.uid() only.

CREATE OR REPLACE FUNCTION public.current_company_id()
RETURNS UUID LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT p.company_id
    FROM public.profiles p
    JOIN public.companies c ON c.id = p.company_id
   WHERE p.id = auth.uid()
     -- A suspended, cancelled or removed company is no company at all.
     AND c.status = 'active' AND c.deleted_at IS NULL;
$$;

CREATE OR REPLACE FUNCTION public.current_employee_id()
RETURNS UUID LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT p.employee_id FROM public.profiles p WHERE p.id = auth.uid();
$$;

CREATE OR REPLACE FUNCTION public.get_user_role()
RETURNS TEXT LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT p.role FROM public.profiles p WHERE p.id = auth.uid();
$$;

CREATE OR REPLACE FUNCTION public.is_system_owner()
RETURNS BOOLEAN LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (SELECT 1 FROM public.system_owners o WHERE o.user_id = auth.uid());
$$;

-- The maintenance schema asks this before showing a labour cost that was
-- priced from a salary. There is no payroll here and no such cost: the answer
-- is always no.
CREATE OR REPLACE FUNCTION public.has_payroll_access()
RETURNS BOOLEAN LANGUAGE sql IMMUTABLE SET search_path = public AS $$
  SELECT FALSE;
$$;

-- Company name + employee code → the sign-in of that person, or NULL. Called
-- by the sign-in action before anyone is authenticated (service role only).
-- Exact matches, whatever the letter case or the spaces around what was
-- typed — no pattern matching, so "%" or "*" in a name means itself. NULL for
-- every way of not being there: no such company (or not active), no such
-- code, a person who is not active, a person without a sign-in.
CREATE OR REPLACE FUNCTION public.core_sign_in_user(p_company_name TEXT, p_employee_code TEXT)
RETURNS UUID LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT p.id
    FROM public.companies c
    JOIN public.employees e ON e.company_id = c.id
    JOIN public.profiles p ON p.company_id = c.id AND p.employee_id = e.id
   WHERE lower(btrim(c.name)) = lower(btrim(p_company_name))
     AND c.status = 'active' AND c.deleted_at IS NULL
     AND lower(e.employee_code) = lower(btrim(p_employee_code))
     AND e.status = 'active';
$$;

-- ---------------------------------------------------------------------
-- 6. Row security
-- ---------------------------------------------------------------------
ALTER TABLE public.companies ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.employees ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.system_owners ENABLE ROW LEVEL SECURITY;

-- Someone not signed in reads nothing, and nobody signed in writes directly.
REVOKE ALL ON public.companies, public.employees, public.profiles, public.system_owners FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.companies, public.employees, public.profiles TO authenticated;
GRANT ALL ON public.companies, public.employees, public.profiles, public.system_owners TO service_role;

-- A company: its own members, and the operator.
DROP POLICY IF EXISTS "companies_select" ON public.companies;
CREATE POLICY "companies_select" ON public.companies
  FOR SELECT TO authenticated
  USING ((SELECT public.is_system_owner()) OR id = (SELECT public.current_company_id()));

-- A person: themselves, and their company's administrators. Everyone else
-- reads colleagues' names through the API, which hands out only what a
-- screen needs.
DROP POLICY IF EXISTS "employees_select" ON public.employees;
CREATE POLICY "employees_select" ON public.employees
  FOR SELECT TO authenticated
  USING (
    (SELECT public.is_system_owner())
    OR (company_id = (SELECT public.current_company_id())
        AND (id = (SELECT public.current_employee_id())
             OR (SELECT public.get_user_role()) IN ('company_admin', 'admin')))
  );

-- A sign-in: its owner, and the company's administrators.
DROP POLICY IF EXISTS "profiles_select" ON public.profiles;
CREATE POLICY "profiles_select" ON public.profiles
  FOR SELECT TO authenticated
  USING (
    (SELECT public.is_system_owner())
    OR id = (SELECT auth.uid())
    OR (company_id = (SELECT public.current_company_id())
        AND (SELECT public.get_user_role()) IN ('company_admin', 'admin'))
  );

-- system_owners: no policy. Only the service role reads it (and
-- is_system_owner(), which answers for the caller alone).

-- New functions are executable by everyone in PostgreSQL. The trigger
-- functions are nobody's to call; the "who is asking" ones are for signed-in
-- users and the API.
REVOKE ALL ON FUNCTION public.update_updated_at_column(), public.generate_employee_code(), public.core_lock_company()
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.core_sign_in_user(TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.core_sign_in_user(TEXT, TEXT) TO service_role;
REVOKE ALL ON FUNCTION public.current_company_id(), public.current_employee_id(), public.get_user_role(),
                       public.is_system_owner(), public.has_payroll_access()
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.current_company_id(), public.current_employee_id(), public.get_user_role(),
                          public.is_system_owner(), public.has_payroll_access()
  TO authenticated, service_role;

COMMIT;
