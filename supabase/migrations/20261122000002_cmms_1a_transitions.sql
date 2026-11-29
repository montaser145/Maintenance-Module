-- =====================================================================
-- Maintenance (CMMS) — release 1A, state transitions
-- =====================================================================
-- Every change of state runs here, as one database transaction: the change,
-- its side effects (sessions, labour cost, requests, cycles) and the audit
-- entry either all happen or none do.
--
-- Rules every function follows
--   • Only the service role may call them. The API checks the module, the
--     user's maintenance role and building scope first, then calls.
--   • Optimistic lock: work-order and request changes take expected_version,
--     refuse a stale one, and bump version by 1.
--       – required for manager actions on a work order or a request;
--       – optional (NULL = not checked) for a technician's own actions
--         (accept / decline / start or stop a session), so two technicians on
--         one job never block each other. Those still lock the row.
--   • Idempotency: an optional idempotency_key (per company). Sending the
--     same key again returns the first result and changes nothing.
--   • Every change writes cmms_audit_logs in the same transaction.
--
-- Errors carry a SQLSTATE the API maps to an HTTP status:
--   CMNF0 not found → 404   CMST0 stale version → 409
--   CMIS0 not allowed in the current state → 409
--   CMVL0 missing / invalid input (reason, checklist, role...) → 422
--   CMIK0 idempotency key reused for something else → 409
--
-- Additive only: one new column (cmms_requests.version) and new functions.
-- =====================================================================

BEGIN;

ALTER TABLE public.cmms_requests ADD COLUMN IF NOT EXISTS version INTEGER NOT NULL DEFAULT 1;

-- ---------------------------------------------------------------------
-- Internal helpers (not callable from outside; see grants at the end)
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.cmms__fail(p_code TEXT, p_message TEXT)
RETURNS VOID LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION USING ERRCODE = p_code, MESSAGE = p_message;
END $$;

CREATE OR REPLACE FUNCTION public.cmms__require_reason(p_reason TEXT, p_what TEXT)
RETURNS TEXT LANGUAGE plpgsql AS $$
BEGIN
  IF p_reason IS NULL OR length(btrim(p_reason)) = 0 THEN
    PERFORM public.cmms__fail('CMVL0', p_what || ' needs a reason');
  END IF;
  RETURN btrim(p_reason);
END $$;

-- Returns the stored result when this key was already used (a replay), NULL
-- when the operation should run.
CREATE OR REPLACE FUNCTION public.cmms__idem_begin(p_company UUID, p_key TEXT, p_operation TEXT, p_actor UUID)
RETURNS JSONB LANGUAGE plpgsql SET search_path = public AS $$
DECLARE
  v_row public.cmms_idempotency_keys;
BEGIN
  IF p_key IS NULL THEN
    RETURN NULL;
  END IF;
  INSERT INTO public.cmms_idempotency_keys (company_id, idempotency_key, operation, actor_user_id)
  VALUES (p_company, p_key, p_operation, p_actor)
  ON CONFLICT (company_id, idempotency_key) DO NOTHING;
  IF FOUND THEN
    RETURN NULL;
  END IF;
  SELECT * INTO v_row FROM public.cmms_idempotency_keys
   WHERE company_id = p_company AND idempotency_key = p_key;
  IF v_row.operation <> p_operation OR v_row.actor_user_id IS DISTINCT FROM p_actor THEN
    PERFORM public.cmms__fail('CMIK0', 'idempotency key already used for another operation');
  END IF;
  RETURN COALESCE(v_row.result, '{}'::JSONB) || jsonb_build_object('replayed', TRUE);
END $$;

CREATE OR REPLACE FUNCTION public.cmms__idem_finish(p_company UUID, p_key TEXT, p_result JSONB)
RETURNS JSONB LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF p_key IS NOT NULL THEN
    UPDATE public.cmms_idempotency_keys SET result = p_result
     WHERE company_id = p_company AND idempotency_key = p_key;
  END IF;
  RETURN p_result;
END $$;

CREATE OR REPLACE FUNCTION public.cmms__audit(
  p_company UUID, p_entity_type TEXT, p_entity_id UUID, p_wo UUID, p_action TEXT,
  p_actor_user UUID, p_actor_emp UUID, p_reason TEXT, p_before JSONB, p_after JSONB, p_key TEXT
) RETURNS VOID LANGUAGE sql SET search_path = public AS $$
  INSERT INTO public.cmms_audit_logs
    (company_id, entity_type, entity_id, work_order_id, action, actor_user_id, actor_employee_id,
     reason, before, after, idempotency_key)
  VALUES (p_company, p_entity_type, p_entity_id, p_wo, p_action, p_actor_user, p_actor_emp,
          p_reason, p_before, p_after, p_key);
$$;

CREATE OR REPLACE FUNCTION public.cmms__wo_brief(p public.cmms_work_orders)
RETURNS JSONB LANGUAGE sql IMMUTABLE AS $$
  SELECT jsonb_build_object('status', p.status, 'version', p.version, 'priority', p.priority,
                            'cycle_no', p.current_cycle_no);
$$;

CREATE OR REPLACE FUNCTION public.cmms__lock_wo(p_company UUID, p_wo UUID, p_expected INTEGER)
RETURNS public.cmms_work_orders LANGUAGE plpgsql SET search_path = public AS $$
DECLARE
  v public.cmms_work_orders;
BEGIN
  SELECT * INTO v FROM public.cmms_work_orders
   WHERE id = p_wo AND company_id = p_company
   FOR UPDATE;
  IF NOT FOUND THEN
    PERFORM public.cmms__fail('CMNF0', 'work order not found');
  END IF;
  IF p_expected IS NOT NULL AND v.version <> p_expected THEN
    PERFORM public.cmms__fail('CMST0', format('work order was changed by someone else (now version %s)', v.version));
  END IF;
  RETURN v;
END $$;

CREATE OR REPLACE FUNCTION public.cmms__lock_request(p_company UUID, p_request UUID, p_expected INTEGER)
RETURNS public.cmms_requests LANGUAGE plpgsql SET search_path = public AS $$
DECLARE
  v public.cmms_requests;
BEGIN
  SELECT * INTO v FROM public.cmms_requests
   WHERE id = p_request AND company_id = p_company
   FOR UPDATE;
  IF NOT FOUND THEN
    PERFORM public.cmms__fail('CMNF0', 'request not found');
  END IF;
  IF p_expected IS NOT NULL AND v.version <> p_expected THEN
    PERFORM public.cmms__fail('CMST0', format('request was changed by someone else (now version %s)', v.version));
  END IF;
  RETURN v;
END $$;

-- The company's reporting currency.
CREATE OR REPLACE FUNCTION public.cmms__company_currency(p_company UUID)
RETURNS TEXT LANGUAGE sql STABLE SET search_path = public AS $$
  SELECT CASE WHEN c IS NOT NULL AND c ~ '^[A-Z]{3}$' THEN c ELSE 'USD' END
    FROM (
      SELECT upper(btrim(COALESCE(
        (SELECT s.currency FROM public.cmms_settings s WHERE s.company_id = p_company),
        (SELECT co.currency FROM public.companies co WHERE co.id = p_company)))) AS c
    ) x;
$$;

-- Price a new session (rate snapshot taken when work starts).
--   operational: the work order's trade rate, else the default rate, else 0.
--   actual_salary: the hourly rate the API worked out from the employee's pay
--   with the payroll code (same figures as payroll); required in that mode.
CREATE OR REPLACE FUNCTION public.cmms__price_session(
  p_company UUID, p_log UUID, p_wo public.cmms_work_orders,
  p_salary_rate NUMERIC, p_salary_currency TEXT, p_exchange_rate NUMERIC
) RETURNS VOID LANGUAGE plpgsql SET search_path = public AS $$
DECLARE
  v_mode TEXT;
  v_default NUMERIC;
  v_trade NUMERIC;
  v_currency TEXT := public.cmms__company_currency(p_company);
BEGIN
  SELECT s.labor_rate_mode, s.default_hourly_rate INTO v_mode, v_default
    FROM public.cmms_settings s WHERE s.company_id = p_company;
  v_mode := COALESCE(v_mode, 'operational');

  IF v_mode = 'actual_salary' THEN
    IF p_salary_rate IS NULL OR p_salary_rate < 0 THEN
      PERFORM public.cmms__fail('CMVL0', 'this company prices labour from salaries: an hourly salary rate is required');
    END IF;
    INSERT INTO public.cmms_wo_labor_costs (work_log_id, company_id, hourly_rate_snapshot, rate_source, currency, exchange_rate_snapshot)
    VALUES (p_log, p_company, p_salary_rate, 'actual_salary',
            COALESCE(upper(p_salary_currency), v_currency), COALESCE(p_exchange_rate, 1));
    RETURN;
  END IF;

  IF p_wo.trade_id IS NOT NULL THEN
    SELECT t.hourly_rate INTO v_trade FROM public.cmms_trades t
     WHERE t.id = p_wo.trade_id AND t.company_id = p_company;
  END IF;
  INSERT INTO public.cmms_wo_labor_costs (work_log_id, company_id, hourly_rate_snapshot, rate_source, currency, exchange_rate_snapshot)
  VALUES (p_log, p_company, COALESCE(v_trade, v_default, 0),
          CASE WHEN v_trade IS NOT NULL THEN 'trade' ELSE 'default' END, v_currency, 1);
END $$;

-- End running sessions (of one employee, or everyone) on a work order and
-- price them. Returns how many were closed. Never touches the work order.
CREATE OR REPLACE FUNCTION public.cmms__close_sessions(
  p_company UUID, p_wo UUID, p_employee UUID, p_end_reason TEXT, p_note TEXT,
  p_actor_user UUID, p_actor_emp UUID, p_key TEXT
) RETURNS INTEGER LANGUAGE plpgsql SET search_path = public AS $$
DECLARE
  r RECORD;
  n INTEGER := 0;
BEGIN
  FOR r IN
    SELECT l.id, l.employee_id, l.work_order_id FROM public.cmms_wo_work_logs l
     WHERE l.company_id = p_company AND l.ended_at IS NULL
       AND l.work_order_id = p_wo
       AND (p_employee IS NULL OR l.employee_id = p_employee)
     FOR UPDATE
  LOOP
    UPDATE public.cmms_wo_work_logs
       SET ended_at = GREATEST(NOW(), started_at), end_reason = p_end_reason,
           summary_note = COALESCE(p_note, summary_note)
     WHERE id = r.id;
    UPDATE public.cmms_wo_labor_costs c
       SET labor_cost = ROUND(c.hourly_rate_snapshot * l.duration_minutes / 60.0, 2)
      FROM public.cmms_wo_work_logs l
     WHERE c.work_log_id = r.id AND l.id = r.id;
    PERFORM public.cmms__audit(p_company, 'work_log', r.id, r.work_order_id, 'session_stopped',
      p_actor_user, p_actor_emp, NULL, NULL,
      jsonb_build_object('employee_id', r.employee_id, 'end_reason', p_end_reason), p_key);
    n := n + 1;
  END LOOP;
  RETURN n;
END $$;

-- Bring every request linked to this work order as PRIMARY in line with its
-- primary work orders. Secondary links never move a request.
--   no primary work order left except cancelled ones → under_review
--   every non-cancelled primary work order closed     → resolved
--   otherwise                                         → in_progress
-- Rejected requests are never touched.
CREATE OR REPLACE FUNCTION public.cmms__sync_requests(
  p_company UUID, p_wo UUID, p_actor_user UUID, p_actor_emp UUID, p_key TEXT
) RETURNS VOID LANGUAGE plpgsql SET search_path = public AS $$
DECLARE
  r RECORD;
  v_live INTEGER;
  v_closed INTEGER;
  v_new TEXT;
BEGIN
  FOR r IN
    SELECT q.id, q.status FROM public.cmms_requests q
      JOIN public.cmms_request_work_orders rw ON rw.request_id = q.id AND rw.company_id = q.company_id
     WHERE rw.company_id = p_company AND rw.work_order_id = p_wo AND rw.relation_role = 'primary'
       AND q.status IN ('new', 'under_review', 'in_progress', 'resolved')
     ORDER BY q.id
     FOR UPDATE OF q
  LOOP
    SELECT count(*) FILTER (WHERE w.status <> 'cancelled'),
           count(*) FILTER (WHERE w.status = 'closed')
      INTO v_live, v_closed
      FROM public.cmms_request_work_orders rw
      JOIN public.cmms_work_orders w ON w.id = rw.work_order_id AND w.company_id = rw.company_id
     WHERE rw.company_id = p_company AND rw.request_id = r.id AND rw.relation_role = 'primary';

    v_new := CASE WHEN v_live = 0 THEN 'under_review'
                  WHEN v_live = v_closed THEN 'resolved'
                  ELSE 'in_progress' END;
    IF v_new <> r.status THEN
      UPDATE public.cmms_requests
         SET status = v_new,
             resolved_at = CASE WHEN v_new = 'resolved' THEN NOW() END,
             version = version + 1
       WHERE id = r.id;
      PERFORM public.cmms__audit(p_company, 'request', r.id, p_wo, 'status_from_work_order',
        p_actor_user, p_actor_emp, NULL, jsonb_build_object('status', r.status),
        jsonb_build_object('status', v_new), p_key);
    END IF;
  END LOOP;
END $$;

-- Release everyone still assigned (used when a work order closes or is cancelled).
CREATE OR REPLACE FUNCTION public.cmms__release_assignments(p_company UUID, p_wo UUID)
RETURNS VOID LANGUAGE sql SET search_path = public AS $$
  UPDATE public.cmms_wo_assignments
     SET status = 'released', ended_at = NOW()
   WHERE company_id = p_company AND work_order_id = p_wo AND status IN ('pending', 'accepted');
$$;

-- Put an asset back in service: close its open downtime, mark it operational.
CREATE OR REPLACE FUNCTION public.cmms__restore_asset(
  p_company UUID, p_asset UUID, p_wo UUID, p_actor_user UUID, p_actor_emp UUID, p_key TEXT
) RETURNS VOID LANGUAGE plpgsql SET search_path = public AS $$
DECLARE
  v_status TEXT;
BEGIN
  SELECT operational_status INTO v_status FROM public.cmms_assets
   WHERE id = p_asset AND company_id = p_company FOR UPDATE;
  IF NOT FOUND OR v_status IN ('retired', 'operational') THEN
    RETURN;
  END IF;
  UPDATE public.cmms_asset_downtime_logs
     SET ended_at = GREATEST(NOW(), started_at), closed_by = p_actor_user
   WHERE company_id = p_company AND asset_id = p_asset AND ended_at IS NULL;
  UPDATE public.cmms_assets SET operational_status = 'operational'
   WHERE id = p_asset AND company_id = p_company;
  PERFORM public.cmms__audit(p_company, 'asset', p_asset, p_wo, 'returned_to_service',
    p_actor_user, p_actor_emp, NULL, jsonb_build_object('operational_status', v_status),
    jsonb_build_object('operational_status', 'operational'), p_key);
END $$;

-- A new work order with its first cycle.
CREATE OR REPLACE FUNCTION public.cmms__create_wo(
  p_company UUID, p_origin TEXT, p_title TEXT, p_description TEXT, p_priority TEXT,
  p_location UUID, p_asset UUID, p_trade UUID, p_parent UUID,
  p_actor_user UUID, p_actor_emp UUID, p_key TEXT
) RETURNS public.cmms_work_orders LANGUAGE plpgsql SET search_path = public AS $$
DECLARE
  v_needs_approval BOOLEAN;
  v public.cmms_work_orders;
BEGIN
  IF p_title IS NULL OR length(btrim(p_title)) = 0 THEN
    PERFORM public.cmms__fail('CMVL0', 'a work order needs a title');
  END IF;
  IF p_priority IS NULL OR p_priority NOT IN ('P1', 'P2', 'P3', 'P4') THEN
    PERFORM public.cmms__fail('CMVL0', 'priority must be P1, P2, P3 or P4');
  END IF;
  IF p_location IS NULL AND p_asset IS NULL THEN
    PERFORM public.cmms__fail('CMVL0', 'a work order needs a location or an asset');
  END IF;
  SELECT s.require_wo_approval INTO v_needs_approval FROM public.cmms_settings s WHERE s.company_id = p_company;

  INSERT INTO public.cmms_work_orders
    (company_id, title, description, origin, location_id, asset_id, trade_id, priority, status,
     approved_at, parent_wo_id, created_by)
  VALUES (p_company, btrim(p_title), p_description, p_origin, p_location, p_asset, p_trade, p_priority,
          CASE WHEN COALESCE(v_needs_approval, FALSE) THEN 'pending_approval' ELSE 'open' END,
          CASE WHEN COALESCE(v_needs_approval, FALSE) THEN NULL ELSE NOW() END,
          p_parent, p_actor_user)
  RETURNING * INTO v;

  INSERT INTO public.cmms_wo_cycles (company_id, work_order_id, cycle_no) VALUES (p_company, v.id, 1);

  PERFORM public.cmms__audit(p_company, 'work_order', v.id, v.id, 'created', p_actor_user, p_actor_emp,
    NULL, NULL, public.cmms__wo_brief(v) || jsonb_build_object('wo_no', v.wo_no, 'origin', p_origin), p_key);
  RETURN v;
END $$;

-- ---------------------------------------------------------------------
-- Work orders: create
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.cmms_rpc_create_work_order(
  p_company_id UUID, p_title TEXT, p_priority TEXT,
  p_location_id UUID DEFAULT NULL, p_asset_id UUID DEFAULT NULL, p_trade_id UUID DEFAULT NULL,
  p_description TEXT DEFAULT NULL, p_parent_wo_id UUID DEFAULT NULL,
  p_actor_user_id UUID DEFAULT NULL, p_actor_employee_id UUID DEFAULT NULL,
  p_idempotency_key TEXT DEFAULT NULL
) RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_replay JSONB;
  v public.cmms_work_orders;
BEGIN
  v_replay := public.cmms__idem_begin(p_company_id, p_idempotency_key, 'create_work_order', p_actor_user_id);
  IF v_replay IS NOT NULL THEN RETURN v_replay; END IF;

  IF p_parent_wo_id IS NOT NULL THEN
    PERFORM public.cmms__lock_wo(p_company_id, p_parent_wo_id, NULL);
  END IF;
  v := public.cmms__create_wo(p_company_id, CASE WHEN p_parent_wo_id IS NULL THEN 'manual' ELSE 'follow_up' END,
         p_title, p_description, p_priority, p_location_id, p_asset_id, p_trade_id, p_parent_wo_id,
         p_actor_user_id, p_actor_employee_id, p_idempotency_key);

  RETURN public.cmms__idem_finish(p_company_id, p_idempotency_key,
    jsonb_build_object('work_order_id', v.id, 'wo_no', v.wo_no) || public.cmms__wo_brief(v));
END $$;

-- ---------------------------------------------------------------------
-- Requests
-- ---------------------------------------------------------------------
-- Convert a request into one or more work orders (each primary for it).
-- p_work_orders: [ { "title", "priority", "description"?, "trade_id"?,
--                    "location_id"?, "asset_id"? } ] — location / asset /
--                    trade default to the request's.
CREATE OR REPLACE FUNCTION public.cmms_rpc_convert_request(
  p_company_id UUID, p_request_id UUID, p_expected_version INTEGER, p_work_orders JSONB,
  p_actor_user_id UUID DEFAULT NULL, p_actor_employee_id UUID DEFAULT NULL,
  p_idempotency_key TEXT DEFAULT NULL
) RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_replay JSONB;
  v_req public.cmms_requests;
  v_el JSONB;
  v_wo public.cmms_work_orders;
  v_ids JSONB := '[]'::JSONB;
BEGIN
  v_replay := public.cmms__idem_begin(p_company_id, p_idempotency_key, 'convert_request', p_actor_user_id);
  IF v_replay IS NOT NULL THEN RETURN v_replay; END IF;
  IF p_expected_version IS NULL THEN
    PERFORM public.cmms__fail('CMVL0', 'expected_version is required');
  END IF;

  v_req := public.cmms__lock_request(p_company_id, p_request_id, p_expected_version);
  IF v_req.status NOT IN ('new', 'under_review') THEN
    PERFORM public.cmms__fail('CMIS0', format('a %s request cannot be converted', v_req.status));
  END IF;
  IF p_work_orders IS NULL OR jsonb_typeof(p_work_orders) <> 'array'
     OR jsonb_array_length(p_work_orders) NOT BETWEEN 1 AND 10 THEN
    PERFORM public.cmms__fail('CMVL0', 'give between 1 and 10 work orders');
  END IF;

  FOR v_el IN SELECT * FROM jsonb_array_elements(p_work_orders) LOOP
    v_wo := public.cmms__create_wo(p_company_id, 'request',
      v_el->>'title', NULLIF(v_el->>'description', ''), v_el->>'priority',
      COALESCE(NULLIF(v_el->>'location_id', '')::UUID, v_req.location_id),
      CASE WHEN v_el ? 'asset_id' THEN NULLIF(v_el->>'asset_id', '')::UUID
           WHEN v_el ? 'location_id' THEN NULL
           ELSE v_req.asset_id END,
      COALESCE(NULLIF(v_el->>'trade_id', '')::UUID, v_req.trade_id),
      NULL, p_actor_user_id, p_actor_employee_id, p_idempotency_key);
    INSERT INTO public.cmms_request_work_orders (company_id, request_id, work_order_id, relation_role, linked_by)
    VALUES (p_company_id, p_request_id, v_wo.id, 'primary', p_actor_user_id);
    v_ids := v_ids || jsonb_build_object('work_order_id', v_wo.id, 'wo_no', v_wo.wo_no, 'status', v_wo.status);
  END LOOP;

  PERFORM public.cmms__audit(p_company_id, 'request', p_request_id, NULL, 'converted',
    p_actor_user_id, p_actor_employee_id, NULL, jsonb_build_object('status', v_req.status),
    jsonb_build_object('work_orders', v_ids), p_idempotency_key);
  -- Sets the request to in_progress (and bumps its version).
  PERFORM public.cmms__sync_requests(p_company_id, (v_ids->0->>'work_order_id')::UUID,
    p_actor_user_id, p_actor_employee_id, p_idempotency_key);

  RETURN public.cmms__idem_finish(p_company_id, p_idempotency_key, jsonb_build_object(
    'request_id', p_request_id,
    'request_version', (SELECT version FROM public.cmms_requests WHERE id = p_request_id),
    'request_status', (SELECT status FROM public.cmms_requests WHERE id = p_request_id),
    'work_orders', v_ids));
END $$;

-- Attach a request (e.g. a duplicate) to an existing work order. 'primary'
-- (the default) means the request is resolved when that work order closes;
-- 'secondary' only relates them.
CREATE OR REPLACE FUNCTION public.cmms_rpc_link_request(
  p_company_id UUID, p_request_id UUID, p_expected_version INTEGER, p_work_order_id UUID,
  p_relation_role TEXT DEFAULT 'primary',
  p_actor_user_id UUID DEFAULT NULL, p_actor_employee_id UUID DEFAULT NULL,
  p_idempotency_key TEXT DEFAULT NULL
) RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_replay JSONB;
  v_req public.cmms_requests;
  v_wo public.cmms_work_orders;
BEGIN
  v_replay := public.cmms__idem_begin(p_company_id, p_idempotency_key, 'link_request', p_actor_user_id);
  IF v_replay IS NOT NULL THEN RETURN v_replay; END IF;
  IF p_expected_version IS NULL THEN
    PERFORM public.cmms__fail('CMVL0', 'expected_version is required');
  END IF;
  IF p_relation_role NOT IN ('primary', 'secondary') THEN
    PERFORM public.cmms__fail('CMVL0', 'relation role must be primary or secondary');
  END IF;

  v_req := public.cmms__lock_request(p_company_id, p_request_id, p_expected_version);
  IF v_req.status NOT IN ('new', 'under_review', 'in_progress') THEN
    PERFORM public.cmms__fail('CMIS0', format('a %s request cannot be linked', v_req.status));
  END IF;
  v_wo := public.cmms__lock_wo(p_company_id, p_work_order_id, NULL);
  IF v_wo.status IN ('closed', 'cancelled') THEN
    PERFORM public.cmms__fail('CMIS0', format('cannot link to a %s work order', v_wo.status));
  END IF;
  IF EXISTS (SELECT 1 FROM public.cmms_request_work_orders
              WHERE request_id = p_request_id AND work_order_id = p_work_order_id) THEN
    PERFORM public.cmms__fail('CMVL0', 'already linked');
  END IF;

  INSERT INTO public.cmms_request_work_orders (company_id, request_id, work_order_id, relation_role, linked_by)
  VALUES (p_company_id, p_request_id, p_work_order_id, p_relation_role, p_actor_user_id);
  UPDATE public.cmms_requests SET version = version + 1 WHERE id = p_request_id;
  PERFORM public.cmms__audit(p_company_id, 'request', p_request_id, p_work_order_id, 'linked',
    p_actor_user_id, p_actor_employee_id, NULL, NULL,
    jsonb_build_object('work_order_id', p_work_order_id, 'relation_role', p_relation_role), p_idempotency_key);
  PERFORM public.cmms__sync_requests(p_company_id, p_work_order_id, p_actor_user_id, p_actor_employee_id, p_idempotency_key);

  RETURN public.cmms__idem_finish(p_company_id, p_idempotency_key, jsonb_build_object(
    'request_id', p_request_id, 'work_order_id', p_work_order_id,
    'request_version', (SELECT version FROM public.cmms_requests WHERE id = p_request_id),
    'request_status', (SELECT status FROM public.cmms_requests WHERE id = p_request_id)));
END $$;

-- review: new → under_review.   reject: new / under_review → rejected (reason).
CREATE OR REPLACE FUNCTION public.cmms_rpc_transition_request(
  p_company_id UUID, p_request_id UUID, p_action TEXT, p_expected_version INTEGER,
  p_reason TEXT DEFAULT NULL,
  p_actor_user_id UUID DEFAULT NULL, p_actor_employee_id UUID DEFAULT NULL,
  p_idempotency_key TEXT DEFAULT NULL
) RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_replay JSONB;
  v_req public.cmms_requests;
  v_new TEXT;
  v_reason TEXT;
BEGIN
  v_replay := public.cmms__idem_begin(p_company_id, p_idempotency_key, 'request:' || COALESCE(p_action, ''), p_actor_user_id);
  IF v_replay IS NOT NULL THEN RETURN v_replay; END IF;
  IF p_expected_version IS NULL THEN
    PERFORM public.cmms__fail('CMVL0', 'expected_version is required');
  END IF;
  v_req := public.cmms__lock_request(p_company_id, p_request_id, p_expected_version);

  IF p_action = 'review' THEN
    IF v_req.status <> 'new' THEN
      PERFORM public.cmms__fail('CMIS0', format('a %s request cannot be moved to review', v_req.status));
    END IF;
    v_new := 'under_review';
    UPDATE public.cmms_requests SET status = v_new, version = version + 1 WHERE id = p_request_id;
  ELSIF p_action = 'reject' THEN
    IF v_req.status NOT IN ('new', 'under_review') THEN
      PERFORM public.cmms__fail('CMIS0', format('a %s request cannot be rejected', v_req.status));
    END IF;
    v_reason := public.cmms__require_reason(p_reason, 'rejecting a request');
    v_new := 'rejected';
    UPDATE public.cmms_requests
       SET status = v_new, rejection_reason = v_reason, rejected_at = NOW(), rejected_by = p_actor_user_id,
           version = version + 1
     WHERE id = p_request_id;
  ELSE
    PERFORM public.cmms__fail('CMVL0', format('unknown request action %s', p_action));
  END IF;

  PERFORM public.cmms__audit(p_company_id, 'request', p_request_id, NULL, p_action,
    p_actor_user_id, p_actor_employee_id, v_reason,
    jsonb_build_object('status', v_req.status), jsonb_build_object('status', v_new), p_idempotency_key);
  RETURN public.cmms__idem_finish(p_company_id, p_idempotency_key, jsonb_build_object(
    'request_id', p_request_id, 'status', v_new, 'version', v_req.version + 1));
END $$;

-- ---------------------------------------------------------------------
-- Work orders: transitions
-- ---------------------------------------------------------------------
-- p_action and where it may start:
--   approve          pending_approval → open
--   emergency_start  pending_approval / open → in_progress (P1, or a reason;
--                    the reason is kept for P1 too). Fills work_started_at
--                    and first_response_at as if work began now.
--   put_on_hold      open / in_progress → on_hold
--                    options: { "hold_reason_id": uuid (required), "note" }
--                    closes running sessions (end_reason wo_on_hold)
--   resume           on_hold → in_progress (work had started) / open
--   complete_work    in_progress → pending_verification, or closed when the
--                    company does not require a quality check
--                    refuses while a required checklist item is not done;
--                    closes running sessions (wo_completed);
--                    options: { "restore_asset": true, "completion_note",
--                               "is_temporary_fix": true }
--   verify_approve   pending_verification → closed
--   verify_reject    pending_verification → open, in a new cycle (reason)
--   reopen           closed → open, in a new cycle (reason); the old cycle
--                    stays as it was
--                    Both copy the cycle's checklists into the new cycle with
--                    every item undone, and clear work_completed_at (the old
--                    date stays on the old cycle).
--   cancel           any open state → cancelled (reason); closes sessions
--                    (wo_cancelled), ends a hold, releases assignees
--   set_priority     options: { "priority": "P1".."P4" }
-- Closing, cancelling and reopening bring PRIMARY requests in line.
CREATE OR REPLACE FUNCTION public.cmms_rpc_transition_wo(
  p_company_id UUID, p_work_order_id UUID, p_action TEXT, p_expected_version INTEGER,
  p_reason TEXT DEFAULT NULL, p_options JSONB DEFAULT '{}'::JSONB,
  p_actor_user_id UUID DEFAULT NULL, p_actor_employee_id UUID DEFAULT NULL,
  p_idempotency_key TEXT DEFAULT NULL
) RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_replay JSONB;
  v public.cmms_work_orders;
  v_after public.cmms_work_orders;
  v_opts JSONB := COALESCE(p_options, '{}'::JSONB);
  v_reason TEXT;
  v_status TEXT;
  v_hold_reason public.cmms_hold_reasons;
  v_verify BOOLEAN;
  v_missing INTEGER;
  v_closed_sessions INTEGER := 0;
  v_sync BOOLEAN := FALSE;
BEGIN
  v_replay := public.cmms__idem_begin(p_company_id, p_idempotency_key, 'wo:' || COALESCE(p_action, ''), p_actor_user_id);
  IF v_replay IS NOT NULL THEN RETURN v_replay; END IF;
  IF p_expected_version IS NULL THEN
    PERFORM public.cmms__fail('CMVL0', 'expected_version is required');
  END IF;
  v := public.cmms__lock_wo(p_company_id, p_work_order_id, p_expected_version);
  v_status := v.status;

  IF v.status IN ('closed', 'cancelled') AND p_action NOT IN ('reopen') THEN
    PERFORM public.cmms__fail('CMIS0', format('a %s work order cannot be changed', v.status));
  END IF;

  CASE p_action
  WHEN 'approve' THEN
    IF v.status <> 'pending_approval' THEN
      PERFORM public.cmms__fail('CMIS0', format('only a work order waiting for approval can be approved (it is %s)', v.status));
    END IF;
    v_status := 'open';
    UPDATE public.cmms_work_orders SET approved_at = NOW() WHERE id = v.id;

  WHEN 'emergency_start' THEN
    IF v.status NOT IN ('pending_approval', 'open') THEN
      PERFORM public.cmms__fail('CMIS0', format('emergency start is not possible from %s', v.status));
    END IF;
    IF v.priority <> 'P1' THEN
      v_reason := public.cmms__require_reason(p_reason, 'an emergency start below P1');
    ELSE
      v_reason := NULLIF(btrim(p_reason), '');
    END IF;
    v_status := 'in_progress';
    UPDATE public.cmms_work_orders
       SET approved_at = COALESCE(approved_at, NOW()),
           work_started_at = COALESCE(work_started_at, NOW()),
           first_response_at = COALESCE(first_response_at, NOW())
     WHERE id = v.id;
    UPDATE public.cmms_wo_cycles SET work_started_at = COALESCE(work_started_at, NOW())
     WHERE company_id = p_company_id AND work_order_id = v.id AND cycle_no = v.current_cycle_no;

  WHEN 'put_on_hold' THEN
    IF v.status NOT IN ('open', 'in_progress') THEN
      PERFORM public.cmms__fail('CMIS0', format('a %s work order cannot be put on hold', v.status));
    END IF;
    IF NULLIF(v_opts->>'hold_reason_id', '') IS NULL THEN
      PERFORM public.cmms__fail('CMVL0', 'putting on hold needs a hold reason');
    END IF;
    SELECT * INTO v_hold_reason FROM public.cmms_hold_reasons
     WHERE id = (v_opts->>'hold_reason_id')::UUID AND company_id = p_company_id AND is_active;
    IF NOT FOUND THEN
      PERFORM public.cmms__fail('CMVL0', 'unknown or inactive hold reason');
    END IF;
    v_reason := COALESCE(NULLIF(btrim(v_opts->>'note'), ''), v_hold_reason.name);
    v_closed_sessions := public.cmms__close_sessions(p_company_id, v.id, NULL, 'wo_on_hold', NULL,
      p_actor_user_id, p_actor_employee_id, p_idempotency_key);
    INSERT INTO public.cmms_wo_holds
      (company_id, work_order_id, cycle_no, reason_id, note, pauses_sla, approval_status, requested_by)
    VALUES (p_company_id, v.id, v.current_cycle_no, v_hold_reason.id, NULLIF(btrim(v_opts->>'note'), ''),
            v_hold_reason.pauses_sla,
            CASE WHEN v_hold_reason.requires_approval THEN 'pending' ELSE 'not_required' END,
            p_actor_user_id);
    v_status := 'on_hold';

  WHEN 'resume' THEN
    IF v.status <> 'on_hold' THEN
      PERFORM public.cmms__fail('CMIS0', format('only a work order on hold can resume (it is %s)', v.status));
    END IF;
    UPDATE public.cmms_wo_holds SET ended_at = GREATEST(NOW(), started_at), ended_by = p_actor_user_id
     WHERE company_id = p_company_id AND work_order_id = v.id AND ended_at IS NULL;
    v_status := CASE WHEN EXISTS (SELECT 1 FROM public.cmms_wo_work_logs l
                                   WHERE l.company_id = p_company_id AND l.work_order_id = v.id
                                     AND l.cycle_no = v.current_cycle_no)
                     THEN 'in_progress' ELSE 'open' END;

  WHEN 'complete_work' THEN
    IF v.status <> 'in_progress' THEN
      PERFORM public.cmms__fail('CMIS0', format('only work in progress can be completed (it is %s)', v.status));
    END IF;
    SELECT count(*) INTO v_missing
      FROM public.cmms_wo_checklists c, jsonb_array_elements(c.items) it
     WHERE c.company_id = p_company_id AND c.work_order_id = v.id AND c.cycle_no = v.current_cycle_no
       AND COALESCE((it->>'required')::BOOLEAN, FALSE)
       AND NOT COALESCE((it->>'done')::BOOLEAN, FALSE);
    IF v_missing > 0 THEN
      PERFORM public.cmms__fail('CMVL0', format('%s required checklist item(s) not done', v_missing));
    END IF;
    v_closed_sessions := public.cmms__close_sessions(p_company_id, v.id, NULL, 'wo_completed', NULL,
      p_actor_user_id, p_actor_employee_id, p_idempotency_key);
    SELECT COALESCE(s.require_quality_verification, TRUE) INTO v_verify
      FROM (SELECT 1) one LEFT JOIN public.cmms_settings s ON s.company_id = p_company_id;
    UPDATE public.cmms_wo_cycles
       SET status = CASE WHEN v_verify THEN 'pending_verification' ELSE 'approved' END,
           completed_at = NOW(), completion_note = NULLIF(btrim(v_opts->>'completion_note'), '')
     WHERE company_id = p_company_id AND work_order_id = v.id AND cycle_no = v.current_cycle_no;
    UPDATE public.cmms_work_orders
       SET work_completed_at = NOW(),
           closed_at = CASE WHEN v_verify THEN closed_at ELSE NOW() END,
           is_temporary_fix = COALESCE((v_opts->>'is_temporary_fix')::BOOLEAN, is_temporary_fix)
     WHERE id = v.id;
    IF COALESCE((v_opts->>'restore_asset')::BOOLEAN, FALSE) AND v.asset_id IS NOT NULL THEN
      PERFORM public.cmms__restore_asset(p_company_id, v.asset_id, v.id, p_actor_user_id, p_actor_employee_id, p_idempotency_key);
    END IF;
    IF v_verify THEN
      v_status := 'pending_verification';
    ELSE
      v_status := 'closed';
      PERFORM public.cmms__release_assignments(p_company_id, v.id);
      v_sync := TRUE;
    END IF;

  WHEN 'verify_approve' THEN
    IF v.status <> 'pending_verification' THEN
      PERFORM public.cmms__fail('CMIS0', format('only completed work can be approved (it is %s)', v.status));
    END IF;
    UPDATE public.cmms_wo_cycles
       SET status = 'approved', verified_at = NOW(), verified_by = p_actor_user_id
     WHERE company_id = p_company_id AND work_order_id = v.id AND cycle_no = v.current_cycle_no;
    UPDATE public.cmms_work_orders SET verified_at = NOW(), closed_at = NOW() WHERE id = v.id;
    PERFORM public.cmms__release_assignments(p_company_id, v.id);
    v_status := 'closed';
    v_sync := TRUE;

  WHEN 'verify_reject', 'reopen' THEN
    IF p_action = 'verify_reject' AND v.status <> 'pending_verification' THEN
      PERFORM public.cmms__fail('CMIS0', format('only completed work can be rejected (it is %s)', v.status));
    END IF;
    IF p_action = 'reopen' AND v.status <> 'closed' THEN
      PERFORM public.cmms__fail('CMIS0', format('only a closed work order can be reopened (it is %s)', v.status));
    END IF;
    v_reason := public.cmms__require_reason(p_reason,
      CASE WHEN p_action = 'reopen' THEN 'reopening' ELSE 'rejecting the work' END);
    IF p_action = 'verify_reject' THEN
      UPDATE public.cmms_wo_cycles
         SET status = 'rejected', outcome_reason = v_reason, verified_at = NOW(), verified_by = p_actor_user_id
       WHERE company_id = p_company_id AND work_order_id = v.id AND cycle_no = v.current_cycle_no;
    END IF;
    -- The previous cycle keeps its record; work continues in a new one.
    INSERT INTO public.cmms_wo_cycles (company_id, work_order_id, cycle_no, outcome_reason)
    VALUES (p_company_id, v.id, v.current_cycle_no + 1, v_reason);
    -- The new cycle is checked again: same checklists, every item undone.
    INSERT INTO public.cmms_wo_checklists (company_id, work_order_id, cycle_no, template_id, name, items)
    SELECT c.company_id, c.work_order_id, v.current_cycle_no + 1, c.template_id, c.name,
           COALESCE((SELECT jsonb_agg((it - 'done_at' - 'done_by' - 'note') || jsonb_build_object('done', FALSE)
                                      ORDER BY ord)
                       FROM jsonb_array_elements(c.items) WITH ORDINALITY AS t(it, ord)), '[]'::JSONB)
      FROM public.cmms_wo_checklists c
     WHERE c.company_id = p_company_id AND c.work_order_id = v.id AND c.cycle_no = v.current_cycle_no;
    -- The completion date of the old cycle stays on that cycle.
    UPDATE public.cmms_work_orders
       SET current_cycle_no = current_cycle_no + 1,
           reopen_count = reopen_count + CASE WHEN p_action = 'reopen' THEN 1 ELSE 0 END,
           closed_at = NULL, verified_at = NULL, work_completed_at = NULL, status = 'open'
     WHERE id = v.id;
    v_status := 'open';
    v_sync := p_action = 'reopen';

  WHEN 'cancel' THEN
    v_reason := public.cmms__require_reason(p_reason, 'cancelling');
    v_closed_sessions := public.cmms__close_sessions(p_company_id, v.id, NULL, 'wo_cancelled', NULL,
      p_actor_user_id, p_actor_employee_id, p_idempotency_key);
    UPDATE public.cmms_wo_holds SET ended_at = GREATEST(NOW(), started_at), ended_by = p_actor_user_id
     WHERE company_id = p_company_id AND work_order_id = v.id AND ended_at IS NULL;
    PERFORM public.cmms__release_assignments(p_company_id, v.id);
    UPDATE public.cmms_wo_cycles SET status = 'cancelled'
     WHERE company_id = p_company_id AND work_order_id = v.id AND status IN ('active', 'pending_verification');
    UPDATE public.cmms_work_orders SET cancelled_at = NOW(), cancel_reason = v_reason WHERE id = v.id;
    v_status := 'cancelled';
    v_sync := TRUE;

  WHEN 'set_priority' THEN
    IF NULLIF(v_opts->>'priority', '') IS NULL OR (v_opts->>'priority') NOT IN ('P1', 'P2', 'P3', 'P4') THEN
      PERFORM public.cmms__fail('CMVL0', 'priority must be P1, P2, P3 or P4');
    END IF;
    IF v_opts->>'priority' = v.priority THEN
      PERFORM public.cmms__fail('CMVL0', 'the work order already has this priority');
    END IF;
    v_reason := NULLIF(btrim(p_reason), '');
    UPDATE public.cmms_work_orders SET priority = v_opts->>'priority' WHERE id = v.id;

  ELSE
    PERFORM public.cmms__fail('CMVL0', format('unknown work order action %s', p_action));
  END CASE;

  UPDATE public.cmms_work_orders SET status = v_status, version = version + 1
   WHERE id = v.id
  RETURNING * INTO v_after;

  PERFORM public.cmms__audit(p_company_id, 'work_order', v.id, v.id, p_action,
    p_actor_user_id, p_actor_employee_id, v_reason,
    public.cmms__wo_brief(v),
    public.cmms__wo_brief(v_after) || jsonb_build_object('sessions_closed', v_closed_sessions)
      || CASE WHEN p_action IN ('put_on_hold', 'complete_work') THEN jsonb_build_object('options', v_opts) ELSE '{}'::JSONB END,
    p_idempotency_key);

  IF v_sync THEN
    PERFORM public.cmms__sync_requests(p_company_id, v.id, p_actor_user_id, p_actor_employee_id, p_idempotency_key);
  END IF;

  RETURN public.cmms__idem_finish(p_company_id, p_idempotency_key,
    jsonb_build_object('work_order_id', v.id, 'sessions_closed', v_closed_sessions) || public.cmms__wo_brief(v_after));
END $$;

-- ---------------------------------------------------------------------
-- Assignments
-- ---------------------------------------------------------------------
--   assign    add p_employee_id (lead by default) as pending
--   accept    p_employee_id accepts their pending assignment
--   decline   p_employee_id declines (reason)
--   reassign  hand the live lead to p_employee_id; the previous lead's
--             running session closes (end_reason reassigned).
--             first_assigned_at / first_response_at keep their first values.
--             A member is not reassigned: release them, then assign.
--   release   take p_employee_id off the job (their session closes)
-- The person must be an active technician / team lead of this company.
CREATE OR REPLACE FUNCTION public.cmms_rpc_manage_assignment(
  p_company_id UUID, p_work_order_id UUID, p_action TEXT, p_employee_id UUID,
  p_expected_version INTEGER DEFAULT NULL, p_assignment_role TEXT DEFAULT 'lead',
  p_is_override BOOLEAN DEFAULT FALSE, p_override_reason TEXT DEFAULT NULL, p_reason TEXT DEFAULT NULL,
  p_actor_user_id UUID DEFAULT NULL, p_actor_employee_id UUID DEFAULT NULL,
  p_idempotency_key TEXT DEFAULT NULL
) RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_replay JSONB;
  v public.cmms_work_orders;
  v_after public.cmms_work_orders;
  v_asg public.cmms_wo_assignments;
  v_new_id UUID;
  v_reason TEXT;
BEGIN
  v_replay := public.cmms__idem_begin(p_company_id, p_idempotency_key, 'assignment:' || COALESCE(p_action, ''), p_actor_user_id);
  IF v_replay IS NOT NULL THEN RETURN v_replay; END IF;
  IF p_employee_id IS NULL THEN
    PERFORM public.cmms__fail('CMVL0', 'employee is required');
  END IF;
  IF p_assignment_role NOT IN ('lead', 'member') THEN
    PERFORM public.cmms__fail('CMVL0', 'assignment role must be lead or member');
  END IF;
  -- Manager actions must say which version they saw.
  IF p_action IN ('assign', 'reassign', 'release') AND p_expected_version IS NULL THEN
    PERFORM public.cmms__fail('CMVL0', 'expected_version is required');
  END IF;
  v := public.cmms__lock_wo(p_company_id, p_work_order_id, p_expected_version);
  IF v.status IN ('closed', 'cancelled', 'pending_verification') THEN
    PERFORM public.cmms__fail('CMIS0', format('assignments cannot change on a %s work order', v.status));
  END IF;

  IF p_action IN ('assign', 'reassign') THEN
    IF v.status = 'pending_approval' THEN
      PERFORM public.cmms__fail('CMIS0', 'approve the work order before assigning it');
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM public.cmms_staff s
        JOIN public.employees e ON e.id = s.employee_id AND e.company_id = s.company_id
       WHERE s.company_id = p_company_id AND s.employee_id = p_employee_id AND s.is_active
         AND s.roles && ARRAY['technician', 'team_lead']::TEXT[]
         AND e.status IS DISTINCT FROM 'terminated'
    ) THEN
      PERFORM public.cmms__fail('CMVL0', 'this person is not an active technician');
    END IF;
    IF p_is_override THEN
      v_reason := public.cmms__require_reason(p_override_reason, 'an assignment outside the rules');
    END IF;
  END IF;

  IF p_action = 'assign' THEN
    IF EXISTS (SELECT 1 FROM public.cmms_wo_assignments
                WHERE work_order_id = v.id AND employee_id = p_employee_id AND status IN ('pending', 'accepted')) THEN
      PERFORM public.cmms__fail('CMIS0', 'this person is already on the work order');
    END IF;
    IF p_assignment_role = 'lead' AND EXISTS (
      SELECT 1 FROM public.cmms_wo_assignments
       WHERE work_order_id = v.id AND assignment_role = 'lead' AND status IN ('pending', 'accepted')) THEN
      PERFORM public.cmms__fail('CMIS0', 'the work order already has a lead; reassign instead');
    END IF;
    INSERT INTO public.cmms_wo_assignments
      (company_id, work_order_id, employee_id, assignment_role, is_override, override_reason, assigned_by)
    VALUES (p_company_id, v.id, p_employee_id, p_assignment_role, p_is_override, v_reason, p_actor_user_id)
    RETURNING id INTO v_new_id;
    UPDATE public.cmms_work_orders SET first_assigned_at = COALESCE(first_assigned_at, NOW()) WHERE id = v.id;

  ELSIF p_action IN ('accept', 'decline') THEN
    SELECT * INTO v_asg FROM public.cmms_wo_assignments
     WHERE work_order_id = v.id AND employee_id = p_employee_id AND status = 'pending'
     FOR UPDATE;
    IF NOT FOUND THEN
      PERFORM public.cmms__fail('CMIS0', 'no pending assignment for this person');
    END IF;
    IF p_action = 'accept' THEN
      UPDATE public.cmms_wo_assignments SET status = 'accepted', responded_at = NOW() WHERE id = v_asg.id;
      UPDATE public.cmms_work_orders SET first_response_at = COALESCE(first_response_at, NOW()) WHERE id = v.id;
    ELSE
      v_reason := public.cmms__require_reason(p_reason, 'declining');
      UPDATE public.cmms_wo_assignments
         SET status = 'declined', decline_reason = v_reason, responded_at = NOW(), ended_at = NOW()
       WHERE id = v_asg.id;
    END IF;
    v_new_id := v_asg.id;

  ELSIF p_action = 'reassign' THEN
    IF p_assignment_role <> 'lead' THEN
      PERFORM public.cmms__fail('CMVL0', 'only the lead is reassigned; for a member use release, then assign');
    END IF;
    SELECT * INTO v_asg FROM public.cmms_wo_assignments
     WHERE work_order_id = v.id AND assignment_role = 'lead' AND status IN ('pending', 'accepted')
     FOR UPDATE;
    IF NOT FOUND THEN
      PERFORM public.cmms__fail('CMIS0', 'no live lead to reassign; assign instead');
    END IF;
    IF v_asg.employee_id = p_employee_id THEN
      PERFORM public.cmms__fail('CMVL0', 'the work order is already with this person');
    END IF;
    IF EXISTS (SELECT 1 FROM public.cmms_wo_assignments
                WHERE work_order_id = v.id AND employee_id = p_employee_id AND status IN ('pending', 'accepted')) THEN
      PERFORM public.cmms__fail('CMIS0', 'this person is already on the work order');
    END IF;
    PERFORM public.cmms__close_sessions(p_company_id, v.id, v_asg.employee_id, 'reassigned', NULL,
      p_actor_user_id, p_actor_employee_id, p_idempotency_key);
    UPDATE public.cmms_wo_assignments SET status = 'reassigned', ended_at = NOW() WHERE id = v_asg.id;
    INSERT INTO public.cmms_wo_assignments
      (company_id, work_order_id, employee_id, assignment_role, is_override, override_reason, assigned_by)
    VALUES (p_company_id, v.id, p_employee_id, p_assignment_role, p_is_override, v_reason, p_actor_user_id)
    RETURNING id INTO v_new_id;
    v_reason := COALESCE(v_reason, NULLIF(btrim(p_reason), ''));

  ELSIF p_action = 'release' THEN
    SELECT * INTO v_asg FROM public.cmms_wo_assignments
     WHERE work_order_id = v.id AND employee_id = p_employee_id AND status IN ('pending', 'accepted')
     FOR UPDATE;
    IF NOT FOUND THEN
      PERFORM public.cmms__fail('CMIS0', 'this person is not on the work order');
    END IF;
    PERFORM public.cmms__close_sessions(p_company_id, v.id, p_employee_id, 'system', NULL,
      p_actor_user_id, p_actor_employee_id, p_idempotency_key);
    UPDATE public.cmms_wo_assignments SET status = 'released', ended_at = NOW() WHERE id = v_asg.id;
    v_new_id := v_asg.id;
    v_reason := NULLIF(btrim(p_reason), '');

  ELSE
    PERFORM public.cmms__fail('CMVL0', format('unknown assignment action %s', p_action));
  END IF;

  UPDATE public.cmms_work_orders SET version = version + 1 WHERE id = v.id RETURNING * INTO v_after;
  PERFORM public.cmms__audit(p_company_id, 'assignment', v_new_id, v.id, p_action,
    p_actor_user_id, p_actor_employee_id, v_reason,
    CASE WHEN v_asg.id IS NOT NULL THEN jsonb_build_object('employee_id', v_asg.employee_id, 'status', v_asg.status) END,
    jsonb_build_object('employee_id', p_employee_id, 'role', p_assignment_role, 'is_override', p_is_override),
    p_idempotency_key);

  RETURN public.cmms__idem_finish(p_company_id, p_idempotency_key,
    jsonb_build_object('work_order_id', v.id, 'assignment_id', v_new_id) || public.cmms__wo_brief(v_after));
END $$;

-- ---------------------------------------------------------------------
-- Work sessions
-- ---------------------------------------------------------------------
--   start  the employee must hold an accepted assignment; the work order must
--          be open or in progress (an open one moves to in progress). One
--          running session per technician across all work orders. A repeated
--          client_event_id returns the existing session.
--          The labour rate is snapshotted now (see cmms__price_session);
--          p_salary_hourly_rate is required when the company prices labour
--          from salaries.
--   stop   ends that employee's running session (end_reason manual or
--          shift_end) and prices it. The work order does not change.
CREATE OR REPLACE FUNCTION public.cmms_rpc_labor_session(
  p_company_id UUID, p_work_order_id UUID, p_action TEXT, p_employee_id UUID,
  p_expected_version INTEGER DEFAULT NULL, p_client_event_id TEXT DEFAULT NULL,
  p_end_reason TEXT DEFAULT 'manual', p_summary_note TEXT DEFAULT NULL,
  p_salary_hourly_rate NUMERIC DEFAULT NULL, p_salary_currency TEXT DEFAULT NULL, p_exchange_rate NUMERIC DEFAULT NULL,
  p_actor_user_id UUID DEFAULT NULL, p_actor_employee_id UUID DEFAULT NULL,
  p_idempotency_key TEXT DEFAULT NULL
) RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_replay JSONB;
  v public.cmms_work_orders;
  v_after public.cmms_work_orders;
  v_log public.cmms_wo_work_logs;
  v_other INTEGER;
  v_closed INTEGER;
BEGIN
  v_replay := public.cmms__idem_begin(p_company_id, p_idempotency_key, 'session:' || COALESCE(p_action, ''), p_actor_user_id);
  IF v_replay IS NOT NULL THEN RETURN v_replay; END IF;
  IF p_employee_id IS NULL THEN
    PERFORM public.cmms__fail('CMVL0', 'employee is required');
  END IF;

  IF p_action = 'start' THEN
    IF p_client_event_id IS NOT NULL THEN
      SELECT * INTO v_log FROM public.cmms_wo_work_logs
       WHERE company_id = p_company_id AND client_event_id = p_client_event_id;
      IF FOUND THEN
        RETURN public.cmms__idem_finish(p_company_id, p_idempotency_key,
          jsonb_build_object('work_log_id', v_log.id, 'work_order_id', v_log.work_order_id,
                             'started_at', v_log.started_at, 'replayed', TRUE));
      END IF;
    END IF;
    v := public.cmms__lock_wo(p_company_id, p_work_order_id, p_expected_version);
    IF v.status NOT IN ('open', 'in_progress') THEN
      PERFORM public.cmms__fail('CMIS0', format('work cannot start on a %s work order', v.status));
    END IF;
    IF NOT EXISTS (SELECT 1 FROM public.cmms_wo_assignments
                    WHERE work_order_id = v.id AND employee_id = p_employee_id AND status = 'accepted') THEN
      PERFORM public.cmms__fail('CMVL0', 'accept the work order before starting');
    END IF;
    SELECT w.wo_no INTO v_other FROM public.cmms_wo_work_logs l
      JOIN public.cmms_work_orders w ON w.id = l.work_order_id
     WHERE l.company_id = p_company_id AND l.employee_id = p_employee_id AND l.ended_at IS NULL;
    IF FOUND THEN
      PERFORM public.cmms__fail('CMIS0', format('already working on work order %s; stop that session first', v_other));
    END IF;

    INSERT INTO public.cmms_wo_work_logs (company_id, work_order_id, cycle_no, employee_id, client_event_id)
    VALUES (p_company_id, v.id, v.current_cycle_no, p_employee_id, p_client_event_id)
    RETURNING * INTO v_log;
    PERFORM public.cmms__price_session(p_company_id, v_log.id, v, p_salary_hourly_rate, p_salary_currency, p_exchange_rate);

    UPDATE public.cmms_wo_cycles SET work_started_at = COALESCE(work_started_at, NOW())
     WHERE company_id = p_company_id AND work_order_id = v.id AND cycle_no = v.current_cycle_no;
    UPDATE public.cmms_work_orders
       SET work_started_at = COALESCE(work_started_at, NOW()),
           first_response_at = COALESCE(first_response_at, NOW()),
           status = CASE WHEN status = 'open' THEN 'in_progress' ELSE status END,
           version = version + CASE WHEN status = 'open' THEN 1 ELSE 0 END
     WHERE id = v.id
    RETURNING * INTO v_after;

    PERFORM public.cmms__audit(p_company_id, 'work_log', v_log.id, v.id, 'session_started',
      p_actor_user_id, p_actor_employee_id, NULL, public.cmms__wo_brief(v),
      public.cmms__wo_brief(v_after) || jsonb_build_object('employee_id', p_employee_id), p_idempotency_key);

    RETURN public.cmms__idem_finish(p_company_id, p_idempotency_key,
      jsonb_build_object('work_log_id', v_log.id, 'work_order_id', v.id, 'started_at', v_log.started_at)
        || public.cmms__wo_brief(v_after));

  ELSIF p_action = 'stop' THEN
    IF p_end_reason NOT IN ('manual', 'shift_end') THEN
      PERFORM public.cmms__fail('CMVL0', 'end reason must be manual or shift_end');
    END IF;
    v := public.cmms__lock_wo(p_company_id, p_work_order_id, p_expected_version);
    v_closed := public.cmms__close_sessions(p_company_id, v.id, p_employee_id, p_end_reason,
      NULLIF(btrim(p_summary_note), ''), p_actor_user_id, p_actor_employee_id, p_idempotency_key);
    IF v_closed = 0 THEN
      PERFORM public.cmms__fail('CMIS0', 'no running session for this person on this work order');
    END IF;
    RETURN public.cmms__idem_finish(p_company_id, p_idempotency_key,
      jsonb_build_object('work_order_id', v.id, 'sessions_closed', v_closed) || public.cmms__wo_brief(v));
  END IF;

  PERFORM public.cmms__fail('CMVL0', format('unknown session action %s', p_action));
  RETURN NULL;
END $$;

-- ---------------------------------------------------------------------
-- Holds needing approval
-- ---------------------------------------------------------------------
-- Rejecting a hold only means its time will NOT stop the SLA clock (1B).
-- The work order stays on hold until someone resumes it.
CREATE OR REPLACE FUNCTION public.cmms_rpc_decide_hold(
  p_company_id UUID, p_hold_id UUID, p_decision TEXT, p_reason TEXT DEFAULT NULL,
  p_actor_user_id UUID DEFAULT NULL, p_actor_employee_id UUID DEFAULT NULL,
  p_idempotency_key TEXT DEFAULT NULL
) RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_replay JSONB;
  v_hold public.cmms_wo_holds;
  v_new TEXT;
  v_reason TEXT;
BEGIN
  v_replay := public.cmms__idem_begin(p_company_id, p_idempotency_key, 'hold:' || COALESCE(p_decision, ''), p_actor_user_id);
  IF v_replay IS NOT NULL THEN RETURN v_replay; END IF;
  SELECT * INTO v_hold FROM public.cmms_wo_holds WHERE id = p_hold_id AND company_id = p_company_id FOR UPDATE;
  IF NOT FOUND THEN
    PERFORM public.cmms__fail('CMNF0', 'hold not found');
  END IF;
  IF v_hold.approval_status <> 'pending' THEN
    PERFORM public.cmms__fail('CMIS0', format('this hold is %s, not waiting for a decision', v_hold.approval_status));
  END IF;
  IF p_decision = 'approve' THEN
    v_new := 'approved';
  ELSIF p_decision = 'reject' THEN
    v_new := 'rejected';
    v_reason := public.cmms__require_reason(p_reason, 'rejecting a hold');
  ELSE
    PERFORM public.cmms__fail('CMVL0', 'decision must be approve or reject');
  END IF;
  UPDATE public.cmms_wo_holds SET approval_status = v_new, approved_by = p_actor_user_id, approved_at = NOW()
   WHERE id = p_hold_id;
  PERFORM public.cmms__audit(p_company_id, 'hold', p_hold_id, v_hold.work_order_id, 'hold_' || v_new,
    p_actor_user_id, p_actor_employee_id, v_reason, jsonb_build_object('approval_status', 'pending'),
    jsonb_build_object('approval_status', v_new), p_idempotency_key);
  RETURN public.cmms__idem_finish(p_company_id, p_idempotency_key,
    jsonb_build_object('hold_id', p_hold_id, 'approval_status', v_new));
END $$;

-- ---------------------------------------------------------------------
-- Asset downtime (independent of work-order state)
-- ---------------------------------------------------------------------
--   open   p_kind full_outage → asset down; degraded → asset degraded
--   close  ends the open event; the asset is operational again
CREATE OR REPLACE FUNCTION public.cmms_rpc_asset_downtime(
  p_company_id UUID, p_asset_id UUID, p_action TEXT,
  p_kind TEXT DEFAULT 'full_outage', p_reason TEXT DEFAULT NULL, p_work_order_id UUID DEFAULT NULL,
  p_actor_user_id UUID DEFAULT NULL, p_actor_employee_id UUID DEFAULT NULL,
  p_idempotency_key TEXT DEFAULT NULL
) RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_replay JSONB;
  v_status TEXT;
  v_new TEXT;
  v_event UUID;
BEGIN
  v_replay := public.cmms__idem_begin(p_company_id, p_idempotency_key, 'downtime:' || COALESCE(p_action, ''), p_actor_user_id);
  IF v_replay IS NOT NULL THEN RETURN v_replay; END IF;
  SELECT operational_status INTO v_status FROM public.cmms_assets
   WHERE id = p_asset_id AND company_id = p_company_id FOR UPDATE;
  IF NOT FOUND THEN
    PERFORM public.cmms__fail('CMNF0', 'asset not found');
  END IF;
  IF v_status = 'retired' THEN
    PERFORM public.cmms__fail('CMIS0', 'the asset is retired');
  END IF;

  IF p_action = 'open' THEN
    IF p_kind NOT IN ('full_outage', 'degraded') THEN
      PERFORM public.cmms__fail('CMVL0', 'kind must be full_outage or degraded');
    END IF;
    IF EXISTS (SELECT 1 FROM public.cmms_asset_downtime_logs
                WHERE company_id = p_company_id AND asset_id = p_asset_id AND ended_at IS NULL) THEN
      PERFORM public.cmms__fail('CMIS0', 'the asset already has an open downtime');
    END IF;
    INSERT INTO public.cmms_asset_downtime_logs (company_id, asset_id, work_order_id, kind, source, reason, opened_by)
    VALUES (p_company_id, p_asset_id, p_work_order_id, p_kind,
            CASE WHEN p_work_order_id IS NULL THEN 'manual' ELSE 'work_order' END,
            NULLIF(btrim(p_reason), ''), p_actor_user_id)
    RETURNING id INTO v_event;
    v_new := CASE WHEN p_kind = 'full_outage' THEN 'down' ELSE 'degraded' END;
  ELSIF p_action = 'close' THEN
    UPDATE public.cmms_asset_downtime_logs
       SET ended_at = GREATEST(NOW(), started_at), closed_by = p_actor_user_id
     WHERE company_id = p_company_id AND asset_id = p_asset_id AND ended_at IS NULL
    RETURNING id INTO v_event;
    IF v_event IS NULL THEN
      PERFORM public.cmms__fail('CMIS0', 'the asset has no open downtime');
    END IF;
    v_new := 'operational';
  ELSE
    PERFORM public.cmms__fail('CMVL0', format('unknown downtime action %s', p_action));
  END IF;

  UPDATE public.cmms_assets SET operational_status = v_new WHERE id = p_asset_id AND company_id = p_company_id;
  PERFORM public.cmms__audit(p_company_id, 'downtime', v_event, p_work_order_id, 'downtime_' || p_action,
    p_actor_user_id, p_actor_employee_id, NULLIF(btrim(p_reason), ''),
    jsonb_build_object('operational_status', v_status), jsonb_build_object('operational_status', v_new),
    p_idempotency_key);
  RETURN public.cmms__idem_finish(p_company_id, p_idempotency_key,
    jsonb_build_object('asset_id', p_asset_id, 'downtime_id', v_event, 'operational_status', v_new));
END $$;

-- ---------------------------------------------------------------------
-- Grants: the service role only
-- ---------------------------------------------------------------------
DO $$
DECLARE
  f RECORD;
BEGIN
  FOR f IN
    SELECT p.oid::regprocedure AS sig, p.proname
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public' AND (p.proname LIKE 'cmms\_\_%' OR p.proname LIKE 'cmms\_rpc\_%')
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', f.sig);
    IF f.proname LIKE 'cmms\_rpc\_%' THEN
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', f.sig);
    ELSE
      EXECUTE format('REVOKE ALL ON FUNCTION %s FROM service_role', f.sig);
    END IF;
  END LOOP;
END $$;

COMMIT;
