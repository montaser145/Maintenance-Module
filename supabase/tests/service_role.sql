-- =====================================================================
-- The API's role can do the API's work
-- =====================================================================
-- Privileges are closed tightly (20261201000001_standalone.sql); this is the
-- other side of that: with the service role — the only role the API writes
-- with — a work order can be opened, assigned and swept, and the triggers
-- behind those run. Run with ON_ERROR_STOP; everything rolls back.
BEGIN;
DO $$
DECLARE
  c UUID := gen_random_uuid(); site UUID := gen_random_uuid(); tech UUID := gen_random_uuid();
  actor UUID := gen_random_uuid(); wo UUID; r JSONB; v INT;
BEGIN
  INSERT INTO companies(id, name, currency) VALUES (c, 'Northwind Logistics', 'USD');
  INSERT INTO employees(id, company_id, first_name, last_name) VALUES (tech, c, 'Samer', 'Najjar');

  SET LOCAL ROLE service_role;
  INSERT INTO cmms_locations(id, company_id, name, level) VALUES (site, c, 'Mall 1', 'building');
  INSERT INTO cmms_staff(company_id, employee_id, roles) VALUES (c, tech, ARRAY['technician']);

  r := cmms_rpc_create_work_order(c, 'Leak in the pump room', 'P1', site, NULL, p_actor_user_id => actor);
  wo := (r->>'work_order_id')::UUID;
  ASSERT (SELECT sla_started_at IS NOT NULL AND response_due_at IS NOT NULL FROM cmms_work_orders WHERE id = wo), 'the SLA trigger ran';

  SELECT version INTO v FROM cmms_work_orders WHERE id = wo;
  r := cmms_rpc_manage_assignment(c, wo, 'assign', tech, v, p_actor_user_id => actor);
  ASSERT r ? 'assignment_id', r::TEXT;
  ASSERT (SELECT count(*) FROM cmms_events WHERE work_order_id = wo AND event_type = 'assignment.created') = 1, 'the event trigger ran';

  -- A plain write by the API fires the same triggers under its own role.
  UPDATE cmms_work_orders SET title = 'Leak in the pump room, level B1' WHERE id = wo AND company_id = c;
  PERFORM cmms_sla_sweep();
  ASSERT cmms_sla_config(c) ? 'policies';
  PERFORM cmms_housekeeping();

  -- An internal helper is not the API's to call.
  BEGIN PERFORM cmms__fail('CMVL0', 'x'); RAISE EXCEPTION 'an internal helper was callable';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  RESET ROLE;
END $$;
ROLLBACK;
