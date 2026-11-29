-- Copied from the HR system's maintenance test suite (wave2.sql), adapted to this
-- product's own core tables: a company needs a name and a currency, a person a
-- name, maintenance is switched on by a trigger, and "who is asking" is a real
-- sign-in with a profile (auth.uid() = the setting test.uid) rather than three
-- loose settings.
-- Run on the disposable bootstrap database after the 1A migrations, Wave 1 and Wave 2.
-- Technician provisioning: resumable by operation id, atomic finish, checked abort.
-- Rolls back all fixtures. Run with ON_ERROR_STOP enabled.
BEGIN;
DO $$
DECLARE
 c uuid:=gen_random_uuid(); other uuid:=gen_random_uuid(); site uuid:=gen_random_uuid(); site2 uuid:=gen_random_uuid();
 actor uuid:=gen_random_uuid(); adm uuid:=gen_random_uuid(); plain uuid:=gen_random_uuid();
 k text:='op-'||gen_random_uuid()::text; k2 text:='op-'||gen_random_uuid()::text; k3 text:='op-'||gen_random_uuid()::text;
 person jsonb:='{"first_name":"Samer","last_name":"Najjar","employee_code":"T-0001","email":null,"roles":["technician"],"scope_site_ids":[],"trade_ids":[]}';
 staff jsonb:='{"roles":["technician"],"scope_site_ids":[],"trade_ids":[]}';
 r jsonb; r2 jsonb; emp_id uuid; u uuid:=gen_random_uuid(); stranger uuid:=gen_random_uuid(); n int;
BEGIN
 INSERT INTO companies(id,name,currency) VALUES(c,'Northwind Logistics','USD'),(other,'Another Company','USD');
 INSERT INTO employees(id,company_id,status,employee_code,first_name,last_name) VALUES(adm,c,'active','A-1','Rana','Hasan'),(plain,c,'active','A-2','Karim','Odeh');
 INSERT INTO cmms_locations(id,company_id,level,name) VALUES(site,c,'building','West'),(site2,c,'building','East');
 INSERT INTO cmms_staff(company_id,employee_id,roles) VALUES(c,adm,ARRAY['cmms_admin']),(c,plain,ARRAY['technician']);

 -- Who may provision: an operation id is required; a plain technician is refused; nothing is left behind.
 BEGIN PERFORM cmms_provision_begin(c,actor,adm,false,NULL,person,current_date); RAISE EXCEPTION 'missing operation id accepted';
 EXCEPTION WHEN SQLSTATE 'CMVL0' THEN NULL; END;
 BEGIN PERFORM cmms_provision_begin(c,actor,plain,false,k,person,current_date); RAISE EXCEPTION 'non-admin accepted';
 EXCEPTION WHEN SQLSTATE 'CMFR0' THEN NULL; END;
 ASSERT NOT EXISTS(SELECT 1 FROM cmms_idempotency_keys WHERE company_id=c AND idempotency_key=k), 'refused begin left an operation';

 -- Begin creates the employee file once; the same id again RESUMES (no duplicate, no "code in use").
 r:=cmms_provision_begin(c,actor,adm,false,k,person,current_date);
 ASSERT r->>'stage'='employee' AND r->>'employee_code'='T-0001' AND r->'resumed' IS NULL, 'begin: '||r::text;
 emp_id:=(r->>'employee_id')::uuid;
 r2:=cmms_provision_begin(c,actor,adm,false,k,person,current_date+1);
 ASSERT r2->>'employee_id'=emp_id::text AND (r2->>'resumed')::boolean, 'resume: '||r2::text;
 SELECT count(*) INTO n FROM employees WHERE company_id=c AND employee_code='T-0001';
 ASSERT n=1, 'begin created the employee twice';
 ASSERT (SELECT tracks_attendance=false AND requires_daily_report=false AND status='active' FROM employees WHERE id=emp_id), 'employee defaults';

 -- The id cannot be reused for another person, by another actor, or for another operation.
 BEGIN PERFORM cmms_provision_begin(c,actor,adm,false,k,person||'{"last_name":"Other"}',current_date); RAISE EXCEPTION 'key reused for another person';
 EXCEPTION WHEN SQLSTATE 'CMIK0' THEN NULL; END;
 BEGIN PERFORM cmms_provision_begin(c,gen_random_uuid(),adm,false,k,person,current_date); RAISE EXCEPTION 'key reused by another actor';
 EXCEPTION WHEN SQLSTATE 'CMIK0' THEN NULL; END;

 -- A different operation with the same code is a real conflict, and creates nothing.
 BEGIN PERFORM cmms_provision_begin(c,actor,adm,false,k2,person,current_date); RAISE EXCEPTION 'duplicate code accepted';
 EXCEPTION WHEN unique_violation THEN NULL; END;
 ASSERT NOT EXISTS(SELECT 1 FROM cmms_idempotency_keys WHERE company_id=c AND idempotency_key=k2), 'conflict left an operation';

 -- The sign-in is found again only by this operation's stamp — never a stranger's account with the same email.
 INSERT INTO auth.users(id,email,raw_app_meta_data) VALUES(stranger,'Shared@Example.com','{}');
 ASSERT cmms_provision_user(c,actor,k,'shared@example.com') IS NULL, 'adopted a stranger''s account';
 INSERT INTO auth.users(id,email,raw_app_meta_data) VALUES(u,emp_id::text||'@employees.juthour.invalid',jsonb_build_object('cmms_provision_key',k));
 ASSERT cmms_provision_user(c,actor,k,upper(emp_id::text)||'@employees.juthour.invalid')=u, 'did not find its own sign-in';
 ASSERT cmms_provision_user(c,gen_random_uuid(),k,emp_id::text||'@employees.juthour.invalid') IS NULL, 'another actor found the sign-in';
 ASSERT cmms_provision_user(other,actor,k,emp_id::text||'@employees.juthour.invalid') IS NULL, 'another company found the sign-in';

 -- Finish refuses a sign-in that is not this operation's, and one that already belongs elsewhere.
 BEGIN PERFORM cmms_provision_finish(c,actor,adm,false,k,stranger,staff); RAISE EXCEPTION 'foreign sign-in accepted';
 EXCEPTION WHEN SQLSTATE 'CMVL0' THEN NULL; END;
 INSERT INTO profiles(id,company_id,employee_id) VALUES(u,other,NULL);
 BEGIN PERFORM cmms_provision_finish(c,actor,adm,false,k,u,staff); RAISE EXCEPTION 'sign-in of another company accepted';
 EXCEPTION WHEN unique_violation THEN NULL; END;
 DELETE FROM profiles WHERE id=u;

 -- Atomic: when the team row cannot be written, the profile is not written either.
 BEGIN PERFORM cmms_provision_finish(c,actor,adm,false,k,u,'{"roles":["not_a_role"],"scope_site_ids":[],"trade_ids":[]}'); RAISE EXCEPTION 'bad role accepted';
 EXCEPTION WHEN check_violation THEN NULL; END;
 ASSERT NOT EXISTS(SELECT 1 FROM profiles WHERE id=u), 'profile kept although the team row failed';
 ASSERT NOT EXISTS(SELECT 1 FROM cmms_staff WHERE company_id=c AND employee_id=emp_id), 'team row kept although finish failed';
 ASSERT (SELECT result->>'stage' FROM cmms_idempotency_keys WHERE company_id=c AND idempotency_key=k)='employee', 'failed finish moved the stage';

 -- Finish: profile + team row + audit event + final result together.
 r:=cmms_provision_finish(c,actor,adm,false,k,u,staff);
 ASSERT r->>'stage'='done' AND r->>'employee_code'='T-0001' AND r->>'staff_id' IS NOT NULL AND r->'resumed' IS NULL, 'finish: '||r::text;
 ASSERT (SELECT company_id=c AND employee_id=emp_id AND role='employee' FROM profiles WHERE id=u), 'profile not linked';
 ASSERT (SELECT roles=ARRAY['technician'] AND created_by=actor FROM cmms_staff WHERE id=(r->>'staff_id')::uuid), 'team row wrong';
 SELECT count(*) INTO n FROM cmms_audit_logs WHERE company_id=c AND entity_type='staff' AND action='account_created' AND entity_id=(r->>'staff_id')::uuid;
 ASSERT n=1, 'audit event missing or duplicated';

 -- A retry after success answers the ORIGINAL result, from begin and from finish, and writes nothing again.
 r2:=cmms_provision_begin(c,actor,adm,false,k,person,current_date);
 ASSERT r2->>'stage'='done' AND r2->>'staff_id'=r->>'staff_id' AND (r2->>'resumed')::boolean, 'begin after done: '||r2::text;
 r2:=cmms_provision_finish(c,actor,adm,false,k,u,staff);
 ASSERT r2->>'staff_id'=r->>'staff_id' AND (r2->>'resumed')::boolean, 'finish replay: '||r2::text;
 SELECT count(*) INTO n FROM cmms_audit_logs WHERE company_id=c AND action='account_created';
 ASSERT n=1, 'replay wrote a second audit event';
 SELECT count(*) INTO n FROM cmms_staff WHERE company_id=c AND employee_id=emp_id;
 ASSERT n=1, 'replay wrote a second team row';
 BEGIN PERFORM cmms_provision_abort(c,actor,adm,k,'too late'); RAISE EXCEPTION 'aborted a finished account';
 EXCEPTION WHEN SQLSTATE 'CMIS0' THEN NULL; END;

 -- Abort: the employee file and the operation go together, with an audit event; the code is free again.
 person:=person||'{"employee_code":null,"email":"hadi@example.com","first_name":"Hadi"}';
 r:=cmms_provision_begin(c,actor,adm,false,k3,person,current_date);
 ASSERT r->>'employee_code' LIKE 'EMP-%', 'a file without a typed code still gets one: '||r::text;
 emp_id:=(r->>'employee_id')::uuid;
 ASSERT (SELECT email='hadi@example.com' FROM employees WHERE id=emp_id), 'email not stored lower-case';
 r2:=cmms_provision_abort(c,actor,adm,k3,'email taken');
 ASSERT (r2->>'aborted')::boolean, 'abort: '||r2::text;
 ASSERT NOT EXISTS(SELECT 1 FROM employees WHERE id=emp_id), 'abort left the employee file';
 ASSERT NOT EXISTS(SELECT 1 FROM cmms_idempotency_keys WHERE company_id=c AND idempotency_key=k3), 'abort left the operation';
 ASSERT EXISTS(SELECT 1 FROM cmms_audit_logs WHERE company_id=c AND action='account_aborted' AND entity_id=emp_id AND reason='email taken'), 'abort not audited';
 ASSERT NOT (cmms_provision_abort(c,actor,adm,k3,NULL)->>'aborted')::boolean, 'aborting nothing should say so';
 -- …and the same operation id can start again from nothing.
 r:=cmms_provision_begin(c,actor,adm,false,k3,person,current_date);
 ASSERT r->>'stage'='employee' AND r->'resumed' IS NULL, 'restart after abort: '||r::text;

 -- A file that would get no employee code is not kept at all (the code is how they sign in).
 -- Here the code comes from a trigger and the column refuses NULL, so the only way to reach this is to switch the trigger off.
 ALTER TABLE employees DISABLE TRIGGER employees_generate_code;
 BEGIN PERFORM cmms_provision_begin(c,actor,adm,false,'op-'||gen_random_uuid()::text,person||'{"first_name":"Nour"}',current_date); RAISE EXCEPTION 'file without a code kept';
 EXCEPTION WHEN SQLSTATE 'CMVL0' OR not_null_violation THEN NULL; END;
 ALTER TABLE employees ENABLE TRIGGER employees_generate_code;
 ASSERT NOT EXISTS(SELECT 1 FROM employees WHERE company_id=c AND first_name='Nour'), 'codeless file kept';

 -- The building-scope ceiling of a scoped admin still applies at finish (cmms_registry_write).
 UPDATE cmms_staff SET scope_site_ids=ARRAY[site] WHERE company_id=c AND employee_id=adm;
 INSERT INTO auth.users(id,email,raw_app_meta_data) VALUES(gen_random_uuid(),'hadi@example.com',jsonb_build_object('cmms_provision_key',k3));
 BEGIN PERFORM cmms_provision_finish(c,actor,adm,false,k3,cmms_provision_user(c,actor,k3,'hadi@example.com'),jsonb_build_object('roles','["technician"]'::jsonb,'scope_site_ids',jsonb_build_array(site2),'trade_ids','[]'::jsonb)); RAISE EXCEPTION 'grant beyond the admin''s buildings accepted';
 EXCEPTION WHEN SQLSTATE 'CMFR0' THEN NULL; END;
 r:=cmms_provision_finish(c,actor,adm,false,k3,cmms_provision_user(c,actor,k3,'hadi@example.com'),jsonb_build_object('roles','["technician"]'::jsonb,'scope_site_ids',jsonb_build_array(site),'trade_ids','[]'::jsonb));
 ASSERT r->>'stage'='done', 'scoped finish: '||r::text;

 -- Service role only.
 ASSERT NOT has_function_privilege('authenticated','cmms_provision_begin(uuid,uuid,uuid,boolean,text,jsonb,date)','EXECUTE'), 'begin open to users';
 ASSERT NOT has_function_privilege('anon','cmms_provision_user(uuid,uuid,text,text)','EXECUTE'), 'user lookup open to anon';
 ASSERT has_function_privilege('service_role','cmms_provision_finish(uuid,uuid,uuid,boolean,text,uuid,jsonb)','EXECUTE'), 'finish closed to the service role';
 ASSERT has_function_privilege('service_role','cmms_provision_abort(uuid,uuid,uuid,text,text)','EXECUTE'), 'abort closed to the service role';
 ASSERT NOT has_function_privilege('service_role','cmms__provision_op(uuid,uuid,text)','EXECUTE'), 'helper open to the service role';
END $$;
ROLLBACK;
