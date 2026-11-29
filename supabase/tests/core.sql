-- =====================================================================
-- Core: companies, people, sign-ins — and the standalone rules
-- =====================================================================
-- Run on a disposable database built by local-supabase.sql + the migrations
-- (psql -v ON_ERROR_STOP=1). Everything rolls back.
--
-- "Acting as someone" = SET LOCAL ROLE authenticated + the setting test.uid,
-- which auth.uid() answers in a test database.
BEGIN;
DO $$
DECLARE
  c UUID := gen_random_uuid(); c2 UUID := gen_random_uuid();
  -- Company 1: an administrator with no person behind the sign-in, and two technicians.
  admin_user UUID := gen_random_uuid();
  samer UUID := gen_random_uuid(); samer_user UUID := gen_random_uuid();
  lian UUID := gen_random_uuid(); lian_user UUID := gen_random_uuid();
  -- Company 2.
  hadi UUID := gen_random_uuid(); hadi_user UUID := gen_random_uuid(); dana UUID := gen_random_uuid();
  -- Signed in, but nobody: no profile at all.
  stranger_user UUID := gen_random_uuid();
  owner_user UUID := gen_random_uuid();
  v_code TEXT; n INT;
BEGIN
  -- ── companies ────────────────────────────────────────────────────────
  INSERT INTO companies(id, name, currency) VALUES (c, 'Northwind Logistics', 'USD'), (c2, 'Second Company', 'SAR');
  BEGIN INSERT INTO companies(name, currency) VALUES ('No currency', NULL); RAISE EXCEPTION 'a company without a currency was kept';
  EXCEPTION WHEN not_null_violation THEN NULL; END;
  BEGIN INSERT INTO companies(name, currency) VALUES ('Bad currency', 'usd'); RAISE EXCEPTION 'a malformed currency was kept';
  EXCEPTION WHEN check_violation THEN NULL; END;
  BEGIN INSERT INTO companies(name, currency) VALUES ('  ', 'USD'); RAISE EXCEPTION 'a company without a name was kept';
  EXCEPTION WHEN check_violation THEN NULL; END;

  -- A company's name leads to one company (it is typed at sign-in).
  BEGIN INSERT INTO companies(name, currency) VALUES ('  northwind LOGISTICS ', 'USD'); RAISE EXCEPTION 'two companies share a name';
  EXCEPTION WHEN unique_violation THEN NULL; END;

  -- Maintenance is the product: on for every company from the start.
  ASSERT cmms_enabled_for(c) AND cmms_enabled_for(c2), 'maintenance is on for a new company';
  ASSERT NOT cmms_enabled_for(gen_random_uuid()), 'and off for a company that does not exist';

  -- ── people and their codes ──────────────────────────────────────────
  INSERT INTO employees(id, company_id, first_name, last_name) VALUES (samer, c, 'Samer', 'Najjar');
  INSERT INTO employees(id, company_id, first_name, last_name) VALUES (lian, c, 'Lian', 'Khoury');
  ASSERT (SELECT employee_code FROM employees WHERE id = samer) = 'EMP-0001', 'first code';
  ASSERT (SELECT employee_code FROM employees WHERE id = lian) = 'EMP-0002', 'second code';
  -- Each company counts on its own.
  INSERT INTO employees(id, company_id, first_name, last_name) VALUES (hadi, c2, 'Hadi', 'Issa');
  ASSERT (SELECT employee_code FROM employees WHERE id = hadi) = 'EMP-0001', 'codes are per company';
  -- A typed code is kept; the same code in another letter case is the same code.
  INSERT INTO employees(company_id, first_name, last_name, employee_code) VALUES (c, 'Rana', 'Hasan', 'T-7');
  BEGIN INSERT INTO employees(company_id, first_name, last_name, employee_code) VALUES (c, 'Karim', 'Odeh', 't-7');
        RAISE EXCEPTION 'the same code in another case was accepted';
  EXCEPTION WHEN unique_violation THEN NULL; END;
  -- …but is free in another company.
  INSERT INTO employees(company_id, first_name, last_name, employee_code) VALUES (c2, 'Dana', 'Salameh', 'T-7');
  -- A company that numbers its people with plain digits keeps that style and width.
  DELETE FROM employees WHERE company_id = c2;
  INSERT INTO employees(id, company_id, first_name, last_name, employee_code) VALUES (hadi, c2, 'Hadi', 'Issa', '0060');
  INSERT INTO employees(id, company_id, first_name, last_name) VALUES (dana, c2, 'Dana', 'Salameh') RETURNING employee_code INTO v_code;
  ASSERT v_code = '0061', 'plain-digit style continues: ' || v_code;

  BEGIN INSERT INTO employees(company_id, first_name, last_name, status) VALUES (c, 'Nour', 'Haddad', 'on_leave');
        RAISE EXCEPTION 'an HR-only status was accepted';
  EXCEPTION WHEN check_violation THEN NULL; END;
  -- A person never moves to another company.
  BEGIN UPDATE employees SET company_id = c2 WHERE id = samer; RAISE EXCEPTION 'a person changed company';
  EXCEPTION WHEN check_violation THEN NULL; END;

  -- ── sign-ins ────────────────────────────────────────────────────────
  INSERT INTO auth.users(id, email) VALUES
    (admin_user, 'admin@example.com'), (samer_user, 'samer@example.com'), (lian_user, 'lian@example.com'),
    (hadi_user, 'hadi@example.com'), (stranger_user, 'stranger@example.com'), (owner_user, 'owner@example.com');
  INSERT INTO profiles(id, company_id, role) VALUES (admin_user, c, 'company_admin');
  INSERT INTO profiles(id, company_id, employee_id) VALUES (samer_user, c, samer), (lian_user, c, lian), (hadi_user, c2, hadi);
  INSERT INTO system_owners(user_id) VALUES (owner_user);

  -- A sign-in cannot be a person of another company…
  BEGIN UPDATE profiles SET employee_id = dana WHERE id = lian_user; RAISE EXCEPTION 'a sign-in was linked across companies';
  EXCEPTION WHEN foreign_key_violation THEN NULL; END;
  -- …nor a second sign-in for one person…
  BEGIN UPDATE profiles SET employee_id = samer WHERE id = lian_user; RAISE EXCEPTION 'two sign-ins for one person';
  EXCEPTION WHEN unique_violation THEN NULL; END;
  -- …nor a person without a company, nor an HR role.
  BEGIN INSERT INTO profiles(id, employee_id) VALUES (stranger_user, samer); RAISE EXCEPTION 'a person without a company';
  EXCEPTION WHEN check_violation THEN NULL; END;
  BEGIN UPDATE profiles SET role = 'hr_manager' WHERE id = admin_user; RAISE EXCEPTION 'an HR role was accepted';
  EXCEPTION WHEN check_violation THEN NULL; END;

  -- ── signing in with a code ──────────────────────────────────────────
  ASSERT core_sign_in_user('Northwind Logistics', 'EMP-0001') = samer_user, 'company name + code finds the sign-in';
  ASSERT core_sign_in_user('  NORTHWIND logistics ', ' emp-0001 ') = samer_user, 'whatever the case or the spaces';
  ASSERT core_sign_in_user('Second Company', '0060') = hadi_user, 'in the right company';
  ASSERT core_sign_in_user('Second Company', 'EMP-0001') IS NULL, 'a code of another company is nobody here';
  ASSERT core_sign_in_user('Northwind Logistics', 'T-7') IS NULL, 'a person without a sign-in';
  ASSERT core_sign_in_user('Nobody Ltd', 'EMP-0001') IS NULL, 'an unknown company';
  -- What is typed is compared, never used as a pattern.
  ASSERT core_sign_in_user('%', 'EMP-0001') IS NULL AND core_sign_in_user('Northwind%', 'EMP-0001') IS NULL, 'no wildcard in the name';
  ASSERT core_sign_in_user('Northwind Logistics', '%') IS NULL AND core_sign_in_user('Northwind Logistics', 'EMP-000_') IS NULL,
         'no wildcard in the code';
  ASSERT core_sign_in_user(NULL, NULL) IS NULL;
  -- A person who left, or a company that is switched off, cannot be signed in to.
  UPDATE employees SET status = 'terminated' WHERE id = samer;
  ASSERT core_sign_in_user('Northwind Logistics', 'EMP-0001') IS NULL, 'a terminated person';
  UPDATE employees SET status = 'active' WHERE id = samer;
  UPDATE companies SET status = 'suspended' WHERE id = c;
  ASSERT core_sign_in_user('Northwind Logistics', 'EMP-0001') IS NULL, 'a suspended company';
  UPDATE companies SET status = 'active' WHERE id = c;

  -- ── who is asking ───────────────────────────────────────────────────
  PERFORM set_config('test.uid', samer_user::TEXT, true);
  ASSERT current_company_id() = c AND current_employee_id() = samer AND get_user_role() = 'employee', 'a technician';
  ASSERT NOT is_system_owner() AND NOT has_payroll_access();
  PERFORM set_config('test.uid', admin_user::TEXT, true);
  ASSERT current_company_id() = c AND current_employee_id() IS NULL AND get_user_role() = 'company_admin', 'an administrator';
  PERFORM set_config('test.uid', stranger_user::TEXT, true);
  ASSERT current_company_id() IS NULL AND current_employee_id() IS NULL AND get_user_role() IS NULL, 'no profile: nobody';
  PERFORM set_config('test.uid', owner_user::TEXT, true);
  ASSERT is_system_owner() AND current_company_id() IS NULL, 'the operator belongs to no company';
  PERFORM set_config('test.uid', '', true);
  ASSERT current_company_id() IS NULL AND NOT is_system_owner(), 'not signed in';

  -- ── what each one reads (row security) ──────────────────────────────
  SET LOCAL ROLE authenticated;

  -- A technician: their company, themselves, their own sign-in. No colleague, no other company.
  PERFORM set_config('test.uid', samer_user::TEXT, true);
  ASSERT (SELECT count(*) FROM companies) = 1 AND (SELECT id FROM companies) = c, 'a technician sees one company';
  ASSERT (SELECT count(*) FROM employees) = 1 AND (SELECT id FROM employees) = samer, 'a technician sees themselves only';
  ASSERT (SELECT count(*) FROM profiles) = 1 AND (SELECT id FROM profiles) = samer_user, 'and their own sign-in only';
  BEGIN PERFORM 1 FROM system_owners; RAISE EXCEPTION 'the operators'' list was readable';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  -- Nobody signed in writes directly.
  BEGIN UPDATE employees SET first_name = 'X' WHERE id = samer; RAISE EXCEPTION 'a direct write was accepted';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  BEGIN UPDATE profiles SET role = 'company_admin' WHERE id = samer_user; RAISE EXCEPTION 'someone promoted themselves';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  BEGIN INSERT INTO companies(name, currency) VALUES ('Mine', 'USD'); RAISE EXCEPTION 'a company was created directly';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;

  -- An administrator: everyone in their company — and nobody of another.
  PERFORM set_config('test.uid', admin_user::TEXT, true);
  SELECT count(*) INTO n FROM employees;
  ASSERT n = 3 AND NOT EXISTS (SELECT 1 FROM employees WHERE company_id <> c), 'an administrator sees their company''s people: ' || n;
  ASSERT (SELECT count(*) FROM profiles) = 3 AND NOT EXISTS (SELECT 1 FROM profiles WHERE company_id <> c);
  ASSERT (SELECT count(*) FROM companies) = 1;

  -- Signed in without a profile: nothing.
  PERFORM set_config('test.uid', stranger_user::TEXT, true);
  ASSERT (SELECT count(*) FROM companies) = 0 AND (SELECT count(*) FROM employees) = 0 AND (SELECT count(*) FROM profiles) = 0,
         'no profile reads nothing';

  -- The operator: every company.
  PERFORM set_config('test.uid', owner_user::TEXT, true);
  ASSERT (SELECT count(*) FROM companies) = 2 AND (SELECT count(*) FROM employees) = 5, 'the operator sees every company';

  -- Not signed in at all: not even allowed to ask.
  RESET ROLE; SET LOCAL ROLE anon;
  PERFORM set_config('test.uid', '', true);
  BEGIN PERFORM 1 FROM companies; RAISE EXCEPTION 'a visitor read companies';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  BEGIN PERFORM 1 FROM employees; RAISE EXCEPTION 'a visitor read people';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  BEGIN PERFORM 1 FROM cmms_work_orders; RAISE EXCEPTION 'a visitor read work orders';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  BEGIN PERFORM current_company_id(); RAISE EXCEPTION 'a visitor called an identity function';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  BEGIN PERFORM core_sign_in_user('Northwind Logistics', 'EMP-0001'); RAISE EXCEPTION 'a visitor looked a sign-in up';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  RESET ROLE; SET LOCAL ROLE authenticated;
  BEGIN PERFORM core_sign_in_user('Northwind Logistics', 'EMP-0001'); RAISE EXCEPTION 'a signed-in user looked a sign-in up';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  RESET ROLE;

  -- ── a company that is switched off ──────────────────────────────────
  UPDATE companies SET status = 'suspended' WHERE id = c;
  PERFORM set_config('test.uid', samer_user::TEXT, true);
  ASSERT current_company_id() IS NULL, 'a suspended company is no company';
  SET LOCAL ROLE authenticated;
  ASSERT (SELECT count(*) FROM companies) = 0 AND (SELECT count(*) FROM employees) = 0, 'and its people read nothing';
  ASSERT NOT cmms_enabled(), 'maintenance is off for them';
  RESET ROLE;
  UPDATE companies SET status = 'active', deleted_at = NOW() WHERE id = c;
  ASSERT current_company_id() IS NULL, 'a removed company is no company';
  UPDATE companies SET deleted_at = NULL WHERE id = c;
  ASSERT current_company_id() = c, 'restored';
  PERFORM set_config('test.uid', '', true);

  -- ── the standalone rules ────────────────────────────────────────────
  -- Labour is priced at an operational rate; a salary rate cannot be chosen.
  INSERT INTO cmms_settings(company_id, labor_rate_mode, default_hourly_rate) VALUES (c, 'operational', 25);
  BEGIN UPDATE cmms_settings SET labor_rate_mode = 'actual_salary' WHERE company_id = c;
        RAISE EXCEPTION 'salary pricing was accepted';
  EXCEPTION WHEN check_violation THEN NULL; END;
  -- The operator can still switch one company's access off by hand.
  UPDATE company_addons SET enabled = FALSE WHERE company_id = c2 AND addon = 'maintenance';
  ASSERT NOT cmms_enabled_for(c2) AND cmms_enabled_for(c);

  -- Removing a person frees their sign-in instead of leaving it pointing nowhere.
  DELETE FROM employees WHERE id = lian;
  ASSERT (SELECT employee_id IS NULL AND company_id = c FROM profiles WHERE id = lian_user), 'the sign-in outlives the person, unlinked';
  -- A removed company's name is free again.
  UPDATE companies SET deleted_at = NOW() WHERE id = c2;
  INSERT INTO companies(name, currency) VALUES ('Second Company', 'SAR');
  -- Removing a company takes its people and sign-ins with it.
  DELETE FROM companies WHERE id = c2;
  ASSERT NOT EXISTS (SELECT 1 FROM employees WHERE company_id = c2) AND NOT EXISTS (SELECT 1 FROM profiles WHERE id = hadi_user);
END $$;
ROLLBACK;
