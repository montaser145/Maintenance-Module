-- =====================================================================
-- CMMS 1A hardening — Wave 2: resumable technician provisioning
-- =====================================================================
-- Functions only: no new table, no change to existing rows. Safe to run
-- more than once (CREATE OR REPLACE; grants re-applied at the end).
--
-- "New technician with a sign-in" (maintenance team screen) makes four
-- things: an employee file, a sign-in (Supabase Auth — outside the database,
-- so it can never share a transaction with the rest), a profile linking the
-- two, and a maintenance team row. Until now they were four separate calls
-- undone by hand on failure, with the undo calls' own failures ignored; a
-- lost response followed by a retry answered "this code is already in use"
-- for the very account the first attempt had made.
--
-- Now the work is ONE operation, known by an operation id the screen sends
-- (the Idempotency-Key header), recorded in cmms_idempotency_keys:
--
--   cmms_provision_begin   one transaction: claim the operation and create
--                          the employee file. Called again with the same id
--                          it changes nothing and answers where the operation
--                          stands — so a retry RESUMES instead of colliding.
--   (Auth)                 the application creates the sign-in, stamped with
--                          the operation id in its app metadata.
--   cmms_provision_user    finds that sign-in again by the stamp, when an
--                          earlier attempt made it but died before saying so.
--   cmms_provision_finish  one transaction: profile + team row + audit event
--                          + the operation's final result. All or nothing.
--                          Called again it answers the stored result.
--   cmms_provision_abort   one transaction: remove the employee file and the
--                          operation, for a failure that will not get better
--                          (the email belongs to someone else).
--
-- Service role only; the route has already checked the caller is a
-- maintenance admin, and each function checks again.
-- =====================================================================
BEGIN;

-- The operation row, locked, after checking it is this caller's provisioning
-- operation. NULL when there is no such row.
CREATE OR REPLACE FUNCTION public.cmms__provision_op(c uuid, actor uuid, k text)
RETURNS public.cmms_idempotency_keys LANGUAGE plpgsql SET search_path = public AS $$
DECLARE v_op public.cmms_idempotency_keys;
BEGIN
  SELECT i.* INTO v_op FROM cmms_idempotency_keys i
   WHERE i.company_id = c AND i.idempotency_key = k FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF v_op.operation <> 'provision_technician' OR v_op.actor_user_id IS DISTINCT FROM actor THEN
    PERFORM cmms__fail('CMIK0', 'idempotency key already used for another operation');
  END IF;
  RETURN v_op;
END $$;

-- Who may provision: an active employee who is the company admin or an
-- active cmms_admin on the maintenance team. (cmms_registry_write repeats
-- this, and the building-scope ceiling, when the team row is written.)
CREATE OR REPLACE FUNCTION public.cmms__provision_actor(c uuid, emp uuid, company_admin boolean)
RETURNS void LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF emp IS NOT NULL THEN
    PERFORM 1 FROM employees e WHERE e.company_id = c AND e.id = emp AND e.status = 'active' FOR SHARE;
    IF NOT FOUND THEN PERFORM cmms__fail('CMFR0', 'Inactive actor'); END IF;
  END IF;
  IF NOT coalesce(company_admin, false) THEN
    PERFORM 1 FROM cmms_staff s
     WHERE s.company_id = c AND s.employee_id = emp AND s.is_active AND 'cmms_admin' = ANY(s.roles);
    IF NOT FOUND THEN PERFORM cmms__fail('CMFR0', 'Staff administrator required'); END IF;
  END IF;
END $$;

-- ---------------------------------------------------------------------
-- 1. Begin (or resume): claim the operation and create the employee file
-- ---------------------------------------------------------------------
-- p_person: { first_name, last_name, employee_code?, email?, roles,
--           scope_site_ids, trade_ids } — never the password.
-- p_today:  the hire date (the company's local date; not part of the payload
--         hash, so a retry after midnight is still the same operation).
-- Answers { stage: 'employee' | 'done', employee_id, employee_code, ...,
--           resumed: true when the operation already existed }.
CREATE OR REPLACE FUNCTION public.cmms_provision_begin(
  c uuid, actor uuid, emp uuid, company_admin boolean, k text, p_person jsonb, p_today date
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_op     public.cmms_idempotency_keys;
  v_hash   bytea := sha256(convert_to(p_person::text, 'UTF8'));
  v_code   text  := nullif(btrim(p_person->>'employee_code'), '');
  v_mail   text  := nullif(lower(btrim(p_person->>'email')), '');
  v_made   public.employees;
  v_result jsonb;
BEGIN
  IF k IS NULL OR length(k) NOT BETWEEN 8 AND 200 THEN
    PERFORM cmms__fail('CMVL0', 'An operation id is required');
  END IF;
  IF nullif(btrim(p_person->>'first_name'), '') IS NULL OR nullif(btrim(p_person->>'last_name'), '') IS NULL THEN
    PERFORM cmms__fail('CMVL0', 'A first and a last name are required');
  END IF;
  PERFORM cmms__provision_actor(c, emp, company_admin);

  INSERT INTO cmms_idempotency_keys (company_id, idempotency_key, operation, actor_user_id, payload_hash)
  VALUES (c, k, 'provision_technician', actor, v_hash)
  ON CONFLICT (company_id, idempotency_key) DO NOTHING;

  v_op := cmms__provision_op(c, actor, k);
  IF v_op.payload_hash IS DISTINCT FROM v_hash THEN
    PERFORM cmms__fail('CMIK0', 'idempotency key already used for another operation');
  END IF;
  -- Already begun (or finished): nothing is created twice.
  IF v_op.result IS NOT NULL THEN
    RETURN v_op.result || jsonb_build_object('resumed', true);
  END IF;

  IF v_code IS NOT NULL AND EXISTS (
    SELECT 1 FROM employees e WHERE e.company_id = c AND lower(e.employee_code) = lower(v_code)
  ) THEN
    PERFORM cmms__fail('23505', 'This employee code is already in use');
  END IF;

  INSERT INTO employees (company_id, employee_code, first_name, last_name, email, hire_date, status,
                         tracks_attendance, requires_daily_report)
  VALUES (c, v_code, btrim(p_person->>'first_name'), btrim(p_person->>'last_name'), v_mail, p_today, 'active',
          false, false)
  RETURNING * INTO v_made;

  -- The code is how the technician signs in: without one the account is
  -- unusable, so nothing is kept (the exception undoes the insert above).
  IF nullif(btrim(v_made.employee_code), '') IS NULL THEN
    PERFORM cmms__fail('CMVL0', 'The employee file was given no employee code');
  END IF;

  v_result := jsonb_build_object('stage', 'employee', 'employee_id', v_made.id, 'employee_code', v_made.employee_code);
  UPDATE cmms_idempotency_keys i SET result = v_result
   WHERE i.company_id = c AND i.idempotency_key = k;
  RETURN v_result;
END $$;

-- ---------------------------------------------------------------------
-- 2. The sign-in this operation made, if an earlier attempt already made it
-- ---------------------------------------------------------------------
-- Only an account stamped with THIS operation's id is ever answered — never
-- somebody else's account that happens to use the same email.
CREATE OR REPLACE FUNCTION public.cmms_provision_user(c uuid, actor uuid, k text, p_email text)
RETURNS uuid LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE v_found uuid;
BEGIN
  PERFORM 1 FROM cmms_idempotency_keys i
   WHERE i.company_id = c AND i.idempotency_key = k
     AND i.operation = 'provision_technician' AND i.actor_user_id IS NOT DISTINCT FROM actor;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT u.id INTO v_found FROM auth.users u
   WHERE lower(u.email) = lower(p_email)
     AND u.raw_app_meta_data->>'cmms_provision_key' = k
   LIMIT 1;
  RETURN v_found;
END $$;

-- ---------------------------------------------------------------------
-- 3. Finish: profile + team row + audit event + final result, atomically
-- ---------------------------------------------------------------------
-- p_staff: { roles, scope_site_ids, trade_ids }.
CREATE OR REPLACE FUNCTION public.cmms_provision_finish(
  c uuid, actor uuid, emp uuid, company_admin boolean, k text, p_user uuid, p_staff jsonb
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_op       public.cmms_idempotency_keys;
  v_employee uuid;
  v_saved    jsonb;
  v_result   jsonb;
BEGIN
  PERFORM cmms__provision_actor(c, emp, company_admin);
  v_op := cmms__provision_op(c, actor, k);
  IF v_op.idempotency_key IS NULL OR v_op.result IS NULL THEN
    PERFORM cmms__fail('CMNF0', 'Unknown provisioning operation');
  END IF;
  IF v_op.result->>'stage' = 'done' THEN
    RETURN v_op.result || jsonb_build_object('resumed', true);
  END IF;
  v_employee := (v_op.result->>'employee_id')::uuid;

  -- The sign-in must be the one this operation made.
  PERFORM 1 FROM auth.users u
   WHERE u.id = p_user AND u.raw_app_meta_data->>'cmms_provision_key' = k;
  IF NOT FOUND THEN PERFORM cmms__fail('CMVL0', 'The sign-in does not belong to this operation'); END IF;

  -- …and not already somebody's: another company, or another employee file.
  IF EXISTS (
    SELECT 1 FROM profiles p WHERE p.id = p_user
       AND ((p.company_id IS NOT NULL AND p.company_id <> c)
         OR (p.employee_id IS NOT NULL AND p.employee_id <> v_employee))
  ) THEN
    PERFORM cmms__fail('23505', 'This sign-in already belongs to another employee');
  END IF;

  INSERT INTO profiles (id, company_id, role, employee_id)
  VALUES (p_user, c, 'employee', v_employee)
  ON CONFLICT (id) DO UPDATE
    SET company_id = EXCLUDED.company_id, role = EXCLUDED.role, employee_id = EXCLUDED.employee_id;

  -- The team row and its audit event (cmms_registry_write re-checks the
  -- caller and the building-scope ceiling). Same transaction as the profile.
  v_saved := cmms_registry_write(
    c, actor, emp, 'cmms_staff', NULL,
    jsonb_build_object(
      'employee_id', v_employee,
      'roles', coalesce(p_staff->'roles', '[]'::jsonb),
      'scope_site_ids', coalesce(p_staff->'scope_site_ids', '[]'::jsonb),
      'trade_ids', coalesce(p_staff->'trade_ids', '[]'::jsonb),
      'created_by', actor),
    NULL, 'account_created', NULL, coalesce(company_admin, false));

  v_result := jsonb_build_object(
    'stage', 'done', 'employee_id', v_employee,
    'employee_code', v_op.result->>'employee_code', 'staff_id', v_saved->>'id');
  UPDATE cmms_idempotency_keys i SET result = v_result
   WHERE i.company_id = c AND i.idempotency_key = k;
  RETURN v_result;
END $$;

-- ---------------------------------------------------------------------
-- 4. Abort: undo an operation that cannot be completed
-- ---------------------------------------------------------------------
-- Removes the employee file this operation made (only while nothing else was
-- attached to it) and the operation itself, with an audit event, in one
-- transaction. The application removes the sign-in FIRST and only calls this
-- when that worked, so a sign-in is never left pointing at a deleted file.
-- { aborted: true } when something was undone, false when there was nothing.
CREATE OR REPLACE FUNCTION public.cmms_provision_abort(c uuid, actor uuid, emp uuid, k text, p_reason text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_op       public.cmms_idempotency_keys;
  v_employee uuid;
BEGIN
  v_op := cmms__provision_op(c, actor, k);
  IF v_op.idempotency_key IS NULL THEN RETURN jsonb_build_object('aborted', false); END IF;
  IF v_op.result->>'stage' = 'done' THEN
    PERFORM cmms__fail('CMIS0', 'The account was already created');
  END IF;
  v_employee := (v_op.result->>'employee_id')::uuid;
  IF v_employee IS NOT NULL THEN
    IF EXISTS (SELECT 1 FROM cmms_staff s WHERE s.company_id = c AND s.employee_id = v_employee) THEN
      PERFORM cmms__fail('CMIS0', 'The employee is already on the maintenance team');
    END IF;
    DELETE FROM profiles p WHERE p.company_id = c AND p.employee_id = v_employee;
    DELETE FROM employees e WHERE e.company_id = c AND e.id = v_employee;
    PERFORM cmms__audit(c, 'staff', v_employee, NULL, 'account_aborted', actor, emp, nullif(btrim(p_reason), ''),
                        NULL, jsonb_build_object('employee_code', v_op.result->>'employee_code'), k);
  END IF;
  DELETE FROM cmms_idempotency_keys i WHERE i.company_id = c AND i.idempotency_key = k;
  RETURN jsonb_build_object('aborted', true);
END $$;

-- New functions default to PUBLIC EXECUTE in PostgreSQL: service role only,
-- and the two helpers not even that (they are called from the others).
DO $$
DECLARE f regprocedure;
BEGIN
  FOR f IN SELECT p.oid::regprocedure FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
            WHERE n.nspname = 'public'
              AND p.proname IN ('cmms__provision_op', 'cmms__provision_actor', 'cmms_provision_begin',
                                'cmms_provision_user', 'cmms_provision_finish', 'cmms_provision_abort')
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', f);
    IF f::text LIKE '%cmms\_\_provision\_%' THEN
      EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM service_role', f);
    ELSE
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', f);
    END IF;
  END LOOP;
END $$;

NOTIFY pgrst, 'reload schema';
COMMIT;
