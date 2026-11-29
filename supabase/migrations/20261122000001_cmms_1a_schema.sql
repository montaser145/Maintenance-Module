-- =====================================================================
-- Maintenance (CMMS) — release 1A, schema only
-- =====================================================================
-- STANDALONE COPY. This file is the HR system's migration of the same name,
-- with one difference: section 12, the three read-only views over HR tables
-- (employees, approved leaves, attendance), is left out — this product has no
-- leave or attendance tables, and nothing reads the views. Everything else is
-- the same text, so a later fix can be compared line for line. The other
-- cmms_* migrations are unchanged copies.
--
-- What this adds (all new; it changes no existing data):
--   • company_addons            paid add-ons per company. Only the system owner
--                               turns "maintenance" on or off.
--   • cmms_settings, trades, asset categories, hold reasons, checklist templates
--   • cmms_staff                who does what in maintenance (several roles per
--                               employee) and which sites they cover
--   • locations (site → floor → zone → space), assets, asset moves, downtime,
--     QR codes
--   • requests, work orders, the request ↔ work order link, cycles,
--     assignments, work sessions, labour cost per session, holds, parts and
--     costs, checklists, attachments, comments
--   • cmms_audit_logs           append-only
--   • counters, idempotency keys, rate-limit buckets for the public QR pages
--   • read-only views over HR: employees, approved leaves, attendance
--   • a private storage bucket: cmms-attachments
--
-- One change to an existing table: employees gets UNIQUE (company_id, id), so
-- maintenance tables can point at an employee *of the same company*. It adds an
-- index; it changes no row.
--
-- Security model
--   • Every table carries company_id, and every link between two maintenance
--     tables (or to an employee) is a composite key (company_id, id). A row of
--     company A can never point at a row of company B — even through the
--     service role, which bypasses row security but not foreign keys.
--   • company_id never changes after insert.
--   • Reads: row security below. Writes: only through the API / database
--     functions (service role) after the API has checked the module, the role
--     and the site scope. No write policy is given to signed-in users.
--   • Labour cost per session sits in its own table: when the company prices
--     labour from real salaries, only payroll roles may read it.
--   • cmms_audit_logs refuses UPDATE and DELETE (privileges + trigger).
--
-- State transitions (convert, assign, start, hold, complete, verify, reopen,
-- cancel) come in the next migration as database functions.
-- =====================================================================

BEGIN;

-- ---------------------------------------------------------------------
-- 0. Employees: allow composite references (company_id, id)
-- ---------------------------------------------------------------------
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'public.employees'::regclass AND conname = 'employees_company_id_id_key'
  ) THEN
    ALTER TABLE public.employees ADD CONSTRAINT employees_company_id_id_key UNIQUE (company_id, id);
  END IF;
END $$;

-- ---------------------------------------------------------------------
-- 1. Add-ons (system owner only)
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.company_addons (
  company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  addon TEXT NOT NULL CHECK (addon IN ('maintenance')),
  enabled BOOLEAN NOT NULL DEFAULT FALSE,
  enabled_at TIMESTAMPTZ,
  enabled_by UUID,
  disabled_at TIMESTAMPTZ,
  disabled_by UUID,
  notes TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (company_id, addon)
);

CREATE OR REPLACE FUNCTION public.cmms_enabled_for(p_company UUID)
RETURNS BOOLEAN LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.company_addons a
     WHERE a.company_id = p_company AND a.addon = 'maintenance' AND a.enabled
  );
$$;

CREATE OR REPLACE FUNCTION public.cmms_enabled()
RETURNS BOOLEAN LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT public.cmms_enabled_for(public.current_company_id());
$$;

-- Random URL-safe token (32 random bytes → 43 characters).
CREATE OR REPLACE FUNCTION public.cmms_random_token()
RETURNS TEXT LANGUAGE sql VOLATILE SET search_path = public, extensions AS $$
  SELECT translate(rtrim(encode(extensions.gen_random_bytes(32), 'base64'), '='), '+/', '-_');
$$;

-- ---------------------------------------------------------------------
-- 2. Settings and reference lists
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.cmms_settings (
  company_id UUID PRIMARY KEY REFERENCES public.companies(id) ON DELETE CASCADE,
  -- operational: a set hourly rate (default or per trade), visible to
  --   maintenance managers. actual_salary: from the employee's pay, visible to
  --   payroll roles only.
  labor_rate_mode TEXT NOT NULL DEFAULT 'operational' CHECK (labor_rate_mode IN ('operational', 'actual_salary')),
  default_hourly_rate NUMERIC(10, 2) CHECK (default_hourly_rate IS NULL OR default_hourly_rate >= 0),
  -- NULL = the company's currency.
  currency TEXT CHECK (currency IS NULL OR currency ~ '^[A-Z]{3}$'),
  public_reporting_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  -- New work orders wait for a manager's approval before they can be assigned.
  require_wo_approval BOOLEAN NOT NULL DEFAULT FALSE,
  -- Completed work goes to a quality check before it is closed.
  require_quality_verification BOOLEAN NOT NULL DEFAULT TRUE,
  -- Look-back window for "a similar request was already sent".
  similar_window_hours INTEGER NOT NULL DEFAULT 24 CHECK (similar_window_hours BETWEEN 1 AND 168),
  updated_by UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.cmms_trades (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 100),
  -- Operational rate for this trade; NULL = the default rate.
  hourly_rate NUMERIC(10, 2) CHECK (hourly_rate IS NULL OR hourly_rate >= 0),
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT cmms_trades_company_id_key UNIQUE (company_id, id),
  CONSTRAINT cmms_trades_name_key UNIQUE (company_id, name)
);

CREATE TABLE IF NOT EXISTS public.cmms_asset_categories (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 100),
  default_trade_id UUID,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT cmms_asset_categories_company_id_key UNIQUE (company_id, id),
  CONSTRAINT cmms_asset_categories_name_key UNIQUE (company_id, name),
  CONSTRAINT cmms_asset_categories_trade_fk FOREIGN KEY (company_id, default_trade_id)
    REFERENCES public.cmms_trades(company_id, id)
);

CREATE TABLE IF NOT EXISTS public.cmms_hold_reasons (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  code TEXT NOT NULL CHECK (code ~ '^[a-z0-9_]{1,40}$'),
  name TEXT NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 100),
  -- Does time on hold for this reason stop the SLA clock? (used from 1B)
  pauses_sla BOOLEAN NOT NULL DEFAULT FALSE,
  requires_approval BOOLEAN NOT NULL DEFAULT FALSE,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT cmms_hold_reasons_company_id_key UNIQUE (company_id, id),
  CONSTRAINT cmms_hold_reasons_code_key UNIQUE (company_id, code)
);

CREATE TABLE IF NOT EXISTS public.cmms_checklist_templates (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 150),
  -- NULL = any asset category.
  category_id UUID,
  -- [ { "id": "...", "label": "...", "required": true } ]
  items JSONB NOT NULL DEFAULT '[]'::JSONB CHECK (jsonb_typeof(items) = 'array'),
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT cmms_checklist_templates_company_id_key UNIQUE (company_id, id),
  CONSTRAINT cmms_checklist_templates_category_fk FOREIGN KEY (company_id, category_id)
    REFERENCES public.cmms_asset_categories(company_id, id)
);

-- ---------------------------------------------------------------------
-- 3. Locations: site → floor → zone → space
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.cmms_locations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  parent_id UUID,
  -- The top-level location (a building / mall) this one belongs to. Set by
  -- trigger; equals id for a building. Used as the permission scope.
  site_id UUID NOT NULL,
  level TEXT NOT NULL CHECK (level IN ('building', 'floor', 'zone', 'space')),
  code TEXT CHECK (code IS NULL OR length(btrim(code)) BETWEEN 1 AND 40),
  name TEXT NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 150),
  description TEXT,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_by UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT cmms_locations_company_id_key UNIQUE (company_id, id),
  CONSTRAINT cmms_locations_parent_fk FOREIGN KEY (company_id, parent_id)
    REFERENCES public.cmms_locations(company_id, id),
  CONSTRAINT cmms_locations_site_fk FOREIGN KEY (company_id, site_id)
    REFERENCES public.cmms_locations(company_id, id),
  CONSTRAINT cmms_locations_root_check CHECK ((level = 'building') = (parent_id IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS cmms_locations_code_key
  ON public.cmms_locations(company_id, code) WHERE code IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_cmms_locations_parent ON public.cmms_locations(company_id, parent_id);
CREATE INDEX IF NOT EXISTS idx_cmms_locations_site ON public.cmms_locations(company_id, site_id);

CREATE OR REPLACE FUNCTION public.cmms_level_rank(p_level TEXT)
RETURNS INTEGER LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE p_level WHEN 'building' THEN 1 WHEN 'floor' THEN 2 WHEN 'zone' THEN 3 WHEN 'space' THEN 4 END;
$$;

CREATE OR REPLACE FUNCTION public.cmms_locations_before_write()
RETURNS TRIGGER LANGUAGE plpgsql SET search_path = public AS $$
DECLARE
  v_parent RECORD;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    -- A location keeps its place in the tree: moving a branch would silently
    -- move every asset, request and work order under it to another site.
    IF NEW.parent_id IS DISTINCT FROM OLD.parent_id OR NEW.level <> OLD.level OR NEW.site_id <> OLD.site_id THEN
      RAISE EXCEPTION 'cmms: a location cannot be moved or change level' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;

  NEW.id := COALESCE(NEW.id, gen_random_uuid());
  IF NEW.level = 'building' THEN
    NEW.site_id := NEW.id;
    RETURN NEW;
  END IF;

  SELECT l.level, l.site_id INTO v_parent
    FROM public.cmms_locations l
   WHERE l.id = NEW.parent_id AND l.company_id = NEW.company_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'cmms: parent location not found in this company' USING ERRCODE = 'foreign_key_violation';
  END IF;
  IF public.cmms_level_rank(v_parent.level) >= public.cmms_level_rank(NEW.level) THEN
    RAISE EXCEPTION 'cmms: a % cannot sit under a %', NEW.level, v_parent.level USING ERRCODE = 'check_violation';
  END IF;
  NEW.site_id := v_parent.site_id;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS cmms_locations_before_write ON public.cmms_locations;
CREATE TRIGGER cmms_locations_before_write BEFORE INSERT OR UPDATE ON public.cmms_locations
  FOR EACH ROW EXECUTE FUNCTION public.cmms_locations_before_write();

-- ---------------------------------------------------------------------
-- 4. Maintenance staff (roles + site scope + trade)
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.cmms_staff (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  employee_id UUID NOT NULL,
  roles TEXT[] NOT NULL CHECK (
    cardinality(roles) >= 1
    AND roles <@ ARRAY['requester', 'technician', 'team_lead', 'dispatcher',
                       'maintenance_manager', 'quality_approver', 'cmms_admin']::TEXT[]
  ),
  -- Building ids this person covers. Empty = every site of the company.
  scope_site_ids UUID[] NOT NULL DEFAULT '{}',
  trade_ids UUID[] NOT NULL DEFAULT '{}',
  skills TEXT[] NOT NULL DEFAULT '{}',
  -- [ { "name": "...", "expires_on": "YYYY-MM-DD" } ]
  certifications JSONB NOT NULL DEFAULT '[]'::JSONB CHECK (jsonb_typeof(certifications) = 'array'),
  backup_employee_id UUID,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  notes TEXT,
  created_by UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT cmms_staff_company_id_key UNIQUE (company_id, id),
  CONSTRAINT cmms_staff_employee_key UNIQUE (company_id, employee_id),
  CONSTRAINT cmms_staff_employee_fk FOREIGN KEY (company_id, employee_id)
    REFERENCES public.employees(company_id, id) ON DELETE CASCADE,
  CONSTRAINT cmms_staff_backup_fk FOREIGN KEY (company_id, backup_employee_id)
    REFERENCES public.employees(company_id, id) ON DELETE SET NULL (backup_employee_id),
  CONSTRAINT cmms_staff_backup_not_self CHECK (backup_employee_id IS DISTINCT FROM employee_id)
);

CREATE OR REPLACE FUNCTION public.cmms_staff_before_write()
RETURNS TRIGGER LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF EXISTS (
    SELECT s FROM unnest(NEW.scope_site_ids) s
    EXCEPT
    SELECT l.id FROM public.cmms_locations l WHERE l.company_id = NEW.company_id AND l.level = 'building'
  ) THEN
    RAISE EXCEPTION 'cmms: scope must list buildings of this company' USING ERRCODE = 'foreign_key_violation';
  END IF;
  IF EXISTS (
    SELECT t FROM unnest(NEW.trade_ids) t
    EXCEPT
    SELECT tr.id FROM public.cmms_trades tr WHERE tr.company_id = NEW.company_id
  ) THEN
    RAISE EXCEPTION 'cmms: unknown trade for this company' USING ERRCODE = 'foreign_key_violation';
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS cmms_staff_before_write ON public.cmms_staff;
CREATE TRIGGER cmms_staff_before_write BEFORE INSERT OR UPDATE ON public.cmms_staff
  FOR EACH ROW EXECUTE FUNCTION public.cmms_staff_before_write();

-- The signed-in user's maintenance roles. Empty when the module is off, the
-- user has no active staff row, or the employee has left. The company admin
-- (company_admin / admin) gets maintenance_manager + cmms_admin without a
-- row; HR roles do not — they need an explicit row.
CREATE OR REPLACE FUNCTION public.cmms_my_roles()
RETURNS TEXT[] LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT CASE WHEN NOT public.cmms_enabled() THEN '{}'::TEXT[] ELSE
    COALESCE(ARRAY(
      SELECT DISTINCT r FROM (
        SELECT unnest(s.roles) AS r
          FROM public.cmms_staff s
          JOIN public.employees e ON e.id = s.employee_id AND e.company_id = s.company_id
         WHERE s.company_id = public.current_company_id()
           AND s.employee_id = public.current_employee_id()
           AND s.is_active
           AND e.status IS DISTINCT FROM 'terminated'
        UNION ALL
        SELECT unnest(ARRAY['maintenance_manager', 'cmms_admin'])
         WHERE public.get_user_role() IN ('company_admin', 'admin')
      ) x ORDER BY 1
    ), '{}'::TEXT[])
  END;
$$;

-- The signed-in user is a current (not terminated) employee of their company.
CREATE OR REPLACE FUNCTION public.cmms_current_employee_active()
RETURNS BOOLEAN LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.employees e
     WHERE e.id = public.current_employee_id()
       AND e.company_id = public.current_company_id()
       AND e.status IS DISTINCT FROM 'terminated'
  );
$$;

-- Sites the user covers. NULL = all sites; an empty array = none.
CREATE OR REPLACE FUNCTION public.cmms_my_scope()
RETURNS UUID[] LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT CASE
    WHEN public.get_user_role() IN ('company_admin', 'admin') THEN NULL
    ELSE COALESCE(
      (SELECT CASE WHEN cardinality(s.scope_site_ids) = 0 THEN NULL ELSE s.scope_site_ids END
         FROM public.cmms_staff s
        WHERE s.company_id = public.current_company_id()
          AND s.employee_id = public.current_employee_id()
          AND s.is_active),
      CASE WHEN EXISTS (
        SELECT 1 FROM public.cmms_staff s
         WHERE s.company_id = public.current_company_id()
           AND s.employee_id = public.current_employee_id()
           AND s.is_active
      ) THEN NULL ELSE '{}'::UUID[] END
    )
  END;
$$;

-- ---------------------------------------------------------------------
-- 5. Assets, moves, downtime
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.cmms_assets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  asset_tag TEXT NOT NULL CHECK (length(btrim(asset_tag)) BETWEEN 1 AND 60),
  name TEXT NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 200),
  category_id UUID,
  location_id UUID NOT NULL,
  site_id UUID NOT NULL,
  manufacturer TEXT,
  model TEXT,
  serial_no TEXT,
  purchase_date DATE,
  install_date DATE,
  warranty_ends_on DATE,
  criticality TEXT NOT NULL DEFAULT 'medium' CHECK (criticality IN ('low', 'medium', 'high', 'critical')),
  operational_status TEXT NOT NULL DEFAULT 'operational'
    CHECK (operational_status IN ('operational', 'degraded', 'down', 'retired')),
  retired_at TIMESTAMPTZ,
  -- Running total of approved maintenance cost (kept by the cost functions).
  cumulative_cost NUMERIC(14, 2) NOT NULL DEFAULT 0,
  notes TEXT,
  created_by UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT cmms_assets_company_id_key UNIQUE (company_id, id),
  CONSTRAINT cmms_assets_tag_key UNIQUE (company_id, asset_tag),
  CONSTRAINT cmms_assets_location_fk FOREIGN KEY (company_id, location_id)
    REFERENCES public.cmms_locations(company_id, id),
  CONSTRAINT cmms_assets_site_fk FOREIGN KEY (company_id, site_id)
    REFERENCES public.cmms_locations(company_id, id),
  CONSTRAINT cmms_assets_category_fk FOREIGN KEY (company_id, category_id)
    REFERENCES public.cmms_asset_categories(company_id, id),
  CONSTRAINT cmms_assets_retired_check CHECK ((operational_status = 'retired') = (retired_at IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS idx_cmms_assets_location ON public.cmms_assets(company_id, location_id);
CREATE INDEX IF NOT EXISTS idx_cmms_assets_site_status ON public.cmms_assets(company_id, site_id, operational_status);

CREATE TABLE IF NOT EXISTS public.cmms_asset_location_history (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  asset_id UUID NOT NULL,
  from_location_id UUID,
  to_location_id UUID NOT NULL,
  moved_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  moved_by UUID,
  reason TEXT,
  CONSTRAINT cmms_asset_location_history_asset_fk FOREIGN KEY (company_id, asset_id)
    REFERENCES public.cmms_assets(company_id, id) ON DELETE CASCADE,
  CONSTRAINT cmms_asset_location_history_from_fk FOREIGN KEY (company_id, from_location_id)
    REFERENCES public.cmms_locations(company_id, id),
  CONSTRAINT cmms_asset_location_history_to_fk FOREIGN KEY (company_id, to_location_id)
    REFERENCES public.cmms_locations(company_id, id)
);
CREATE INDEX IF NOT EXISTS idx_cmms_asset_location_history_asset
  ON public.cmms_asset_location_history(company_id, asset_id, moved_at DESC);

-- The acting user and a reason can be passed for the current transaction with
-- set_config('cmms.actor_user_id', ..., true) / set_config('cmms.reason', ..., true).
CREATE OR REPLACE FUNCTION public.cmms_actor()
RETURNS UUID LANGUAGE sql STABLE SET search_path = public, auth AS $$
  SELECT COALESCE(NULLIF(current_setting('cmms.actor_user_id', true), '')::UUID, auth.uid());
$$;

CREATE OR REPLACE FUNCTION public.cmms_assets_before_write()
RETURNS TRIGGER LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF TG_OP = 'INSERT' OR NEW.location_id IS DISTINCT FROM OLD.location_id THEN
    SELECT l.site_id INTO NEW.site_id
      FROM public.cmms_locations l
     WHERE l.id = NEW.location_id AND l.company_id = NEW.company_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'cmms: location not found in this company' USING ERRCODE = 'foreign_key_violation';
    END IF;
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION public.cmms_assets_after_write()
RETURNS TRIGGER LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF TG_OP = 'INSERT' OR NEW.location_id IS DISTINCT FROM OLD.location_id THEN
    INSERT INTO public.cmms_asset_location_history (company_id, asset_id, from_location_id, to_location_id, moved_by, reason)
    VALUES (NEW.company_id, NEW.id,
            CASE WHEN TG_OP = 'UPDATE' THEN OLD.location_id END,
            NEW.location_id, public.cmms_actor(),
            NULLIF(current_setting('cmms.reason', true), ''));
  END IF;
  -- Moved to another building: its live QR code follows, so the new
  -- building's managers see it. Past requests and work orders keep the
  -- building they happened in.
  IF TG_OP = 'UPDATE' AND NEW.site_id <> OLD.site_id THEN
    UPDATE public.cmms_qr_codes q
       SET site_id = NEW.site_id
     WHERE q.company_id = NEW.company_id AND q.asset_id = NEW.id AND q.is_active;
  END IF;
  RETURN NULL;
END $$;

DROP TRIGGER IF EXISTS cmms_assets_before_write ON public.cmms_assets;
CREATE TRIGGER cmms_assets_before_write BEFORE INSERT OR UPDATE ON public.cmms_assets
  FOR EACH ROW EXECUTE FUNCTION public.cmms_assets_before_write();
DROP TRIGGER IF EXISTS cmms_assets_after_write ON public.cmms_assets;
CREATE TRIGGER cmms_assets_after_write AFTER INSERT OR UPDATE ON public.cmms_assets
  FOR EACH ROW EXECUTE FUNCTION public.cmms_assets_after_write();

-- ---------------------------------------------------------------------
-- 6. QR codes
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.cmms_qr_codes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  qr_token TEXT NOT NULL DEFAULT public.cmms_random_token() CHECK (length(qr_token) >= 32),
  location_id UUID,
  asset_id UUID,
  site_id UUID NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  rotated_from_id UUID,
  deactivated_at TIMESTAMPTZ,
  deactivated_by UUID,
  created_by UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT cmms_qr_codes_token_key UNIQUE (qr_token),
  CONSTRAINT cmms_qr_codes_company_id_key UNIQUE (company_id, id),
  CONSTRAINT cmms_qr_codes_one_target CHECK (num_nonnulls(location_id, asset_id) = 1),
  CONSTRAINT cmms_qr_codes_location_fk FOREIGN KEY (company_id, location_id)
    REFERENCES public.cmms_locations(company_id, id),
  CONSTRAINT cmms_qr_codes_asset_fk FOREIGN KEY (company_id, asset_id)
    REFERENCES public.cmms_assets(company_id, id),
  CONSTRAINT cmms_qr_codes_site_fk FOREIGN KEY (company_id, site_id)
    REFERENCES public.cmms_locations(company_id, id),
  CONSTRAINT cmms_qr_codes_rotated_fk FOREIGN KEY (company_id, rotated_from_id)
    REFERENCES public.cmms_qr_codes(company_id, id),
  CONSTRAINT cmms_qr_codes_inactive_check CHECK (is_active OR deactivated_at IS NOT NULL)
);
-- One live code per location / per asset.
CREATE UNIQUE INDEX IF NOT EXISTS cmms_qr_codes_active_location
  ON public.cmms_qr_codes(company_id, location_id) WHERE is_active AND location_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS cmms_qr_codes_active_asset
  ON public.cmms_qr_codes(company_id, asset_id) WHERE is_active AND asset_id IS NOT NULL;

CREATE OR REPLACE FUNCTION public.cmms_qr_codes_before_write()
RETURNS TRIGGER LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND (NEW.qr_token <> OLD.qr_token OR NEW.location_id IS DISTINCT FROM OLD.location_id
                           OR NEW.asset_id IS DISTINCT FROM OLD.asset_id) THEN
    RAISE EXCEPTION 'cmms: a QR code keeps its token and target; rotate it instead' USING ERRCODE = 'check_violation';
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.is_active AND NOT OLD.is_active THEN
    RAISE EXCEPTION 'cmms: a deactivated QR code cannot be reactivated' USING ERRCODE = 'check_violation';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.location_id IS NOT NULL THEN
      SELECT l.site_id INTO NEW.site_id FROM public.cmms_locations l
       WHERE l.id = NEW.location_id AND l.company_id = NEW.company_id;
    ELSE
      SELECT a.site_id INTO NEW.site_id FROM public.cmms_assets a
       WHERE a.id = NEW.asset_id AND a.company_id = NEW.company_id;
    END IF;
    IF NEW.site_id IS NULL THEN
      RAISE EXCEPTION 'cmms: QR target not found in this company' USING ERRCODE = 'foreign_key_violation';
    END IF;
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS cmms_qr_codes_before_write ON public.cmms_qr_codes;
CREATE TRIGGER cmms_qr_codes_before_write BEFORE INSERT OR UPDATE ON public.cmms_qr_codes
  FOR EACH ROW EXECUTE FUNCTION public.cmms_qr_codes_before_write();

-- ---------------------------------------------------------------------
-- 7. Numbering
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.cmms_counters (
  company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('request', 'work_order')),
  last_value INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (company_id, kind)
);

CREATE OR REPLACE FUNCTION public.cmms_next_number(p_company UUID, p_kind TEXT)
RETURNS INTEGER LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = public AS $$
  INSERT INTO public.cmms_counters AS c (company_id, kind, last_value) VALUES (p_company, p_kind, 1)
  ON CONFLICT (company_id, kind) DO UPDATE SET last_value = c.last_value + 1
  RETURNING last_value;
$$;

-- ---------------------------------------------------------------------
-- 8. Requests
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.cmms_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  request_no INTEGER NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('qr', 'staff', 'phone', 'internal')),
  qr_code_id UUID,
  location_id UUID NOT NULL,
  asset_id UUID,
  site_id UUID NOT NULL,
  description TEXT CHECK (description IS NULL OR length(description) <= 2000),
  perceived_severity TEXT NOT NULL DEFAULT 'medium'
    CHECK (perceived_severity IN ('low', 'medium', 'high', 'safety')),
  -- Kind of fault the reporter picked (plumbing, electrical, A/C...). Optional;
  -- used by the "similar request" check.
  trade_id UUID,
  -- A staff member who reported it, or a visitor's optional name/phone.
  reporter_employee_id UUID,
  reporter_name TEXT CHECK (reporter_name IS NULL OR length(reporter_name) <= 100),
  reporter_phone TEXT CHECK (reporter_phone IS NULL OR length(reporter_phone) <= 30),
  -- Hash of the sender's IP (never the IP itself), for spam review.
  submitter_fingerprint TEXT,
  tracking_token TEXT NOT NULL DEFAULT public.cmms_random_token() CHECK (length(tracking_token) >= 32),
  status TEXT NOT NULL DEFAULT 'new'
    CHECK (status IN ('new', 'under_review', 'in_progress', 'resolved', 'rejected')),
  possible_duplicate_of UUID,
  rejection_reason TEXT,
  rejected_at TIMESTAMPTZ,
  rejected_by UUID,
  resolved_at TIMESTAMPTZ,
  created_by UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT cmms_requests_company_id_key UNIQUE (company_id, id),
  CONSTRAINT cmms_requests_no_key UNIQUE (company_id, request_no),
  CONSTRAINT cmms_requests_tracking_key UNIQUE (tracking_token),
  CONSTRAINT cmms_requests_qr_fk FOREIGN KEY (company_id, qr_code_id)
    REFERENCES public.cmms_qr_codes(company_id, id),
  CONSTRAINT cmms_requests_location_fk FOREIGN KEY (company_id, location_id)
    REFERENCES public.cmms_locations(company_id, id),
  CONSTRAINT cmms_requests_asset_fk FOREIGN KEY (company_id, asset_id)
    REFERENCES public.cmms_assets(company_id, id),
  CONSTRAINT cmms_requests_site_fk FOREIGN KEY (company_id, site_id)
    REFERENCES public.cmms_locations(company_id, id),
  CONSTRAINT cmms_requests_trade_fk FOREIGN KEY (company_id, trade_id)
    REFERENCES public.cmms_trades(company_id, id),
  CONSTRAINT cmms_requests_reporter_fk FOREIGN KEY (company_id, reporter_employee_id)
    REFERENCES public.employees(company_id, id) ON DELETE SET NULL (reporter_employee_id),
  CONSTRAINT cmms_requests_duplicate_fk FOREIGN KEY (company_id, possible_duplicate_of)
    REFERENCES public.cmms_requests(company_id, id),
  CONSTRAINT cmms_requests_rejected_check CHECK (
    status <> 'rejected' OR (rejected_at IS NOT NULL AND length(btrim(COALESCE(rejection_reason, ''))) > 0)
  ),
  CONSTRAINT cmms_requests_qr_source_check CHECK (source <> 'qr' OR qr_code_id IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS idx_cmms_requests_site_status ON public.cmms_requests(company_id, site_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_cmms_requests_location_recent ON public.cmms_requests(company_id, location_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_cmms_requests_similar ON public.cmms_requests(company_id, location_id, trade_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_cmms_requests_reporter ON public.cmms_requests(company_id, reporter_employee_id)
  WHERE reporter_employee_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_cmms_requests_asset_recent ON public.cmms_requests(company_id, asset_id, created_at DESC)
  WHERE asset_id IS NOT NULL;

-- ---------------------------------------------------------------------
-- 9. Work orders
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.cmms_work_orders (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  wo_no INTEGER NOT NULL,
  title TEXT NOT NULL CHECK (length(btrim(title)) BETWEEN 1 AND 200),
  description TEXT CHECK (description IS NULL OR length(description) <= 4000),
  origin TEXT NOT NULL CHECK (origin IN ('request', 'manual', 'follow_up')),
  location_id UUID NOT NULL,
  asset_id UUID,
  site_id UUID NOT NULL,
  trade_id UUID,
  priority TEXT NOT NULL CHECK (priority IN ('P1', 'P2', 'P3', 'P4')),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN (
    'pending_approval', 'open', 'in_progress', 'on_hold', 'pending_verification', 'closed', 'cancelled'
  )),
  financial_status TEXT NOT NULL DEFAULT 'none'
    CHECK (financial_status IN ('none', 'estimated', 'actual', 'approved', 'finalized')),
  -- Optimistic lock: every state change bumps it; a stale write is refused.
  version INTEGER NOT NULL DEFAULT 1,
  current_cycle_no INTEGER NOT NULL DEFAULT 1 CHECK (current_cycle_no >= 1),
  reopen_count INTEGER NOT NULL DEFAULT 0 CHECK (reopen_count >= 0),
  is_temporary_fix BOOLEAN NOT NULL DEFAULT FALSE,
  parent_wo_id UUID,
  -- Timeline (kept from 1A so 1B can compute response / restoration / MTTR).
  approved_at TIMESTAMPTZ,
  first_assigned_at TIMESTAMPTZ,
  first_response_at TIMESTAMPTZ,
  work_started_at TIMESTAMPTZ,
  work_completed_at TIMESTAMPTZ,
  verified_at TIMESTAMPTZ,
  closed_at TIMESTAMPTZ,
  cancelled_at TIMESTAMPTZ,
  cancel_reason TEXT,
  -- Filled from 1B (SLA engine).
  response_due_at TIMESTAMPTZ,
  restoration_due_at TIMESTAMPTZ,
  response_breached BOOLEAN,
  restoration_breached BOOLEAN,
  original_sla_breached BOOLEAN NOT NULL DEFAULT FALSE,
  created_by UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT cmms_work_orders_company_id_key UNIQUE (company_id, id),
  CONSTRAINT cmms_work_orders_no_key UNIQUE (company_id, wo_no),
  CONSTRAINT cmms_work_orders_location_fk FOREIGN KEY (company_id, location_id)
    REFERENCES public.cmms_locations(company_id, id),
  CONSTRAINT cmms_work_orders_asset_fk FOREIGN KEY (company_id, asset_id)
    REFERENCES public.cmms_assets(company_id, id),
  CONSTRAINT cmms_work_orders_site_fk FOREIGN KEY (company_id, site_id)
    REFERENCES public.cmms_locations(company_id, id),
  CONSTRAINT cmms_work_orders_trade_fk FOREIGN KEY (company_id, trade_id)
    REFERENCES public.cmms_trades(company_id, id),
  CONSTRAINT cmms_work_orders_parent_fk FOREIGN KEY (company_id, parent_wo_id)
    REFERENCES public.cmms_work_orders(company_id, id),
  CONSTRAINT cmms_work_orders_cancel_check CHECK (
    status <> 'cancelled' OR (cancelled_at IS NOT NULL AND length(btrim(COALESCE(cancel_reason, ''))) > 0)
  ),
  CONSTRAINT cmms_work_orders_closed_check CHECK (status <> 'closed' OR closed_at IS NOT NULL),
  CONSTRAINT cmms_work_orders_follow_up_check CHECK (origin <> 'follow_up' OR parent_wo_id IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS idx_cmms_work_orders_site_status ON public.cmms_work_orders(company_id, site_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_cmms_work_orders_asset ON public.cmms_work_orders(company_id, asset_id, created_at DESC)
  WHERE asset_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_cmms_work_orders_open_priority ON public.cmms_work_orders(company_id, priority, created_at)
  WHERE status NOT IN ('closed', 'cancelled');

-- Requests and work orders: number, location from the asset, site from the location.
CREATE OR REPLACE FUNCTION public.cmms_tickets_before_write()
RETURNS TRIGGER LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF TG_TABLE_NAME = 'cmms_requests' THEN
      IF NEW.request_no IS NULL THEN
        NEW.request_no := public.cmms_next_number(NEW.company_id, 'request');
      END IF;
    ELSE
      IF NEW.wo_no IS NULL THEN
        NEW.wo_no := public.cmms_next_number(NEW.company_id, 'work_order');
      END IF;
    END IF;
    IF NEW.location_id IS NULL AND NEW.asset_id IS NOT NULL THEN
      SELECT a.location_id INTO NEW.location_id FROM public.cmms_assets a
       WHERE a.id = NEW.asset_id AND a.company_id = NEW.company_id;
    END IF;
  END IF;
  IF TG_OP = 'INSERT' OR NEW.location_id IS DISTINCT FROM OLD.location_id THEN
    SELECT l.site_id INTO NEW.site_id FROM public.cmms_locations l
     WHERE l.id = NEW.location_id AND l.company_id = NEW.company_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'cmms: location not found in this company' USING ERRCODE = 'foreign_key_violation';
    END IF;
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS cmms_requests_before_write ON public.cmms_requests;
CREATE TRIGGER cmms_requests_before_write BEFORE INSERT OR UPDATE ON public.cmms_requests
  FOR EACH ROW EXECUTE FUNCTION public.cmms_tickets_before_write();
DROP TRIGGER IF EXISTS cmms_work_orders_before_write ON public.cmms_work_orders;
CREATE TRIGGER cmms_work_orders_before_write BEFORE INSERT OR UPDATE ON public.cmms_work_orders
  FOR EACH ROW EXECUTE FUNCTION public.cmms_tickets_before_write();

CREATE TABLE IF NOT EXISTS public.cmms_request_work_orders (
  company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  request_id UUID NOT NULL,
  work_order_id UUID NOT NULL,
  relation_role TEXT NOT NULL CHECK (relation_role IN ('primary', 'secondary')),
  linked_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  linked_by UUID,
  PRIMARY KEY (request_id, work_order_id),
  CONSTRAINT cmms_request_work_orders_request_fk FOREIGN KEY (company_id, request_id)
    REFERENCES public.cmms_requests(company_id, id),
  CONSTRAINT cmms_request_work_orders_wo_fk FOREIGN KEY (company_id, work_order_id)
    REFERENCES public.cmms_work_orders(company_id, id)
);
CREATE INDEX IF NOT EXISTS idx_cmms_request_work_orders_wo ON public.cmms_request_work_orders(company_id, work_order_id);

CREATE TABLE IF NOT EXISTS public.cmms_wo_cycles (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  work_order_id UUID NOT NULL,
  cycle_no INTEGER NOT NULL CHECK (cycle_no >= 1),
  status TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'pending_verification', 'approved', 'rejected', 'reopened', 'cancelled')),
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  work_started_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  verified_at TIMESTAMPTZ,
  verified_by UUID,
  -- Why this cycle was rejected or reopened.
  outcome_reason TEXT,
  completion_note TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT cmms_wo_cycles_company_id_key UNIQUE (company_id, id),
  CONSTRAINT cmms_wo_cycles_no_key UNIQUE (work_order_id, cycle_no),
  CONSTRAINT cmms_wo_cycles_wo_fk FOREIGN KEY (company_id, work_order_id)
    REFERENCES public.cmms_work_orders(company_id, id),
  CONSTRAINT cmms_wo_cycles_reason_check CHECK (
    status NOT IN ('rejected', 'reopened') OR length(btrim(COALESCE(outcome_reason, ''))) > 0
  )
);
-- At most one live cycle per work order.
CREATE UNIQUE INDEX IF NOT EXISTS cmms_wo_cycles_one_live
  ON public.cmms_wo_cycles(work_order_id) WHERE status IN ('active', 'pending_verification');

CREATE TABLE IF NOT EXISTS public.cmms_wo_assignments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  work_order_id UUID NOT NULL,
  employee_id UUID NOT NULL,
  assignment_role TEXT NOT NULL DEFAULT 'lead' CHECK (assignment_role IN ('lead', 'member')),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'declined', 'reassigned', 'released')),
  decline_reason TEXT,
  -- Assigned outside the normal availability rules (manager only, reason required).
  is_override BOOLEAN NOT NULL DEFAULT FALSE,
  override_reason TEXT,
  assigned_by UUID,
  assigned_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  responded_at TIMESTAMPTZ,
  ended_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT cmms_wo_assignments_company_id_key UNIQUE (company_id, id),
  CONSTRAINT cmms_wo_assignments_wo_fk FOREIGN KEY (company_id, work_order_id)
    REFERENCES public.cmms_work_orders(company_id, id),
  CONSTRAINT cmms_wo_assignments_employee_fk FOREIGN KEY (company_id, employee_id)
    REFERENCES public.employees(company_id, id),
  CONSTRAINT cmms_wo_assignments_decline_check CHECK (
    status <> 'declined' OR length(btrim(COALESCE(decline_reason, ''))) > 0
  ),
  CONSTRAINT cmms_wo_assignments_override_check CHECK (
    NOT is_override OR length(btrim(COALESCE(override_reason, ''))) > 0
  )
);
-- One live assignment per person per work order; one live lead per work order.
CREATE UNIQUE INDEX IF NOT EXISTS cmms_wo_assignments_live_person
  ON public.cmms_wo_assignments(work_order_id, employee_id) WHERE status IN ('pending', 'accepted');
CREATE UNIQUE INDEX IF NOT EXISTS cmms_wo_assignments_live_lead
  ON public.cmms_wo_assignments(work_order_id) WHERE status IN ('pending', 'accepted') AND assignment_role = 'lead';
CREATE INDEX IF NOT EXISTS idx_cmms_wo_assignments_wo_employee
  ON public.cmms_wo_assignments(work_order_id, employee_id);
CREATE INDEX IF NOT EXISTS idx_cmms_wo_assignments_employee_live
  ON public.cmms_wo_assignments(company_id, employee_id) WHERE status IN ('pending', 'accepted');

-- Work sessions: real time a technician spent on the job.
CREATE TABLE IF NOT EXISTS public.cmms_wo_work_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  work_order_id UUID NOT NULL,
  cycle_no INTEGER NOT NULL CHECK (cycle_no >= 1),
  employee_id UUID NOT NULL,
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ended_at TIMESTAMPTZ,
  duration_minutes INTEGER GENERATED ALWAYS AS (
    CASE WHEN ended_at IS NULL THEN NULL
         ELSE CEIL(EXTRACT(EPOCH FROM (ended_at - started_at)) / 60.0)::INTEGER END
  ) STORED,
  end_reason TEXT CHECK (end_reason IS NULL OR end_reason IN (
    'manual', 'shift_end', 'reassigned', 'wo_completed', 'wo_on_hold', 'wo_cancelled', 'system'
  )),
  summary_note TEXT,
  -- Sent by the phone so a retried request never creates a second session.
  client_event_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT cmms_wo_work_logs_company_id_key UNIQUE (company_id, id),
  CONSTRAINT cmms_wo_work_logs_wo_fk FOREIGN KEY (company_id, work_order_id)
    REFERENCES public.cmms_work_orders(company_id, id),
  CONSTRAINT cmms_wo_work_logs_cycle_fk FOREIGN KEY (work_order_id, cycle_no)
    REFERENCES public.cmms_wo_cycles(work_order_id, cycle_no),
  CONSTRAINT cmms_wo_work_logs_employee_fk FOREIGN KEY (company_id, employee_id)
    REFERENCES public.employees(company_id, id),
  CONSTRAINT cmms_wo_work_logs_time_check CHECK (ended_at IS NULL OR ended_at >= started_at),
  CONSTRAINT cmms_wo_work_logs_end_check CHECK ((ended_at IS NULL) = (end_reason IS NULL))
);
-- A technician can have only one running session at a time, across all work orders.
CREATE UNIQUE INDEX IF NOT EXISTS cmms_wo_work_logs_one_running
  ON public.cmms_wo_work_logs(company_id, employee_id) WHERE ended_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS cmms_wo_work_logs_client_event
  ON public.cmms_wo_work_logs(company_id, client_event_id) WHERE client_event_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_cmms_wo_work_logs_wo ON public.cmms_wo_work_logs(company_id, work_order_id, started_at);

-- Labour price of each session, kept apart from the session itself so a rate
-- taken from a salary is never readable by maintenance-only roles.
CREATE TABLE IF NOT EXISTS public.cmms_wo_labor_costs (
  work_log_id UUID PRIMARY KEY,
  company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  hourly_rate_snapshot NUMERIC(10, 2) NOT NULL CHECK (hourly_rate_snapshot >= 0),
  rate_source TEXT NOT NULL CHECK (rate_source IN ('default', 'trade', 'actual_salary')),
  currency TEXT NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  -- Rate to the company currency when the session was priced.
  exchange_rate_snapshot NUMERIC(18, 8) NOT NULL DEFAULT 1 CHECK (exchange_rate_snapshot > 0),
  -- Filled when the session ends.
  labor_cost NUMERIC(12, 2) CHECK (labor_cost IS NULL OR labor_cost >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT cmms_wo_labor_costs_log_fk FOREIGN KEY (company_id, work_log_id)
    REFERENCES public.cmms_wo_work_logs(company_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS public.cmms_wo_holds (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  work_order_id UUID NOT NULL,
  cycle_no INTEGER NOT NULL CHECK (cycle_no >= 1),
  reason_id UUID NOT NULL,
  note TEXT,
  -- Frozen from the reason when the hold starts, so editing a reason later
  -- never changes past SLA figures.
  pauses_sla BOOLEAN NOT NULL,
  approval_status TEXT NOT NULL DEFAULT 'not_required'
    CHECK (approval_status IN ('not_required', 'pending', 'approved', 'rejected')),
  approved_by UUID,
  approved_at TIMESTAMPTZ,
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ended_at TIMESTAMPTZ,
  requested_by UUID,
  ended_by UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT cmms_wo_holds_company_id_key UNIQUE (company_id, id),
  CONSTRAINT cmms_wo_holds_wo_fk FOREIGN KEY (company_id, work_order_id)
    REFERENCES public.cmms_work_orders(company_id, id),
  CONSTRAINT cmms_wo_holds_cycle_fk FOREIGN KEY (work_order_id, cycle_no)
    REFERENCES public.cmms_wo_cycles(work_order_id, cycle_no),
  CONSTRAINT cmms_wo_holds_reason_fk FOREIGN KEY (company_id, reason_id)
    REFERENCES public.cmms_hold_reasons(company_id, id),
  CONSTRAINT cmms_wo_holds_time_check CHECK (ended_at IS NULL OR ended_at >= started_at)
);
CREATE UNIQUE INDEX IF NOT EXISTS cmms_wo_holds_one_open
  ON public.cmms_wo_holds(work_order_id) WHERE ended_at IS NULL;

-- Parts, outside services (contractor invoices in 1A) and other expenses.
CREATE TABLE IF NOT EXISTS public.cmms_wo_costs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  work_order_id UUID NOT NULL,
  cycle_no INTEGER NOT NULL CHECK (cycle_no >= 1),
  kind TEXT NOT NULL CHECK (kind IN ('part', 'external_service', 'other_expense')),
  description TEXT NOT NULL CHECK (length(btrim(description)) BETWEEN 1 AND 300),
  part_no TEXT,
  vendor_name TEXT,
  invoice_no TEXT,
  quantity NUMERIC(12, 3) NOT NULL DEFAULT 1 CHECK (quantity > 0),
  unit_cost NUMERIC(12, 2) CHECK (unit_cost IS NULL OR unit_cost >= 0),
  amount NUMERIC(14, 2) GENERATED ALWAYS AS (ROUND(quantity * unit_cost, 2)) STORED,
  currency TEXT NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  -- Rate to the company currency when the line was recorded.
  exchange_rate_snapshot NUMERIC(18, 8) NOT NULL DEFAULT 1 CHECK (exchange_rate_snapshot > 0),
  stage TEXT NOT NULL DEFAULT 'estimated' CHECK (stage IN ('estimated', 'actual', 'approved', 'finalized')),
  requested_by UUID,
  recorded_by UUID,
  approved_by UUID,
  approved_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT cmms_wo_costs_company_id_key UNIQUE (company_id, id),
  CONSTRAINT cmms_wo_costs_wo_fk FOREIGN KEY (company_id, work_order_id)
    REFERENCES public.cmms_work_orders(company_id, id),
  CONSTRAINT cmms_wo_costs_cycle_fk FOREIGN KEY (work_order_id, cycle_no)
    REFERENCES public.cmms_wo_cycles(work_order_id, cycle_no),
  CONSTRAINT cmms_wo_costs_approved_check CHECK (
    stage NOT IN ('approved', 'finalized') OR (approved_at IS NOT NULL AND unit_cost IS NOT NULL)
  ),
  CONSTRAINT cmms_wo_costs_vendor_check CHECK (kind <> 'external_service' OR length(btrim(COALESCE(vendor_name, ''))) > 0)
);
CREATE INDEX IF NOT EXISTS idx_cmms_wo_costs_wo ON public.cmms_wo_costs(company_id, work_order_id);

CREATE TABLE IF NOT EXISTS public.cmms_wo_checklists (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  work_order_id UUID NOT NULL,
  cycle_no INTEGER NOT NULL CHECK (cycle_no >= 1),
  template_id UUID,
  name TEXT NOT NULL,
  -- Copy of the template items plus results:
  -- [ { id, label, required, done, done_at, done_by, note } ]
  items JSONB NOT NULL DEFAULT '[]'::JSONB CHECK (jsonb_typeof(items) = 'array'),
  completed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT cmms_wo_checklists_wo_fk FOREIGN KEY (company_id, work_order_id)
    REFERENCES public.cmms_work_orders(company_id, id),
  CONSTRAINT cmms_wo_checklists_cycle_fk FOREIGN KEY (work_order_id, cycle_no)
    REFERENCES public.cmms_wo_cycles(work_order_id, cycle_no),
  CONSTRAINT cmms_wo_checklists_template_fk FOREIGN KEY (company_id, template_id)
    REFERENCES public.cmms_checklist_templates(company_id, id)
);
CREATE INDEX IF NOT EXISTS idx_cmms_wo_checklists_wo ON public.cmms_wo_checklists(company_id, work_order_id, cycle_no);

-- Downtime events (independent of work-order status).
CREATE TABLE IF NOT EXISTS public.cmms_asset_downtime_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  asset_id UUID NOT NULL,
  work_order_id UUID,
  kind TEXT NOT NULL CHECK (kind IN ('full_outage', 'degraded')),
  source TEXT NOT NULL CHECK (source IN ('manual', 'request', 'work_order')),
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ended_at TIMESTAMPTZ,
  reason TEXT,
  opened_by UUID,
  closed_by UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT cmms_asset_downtime_logs_asset_fk FOREIGN KEY (company_id, asset_id)
    REFERENCES public.cmms_assets(company_id, id),
  CONSTRAINT cmms_asset_downtime_logs_wo_fk FOREIGN KEY (company_id, work_order_id)
    REFERENCES public.cmms_work_orders(company_id, id),
  CONSTRAINT cmms_asset_downtime_logs_time_check CHECK (ended_at IS NULL OR ended_at >= started_at)
);
CREATE UNIQUE INDEX IF NOT EXISTS cmms_asset_downtime_logs_one_open
  ON public.cmms_asset_downtime_logs(company_id, asset_id) WHERE ended_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_cmms_asset_downtime_logs_asset
  ON public.cmms_asset_downtime_logs(company_id, asset_id, started_at DESC);

-- ---------------------------------------------------------------------
-- 10. Attachments, comments
-- ---------------------------------------------------------------------
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES ('cmms-attachments', 'cmms-attachments', false, 10485760, ARRAY[
  'image/jpeg', 'image/png', 'image/webp',
  'audio/webm', 'audio/ogg', 'audio/mp4', 'audio/mpeg', 'audio/aac',
  'application/pdf'
])
ON CONFLICT (id) DO UPDATE
  SET public = false,
      file_size_limit = EXCLUDED.file_size_limit,
      allowed_mime_types = EXCLUDED.allowed_mime_types;
-- No storage policy is granted: the API uploads and serves files with
-- short-lived signed URLs after its own checks.

CREATE TABLE IF NOT EXISTS public.cmms_attachments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  request_id UUID,
  work_order_id UUID,
  cycle_no INTEGER CHECK (cycle_no IS NULL OR cycle_no >= 1),
  cost_id UUID,
  storage_path TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('photo', 'voice', 'document')),
  tag TEXT NOT NULL DEFAULT 'other' CHECK (tag IN ('before', 'after', 'part', 'invoice', 'report', 'other')),
  mime_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL CHECK (size_bytes > 0 AND size_bytes <= 10485760),
  uploaded_by UUID,
  uploaded_by_employee_id UUID,
  -- Sent from the public QR page (no account).
  is_public_upload BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT cmms_attachments_path_key UNIQUE (storage_path),
  CONSTRAINT cmms_attachments_path_check CHECK (storage_path LIKE company_id::TEXT || '/%'),
  CONSTRAINT cmms_attachments_target_check CHECK (num_nonnulls(request_id, work_order_id) >= 1),
  CONSTRAINT cmms_attachments_public_check CHECK (NOT is_public_upload OR kind IN ('photo', 'voice')),
  CONSTRAINT cmms_attachments_request_fk FOREIGN KEY (company_id, request_id)
    REFERENCES public.cmms_requests(company_id, id),
  CONSTRAINT cmms_attachments_wo_fk FOREIGN KEY (company_id, work_order_id)
    REFERENCES public.cmms_work_orders(company_id, id),
  CONSTRAINT cmms_attachments_cost_fk FOREIGN KEY (company_id, cost_id)
    REFERENCES public.cmms_wo_costs(company_id, id),
  CONSTRAINT cmms_attachments_employee_fk FOREIGN KEY (company_id, uploaded_by_employee_id)
    REFERENCES public.employees(company_id, id) ON DELETE SET NULL (uploaded_by_employee_id)
);
CREATE INDEX IF NOT EXISTS idx_cmms_attachments_request ON public.cmms_attachments(company_id, request_id)
  WHERE request_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_cmms_attachments_wo ON public.cmms_attachments(company_id, work_order_id, cycle_no)
  WHERE work_order_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.cmms_comments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  work_order_id UUID NOT NULL,
  author_user_id UUID,
  author_employee_id UUID,
  body TEXT NOT NULL CHECK (length(btrim(body)) BETWEEN 1 AND 4000),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT cmms_comments_wo_fk FOREIGN KEY (company_id, work_order_id)
    REFERENCES public.cmms_work_orders(company_id, id),
  CONSTRAINT cmms_comments_employee_fk FOREIGN KEY (company_id, author_employee_id)
    REFERENCES public.employees(company_id, id) ON DELETE SET NULL (author_employee_id)
);
CREATE INDEX IF NOT EXISTS idx_cmms_comments_wo ON public.cmms_comments(company_id, work_order_id, created_at);

-- ---------------------------------------------------------------------
-- 11. Audit (append-only), idempotency, public rate limits
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.cmms_audit_logs (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  entity_type TEXT NOT NULL CHECK (entity_type IN (
    'request', 'work_order', 'assignment', 'work_log', 'hold', 'cost', 'asset', 'location',
    'qr_code', 'staff', 'settings', 'downtime', 'checklist', 'addon'
  )),
  entity_id UUID,
  -- The work order this belongs to, when there is one (for the timeline).
  work_order_id UUID,
  action TEXT NOT NULL CHECK (length(action) BETWEEN 1 AND 60),
  actor_user_id UUID,
  actor_employee_id UUID,
  reason TEXT,
  before JSONB,
  after JSONB,
  idempotency_key TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_cmms_audit_logs_entity ON public.cmms_audit_logs(company_id, entity_type, entity_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_cmms_audit_logs_wo ON public.cmms_audit_logs(company_id, work_order_id, created_at DESC)
  WHERE work_order_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_cmms_audit_logs_recent ON public.cmms_audit_logs(company_id, created_at DESC);

CREATE OR REPLACE FUNCTION public.cmms_audit_logs_immutable()
RETURNS TRIGGER LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  -- The only delete allowed is the cascade when the company itself is removed.
  IF TG_OP = 'DELETE' THEN
    IF NOT EXISTS (SELECT 1 FROM public.companies c WHERE c.id = OLD.company_id) THEN
      RETURN OLD;
    END IF;
  END IF;
  RAISE EXCEPTION 'cmms_audit_logs is append-only' USING ERRCODE = 'insufficient_privilege';
END $$;

DROP TRIGGER IF EXISTS cmms_audit_logs_immutable ON public.cmms_audit_logs;
CREATE TRIGGER cmms_audit_logs_immutable BEFORE UPDATE OR DELETE ON public.cmms_audit_logs
  FOR EACH ROW EXECUTE FUNCTION public.cmms_audit_logs_immutable();
DROP TRIGGER IF EXISTS cmms_audit_logs_no_truncate ON public.cmms_audit_logs;
CREATE TRIGGER cmms_audit_logs_no_truncate BEFORE TRUNCATE ON public.cmms_audit_logs
  FOR EACH STATEMENT EXECUTE FUNCTION public.cmms_audit_logs_immutable();

CREATE TABLE IF NOT EXISTS public.cmms_idempotency_keys (
  company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  idempotency_key TEXT NOT NULL CHECK (length(idempotency_key) BETWEEN 8 AND 200),
  operation TEXT NOT NULL,
  actor_user_id UUID,
  result JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (company_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS idx_cmms_idempotency_keys_created ON public.cmms_idempotency_keys(created_at);

-- Counters for the public pages: one row per (bucket, time window).
-- bucket is e.g. 'ip:<hash>' or 'qr:<token id>' — never a raw IP.
CREATE TABLE IF NOT EXISTS public.cmms_public_rate_limits (
  bucket TEXT NOT NULL CHECK (length(bucket) BETWEEN 1 AND 200),
  window_start TIMESTAMPTZ NOT NULL,
  hits INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (bucket, window_start)
);
CREATE INDEX IF NOT EXISTS idx_cmms_public_rate_limits_window ON public.cmms_public_rate_limits(window_start);

-- Count one hit; TRUE when it is within the limit.
CREATE OR REPLACE FUNCTION public.cmms_rate_limit_hit(p_bucket TEXT, p_window_seconds INTEGER, p_max INTEGER)
RETURNS BOOLEAN LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_window TIMESTAMPTZ := to_timestamp(floor(EXTRACT(EPOCH FROM NOW()) / p_window_seconds) * p_window_seconds);
  v_hits INTEGER;
BEGIN
  IF p_window_seconds < 1 OR p_max < 1 THEN
    RAISE EXCEPTION 'cmms: bad rate limit' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  INSERT INTO public.cmms_public_rate_limits AS r (bucket, window_start, hits) VALUES (p_bucket, v_window, 1)
  ON CONFLICT (bucket, window_start) DO UPDATE SET hits = r.hits + 1
  RETURNING hits INTO v_hits;
  RETURN v_hits <= p_max;
END $$;

-- Old windows and keys; called from the scheduled maintenance job.
CREATE OR REPLACE FUNCTION public.cmms_housekeeping()
RETURNS VOID LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = public AS $$
  DELETE FROM public.cmms_public_rate_limits WHERE window_start < NOW() - INTERVAL '1 day';
  DELETE FROM public.cmms_idempotency_keys WHERE created_at < NOW() - INTERVAL '30 days';
$$;

-- ---------------------------------------------------------------------
-- 12. Read-only views over HR — not in the standalone product
-- ---------------------------------------------------------------------
-- (cmms_hr_employees_v, cmms_hr_leaves_v, cmms_hr_attendance_v in the HR
-- system. People are read from public.employees directly.)

-- ---------------------------------------------------------------------
-- 13. Shared triggers: updated_at, company_id never changes
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.cmms_lock_company()
RETURNS TRIGGER LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF NEW.company_id <> OLD.company_id THEN
    RAISE EXCEPTION 'cmms: company_id cannot change' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

DO $$
DECLARE
  t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'company_addons', 'cmms_settings', 'cmms_trades', 'cmms_asset_categories', 'cmms_hold_reasons',
    'cmms_checklist_templates', 'cmms_locations', 'cmms_staff', 'cmms_assets', 'cmms_qr_codes',
    'cmms_requests', 'cmms_work_orders', 'cmms_wo_cycles', 'cmms_wo_assignments', 'cmms_wo_work_logs',
    'cmms_wo_labor_costs', 'cmms_wo_holds', 'cmms_wo_costs', 'cmms_wo_checklists', 'cmms_asset_downtime_logs'
  ] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS %I ON public.%I', t || '_updated_at', t);
    EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE ON public.%I FOR EACH ROW EXECUTE FUNCTION update_updated_at_column()',
                   t || '_updated_at', t);
  END LOOP;

  FOREACH t IN ARRAY ARRAY[
    'company_addons', 'cmms_trades', 'cmms_asset_categories', 'cmms_hold_reasons', 'cmms_checklist_templates',
    'cmms_locations', 'cmms_staff', 'cmms_assets', 'cmms_asset_location_history', 'cmms_qr_codes',
    'cmms_requests', 'cmms_work_orders', 'cmms_request_work_orders', 'cmms_wo_cycles', 'cmms_wo_assignments',
    'cmms_wo_work_logs', 'cmms_wo_labor_costs', 'cmms_wo_holds', 'cmms_wo_costs', 'cmms_wo_checklists',
    'cmms_asset_downtime_logs', 'cmms_attachments', 'cmms_comments', 'cmms_idempotency_keys'
  ] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS %I ON public.%I', t || '_lock_company', t);
    EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE OF company_id ON public.%I FOR EACH ROW EXECUTE FUNCTION public.cmms_lock_company()',
                   t || '_lock_company', t);
  END LOOP;
END $$;

-- ---------------------------------------------------------------------
-- 14. Row security
-- ---------------------------------------------------------------------
-- Readers: "managers" = maintenance_manager, cmms_admin, dispatcher,
-- quality_approver, team_lead — they see everything in their sites.
-- A technician sees work orders they are (or were) assigned to, and what
-- hangs off them. A requester sees the requests they sent.
-- Nobody signed in may write directly; the API writes after its checks.
DO $$
DECLARE
  t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'company_addons', 'cmms_settings', 'cmms_trades', 'cmms_asset_categories', 'cmms_hold_reasons',
    'cmms_checklist_templates', 'cmms_locations', 'cmms_staff', 'cmms_assets', 'cmms_asset_location_history',
    'cmms_qr_codes', 'cmms_counters', 'cmms_requests', 'cmms_work_orders', 'cmms_request_work_orders',
    'cmms_wo_cycles', 'cmms_wo_assignments', 'cmms_wo_work_logs', 'cmms_wo_labor_costs', 'cmms_wo_holds',
    'cmms_wo_costs', 'cmms_wo_checklists', 'cmms_asset_downtime_logs', 'cmms_attachments', 'cmms_comments',
    'cmms_audit_logs', 'cmms_idempotency_keys', 'cmms_public_rate_limits'
  ] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
  END LOOP;
END $$;

-- Add-ons: the company sees its own; only the system owner changes them.
DROP POLICY IF EXISTS "company_addons_select" ON public.company_addons;
CREATE POLICY "company_addons_select" ON public.company_addons
  FOR SELECT USING ((SELECT is_system_owner()) OR company_id = (SELECT current_company_id()));
DROP POLICY IF EXISTS "company_addons_owner_write" ON public.company_addons;
CREATE POLICY "company_addons_owner_write" ON public.company_addons
  FOR ALL USING ((SELECT is_system_owner())) WITH CHECK ((SELECT is_system_owner()));

-- Reference lists: anyone with a maintenance role in the company.
DO $$
DECLARE
  t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['cmms_settings', 'cmms_trades', 'cmms_asset_categories', 'cmms_hold_reasons',
                           'cmms_checklist_templates'] LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', t || '_select', t);
    EXECUTE format($p$CREATE POLICY %I ON public.%I FOR SELECT USING (
      (SELECT is_system_owner())
      OR (company_id = (SELECT current_company_id()) AND cardinality((SELECT public.cmms_my_roles())) > 0)
    )$p$, t || '_select', t);
  END LOOP;
END $$;

-- Locations, assets: any maintenance role, within their sites.
DO $$
DECLARE
  t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['cmms_locations', 'cmms_assets'] LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', t || '_select', t);
    EXECUTE format($p$CREATE POLICY %I ON public.%I FOR SELECT USING (
      (SELECT is_system_owner())
      OR (company_id = (SELECT current_company_id())
          AND cardinality((SELECT public.cmms_my_roles())) > 0
          AND ((SELECT public.cmms_my_scope()) IS NULL OR site_id = ANY ((SELECT public.cmms_my_scope())::UUID[])))
    )$p$, t || '_select', t);
  END LOOP;
END $$;

-- Asset history and downtime: whoever can see the asset.
DO $$
DECLARE
  t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['cmms_asset_location_history', 'cmms_asset_downtime_logs'] LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', t || '_select', t);
    EXECUTE format($p$CREATE POLICY %I ON public.%I FOR SELECT USING (
      (SELECT is_system_owner())
      OR (company_id = (SELECT current_company_id())
          AND EXISTS (SELECT 1 FROM public.cmms_assets a WHERE a.id = %I.asset_id AND a.company_id = %I.company_id))
    )$p$, t || '_select', t, t, t);
  END LOOP;
END $$;

-- QR codes: managers within their sites.
DROP POLICY IF EXISTS "cmms_qr_codes_select" ON public.cmms_qr_codes;
CREATE POLICY "cmms_qr_codes_select" ON public.cmms_qr_codes
  FOR SELECT USING (
    (SELECT is_system_owner())
    OR (company_id = (SELECT current_company_id())
        AND (SELECT public.cmms_my_roles())
            && ARRAY['maintenance_manager', 'cmms_admin', 'dispatcher', 'quality_approver', 'team_lead']::TEXT[]
        AND ((SELECT public.cmms_my_scope()) IS NULL OR site_id = ANY ((SELECT public.cmms_my_scope())::UUID[])))
  );

-- Staff: your own row; managers see everyone in the company.
DROP POLICY IF EXISTS "cmms_staff_select" ON public.cmms_staff;
CREATE POLICY "cmms_staff_select" ON public.cmms_staff
  FOR SELECT USING (
    (SELECT is_system_owner())
    OR (company_id = (SELECT current_company_id())
        AND (SELECT public.cmms_enabled())
        AND (employee_id = (SELECT current_employee_id())
             OR (SELECT public.cmms_my_roles())
                && ARRAY['maintenance_manager', 'cmms_admin', 'dispatcher', 'quality_approver', 'team_lead']::TEXT[]))
  );

-- Is the signed-in employee (or were they) assigned to this work order?
-- Declined assignments do not count. A definer function, so the work-order
-- policy does not read the assignment policy, which reads work orders (that
-- would be a policy loop). One index lookup per row.
CREATE OR REPLACE FUNCTION public.cmms_is_assigned_wo(p_wo_id UUID)
RETURNS BOOLEAN LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.cmms_wo_assignments a
     WHERE a.work_order_id = p_wo_id
       AND a.employee_id = public.current_employee_id()
       AND a.company_id = public.current_company_id()
       AND a.status <> 'declined'
  );
$$;

-- Work orders: managers in scope, or a technician who is/was assigned.
DROP POLICY IF EXISTS "cmms_work_orders_select" ON public.cmms_work_orders;
CREATE POLICY "cmms_work_orders_select" ON public.cmms_work_orders
  FOR SELECT USING (
    (SELECT is_system_owner())
    OR (company_id = (SELECT current_company_id())
        AND (
          ((SELECT public.cmms_my_roles())
             && ARRAY['maintenance_manager', 'cmms_admin', 'dispatcher', 'quality_approver', 'team_lead']::TEXT[]
           AND ((SELECT public.cmms_my_scope()) IS NULL OR site_id = ANY ((SELECT public.cmms_my_scope())::UUID[])))
          OR ('technician' = ANY ((SELECT public.cmms_my_roles())::TEXT[])
              AND public.cmms_is_assigned_wo(id))
        ))
  );

-- Requests: managers in scope; a technician on a work order it is linked
-- to; and any current employee for the requests they sent themselves — no
-- maintenance role needed for that.
DROP POLICY IF EXISTS "cmms_requests_select" ON public.cmms_requests;
CREATE POLICY "cmms_requests_select" ON public.cmms_requests
  FOR SELECT USING (
    (SELECT is_system_owner())
    OR (company_id = (SELECT current_company_id())
        AND (
          (reporter_employee_id = (SELECT current_employee_id())
           AND (SELECT public.cmms_enabled())
           AND (SELECT public.cmms_current_employee_active()))
          OR ((SELECT public.cmms_my_roles())
                && ARRAY['maintenance_manager', 'cmms_admin', 'dispatcher', 'quality_approver', 'team_lead']::TEXT[]
              AND ((SELECT public.cmms_my_scope()) IS NULL OR site_id = ANY ((SELECT public.cmms_my_scope())::UUID[])))
          OR ('technician' = ANY ((SELECT public.cmms_my_roles())::TEXT[])
              AND EXISTS (SELECT 1 FROM public.cmms_request_work_orders rw
                            JOIN public.cmms_work_orders w ON w.id = rw.work_order_id AND w.company_id = rw.company_id
                           WHERE rw.request_id = cmms_requests.id AND rw.company_id = cmms_requests.company_id))
        ))
  );

-- Everything that hangs off a work order: visible when the work order is.
DO $$
DECLARE
  t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['cmms_request_work_orders', 'cmms_wo_cycles', 'cmms_wo_assignments', 'cmms_wo_work_logs',
                           'cmms_wo_holds', 'cmms_wo_costs', 'cmms_wo_checklists', 'cmms_comments'] LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', t || '_select', t);
    EXECUTE format($p$CREATE POLICY %I ON public.%I FOR SELECT USING (
      (SELECT is_system_owner())
      OR (company_id = (SELECT current_company_id())
          AND EXISTS (SELECT 1 FROM public.cmms_work_orders w
                       WHERE w.id = %I.work_order_id AND w.company_id = %I.company_id))
    )$p$, t || '_select', t, t, t);
  END LOOP;
END $$;

-- Attachments: visible when their request or work order is.
DROP POLICY IF EXISTS "cmms_attachments_select" ON public.cmms_attachments;
CREATE POLICY "cmms_attachments_select" ON public.cmms_attachments
  FOR SELECT USING (
    (SELECT is_system_owner())
    OR (company_id = (SELECT current_company_id())
        AND (EXISTS (SELECT 1 FROM public.cmms_work_orders w
                      WHERE w.id = cmms_attachments.work_order_id AND w.company_id = cmms_attachments.company_id)
             OR EXISTS (SELECT 1 FROM public.cmms_requests r
                         WHERE r.id = cmms_attachments.request_id AND r.company_id = cmms_attachments.company_id)))
  );

-- Labour cost: payroll roles across the company; maintenance managers only
-- when the rate is not taken from a salary, and only for work orders they can
-- see (the session's work order carries the building scope).
DROP POLICY IF EXISTS "cmms_wo_labor_costs_select" ON public.cmms_wo_labor_costs;
CREATE POLICY "cmms_wo_labor_costs_select" ON public.cmms_wo_labor_costs
  FOR SELECT USING (
    (SELECT is_system_owner())
    OR (company_id = (SELECT current_company_id())
        AND (SELECT public.cmms_enabled())
        AND ((SELECT has_payroll_access())
             OR (rate_source <> 'actual_salary'
                 AND (SELECT public.cmms_my_roles()) && ARRAY['maintenance_manager', 'cmms_admin']::TEXT[]
                 AND EXISTS (SELECT 1 FROM public.cmms_wo_work_logs l
                              WHERE l.id = cmms_wo_labor_costs.work_log_id
                                AND l.company_id = cmms_wo_labor_costs.company_id))))
  );

-- Audit: maintenance managers and admins. Someone who covers every building
-- sees the whole company's log; someone limited to some buildings sees only
-- entries of work orders they can see.
DROP POLICY IF EXISTS "cmms_audit_logs_select" ON public.cmms_audit_logs;
CREATE POLICY "cmms_audit_logs_select" ON public.cmms_audit_logs
  FOR SELECT USING (
    (SELECT is_system_owner())
    OR (company_id = (SELECT current_company_id())
        AND (SELECT public.cmms_my_roles()) && ARRAY['maintenance_manager', 'cmms_admin']::TEXT[]
        AND ((SELECT public.cmms_my_scope()) IS NULL
             OR (work_order_id IS NOT NULL
                 AND EXISTS (SELECT 1 FROM public.cmms_work_orders w
                              WHERE w.id = cmms_audit_logs.work_order_id
                                AND w.company_id = cmms_audit_logs.company_id))))
  );

-- cmms_counters, cmms_idempotency_keys, cmms_public_rate_limits: no policy —
-- server only.

-- ---------------------------------------------------------------------
-- 15. Privileges
-- ---------------------------------------------------------------------
REVOKE UPDATE, DELETE, TRUNCATE ON public.cmms_audit_logs FROM PUBLIC, anon, authenticated, service_role;

REVOKE ALL ON FUNCTION public.cmms_rate_limit_hit(TEXT, INTEGER, INTEGER) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.cmms_next_number(UUID, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.cmms_housekeeping() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cmms_rate_limit_hit(TEXT, INTEGER, INTEGER) TO service_role;
GRANT EXECUTE ON FUNCTION public.cmms_next_number(UUID, TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.cmms_housekeeping() TO service_role;

COMMIT;
