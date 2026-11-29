-- Requires the CMMS 1A schema and transitions migrations. Apply in one transaction.
BEGIN;

CREATE OR REPLACE FUNCTION public.cmms_current_employee_active()
RETURNS BOOLEAN LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.employees e
     WHERE e.id = public.current_employee_id()
       AND e.company_id = public.current_company_id()
       AND e.status = 'active'
  );
$$;

CREATE OR REPLACE FUNCTION public.cmms_my_roles()
RETURNS TEXT[] LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT CASE WHEN NOT public.cmms_enabled() OR (public.current_employee_id() IS NOT NULL AND NOT public.cmms_current_employee_active()) THEN '{}'::TEXT[] ELSE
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


-- Asset and location are locked through the insert to close the authorization/move race.
CREATE OR REPLACE FUNCTION public.cmms_check_site(c uuid, asset uuid, location uuid, expected uuid)
RETURNS uuid LANGUAGE plpgsql SET search_path = public AS $$
DECLARE a uuid; l uuid;
BEGIN
 IF asset IS NOT NULL THEN
   SELECT site_id INTO STRICT a FROM cmms_assets WHERE company_id=c AND id=asset FOR SHARE;
 END IF;
 IF location IS NOT NULL THEN
   SELECT site_id INTO STRICT l FROM cmms_locations WHERE company_id=c AND id=location FOR SHARE;
 END IF;
 IF (a IS NOT NULL AND l IS NOT NULL AND a <> l) OR
    (expected IS NOT NULL AND expected IS DISTINCT FROM coalesce(a,l)) THEN
   PERFORM cmms__fail('CMVL0','Asset, location and building must agree');
 END IF;
 RETURN coalesce(a,l);
EXCEPTION WHEN no_data_found THEN PERFORM cmms__fail('CMNF0','Unknown asset or location');
END $$;
ALTER TABLE public.cmms_idempotency_keys ADD COLUMN IF NOT EXISTS payload_hash bytea;


CREATE OR REPLACE FUNCTION public.cmms__idem_begin(p_company UUID, p_key TEXT, p_operation TEXT, p_actor UUID, p_payload JSONB)
RETURNS JSONB LANGUAGE plpgsql SET search_path = public AS $$
DECLARE
  v_row public.cmms_idempotency_keys;
BEGIN
  IF p_actor IS NOT NULL AND EXISTS (SELECT 1 FROM profiles p WHERE p.id=p_actor AND p.employee_id IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM employees e WHERE e.company_id=p_company AND e.id=p.employee_id AND e.status='active')) THEN
    PERFORM cmms__fail('CMFR0','Inactive maintenance actor');
  END IF;
  IF p_key IS NULL THEN
    RETURN NULL;
  END IF;
  INSERT INTO public.cmms_idempotency_keys (company_id, idempotency_key, operation, actor_user_id, payload_hash)
  VALUES (p_company, p_key, p_operation, p_actor, sha256(convert_to(p_payload::text,'UTF8')))
  ON CONFLICT (company_id, idempotency_key) DO NOTHING;
  IF FOUND THEN
    RETURN NULL;
  END IF;
  SELECT * INTO v_row FROM public.cmms_idempotency_keys
   WHERE company_id = p_company AND idempotency_key = p_key;
  IF v_row.payload_hash IS DISTINCT FROM sha256(convert_to(p_payload::text,'UTF8')) OR v_row.operation <> p_operation OR v_row.actor_user_id IS DISTINCT FROM p_actor THEN
    PERFORM public.cmms__fail('CMIK0', 'idempotency key already used for another operation');
  END IF;
  RETURN COALESCE(v_row.result, '{}'::JSONB) || jsonb_build_object('replayed', TRUE);
END $$;

DROP FUNCTION IF EXISTS public.cmms_rpc_create_work_order(uuid,text,text,uuid,uuid,uuid,text,uuid,uuid,uuid,text);

CREATE OR REPLACE FUNCTION public.cmms_rpc_create_work_order(
  p_company_id UUID, p_title TEXT, p_priority TEXT,
  p_location_id UUID DEFAULT NULL, p_asset_id UUID DEFAULT NULL, p_trade_id UUID DEFAULT NULL,
  p_description TEXT DEFAULT NULL, p_parent_wo_id UUID DEFAULT NULL,
  p_actor_user_id UUID DEFAULT NULL, p_actor_employee_id UUID DEFAULT NULL,
  p_idempotency_key TEXT DEFAULT NULL, p_site_id UUID DEFAULT NULL
) RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_replay JSONB;
  v public.cmms_work_orders;
BEGIN
  v_replay := public.cmms__idem_begin(p_company_id, p_idempotency_key, 'create_work_order', p_actor_user_id,
    jsonb_build_array(p_title, p_priority, p_location_id, p_asset_id, p_trade_id, p_description, p_parent_wo_id, p_actor_employee_id, p_site_id));
  IF v_replay IS NOT NULL THEN RETURN v_replay; END IF;

  PERFORM cmms_check_site(p_company_id,p_asset_id,p_location_id,p_site_id);
  IF p_parent_wo_id IS NOT NULL THEN
    PERFORM public.cmms__lock_wo(p_company_id, p_parent_wo_id, NULL);
  END IF;
  v := public.cmms__create_wo(p_company_id, CASE WHEN p_parent_wo_id IS NULL THEN 'manual' ELSE 'follow_up' END,
         p_title, p_description, p_priority, p_location_id, p_asset_id, p_trade_id, p_parent_wo_id,
         p_actor_user_id, p_actor_employee_id, p_idempotency_key);

  RETURN public.cmms__idem_finish(p_company_id, p_idempotency_key,
    jsonb_build_object('work_order_id', v.id, 'wo_no', v.wo_no) || public.cmms__wo_brief(v));
END $$;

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
  v_replay := public.cmms__idem_begin(p_company_id, p_idempotency_key, 'convert_request', p_actor_user_id,
    jsonb_build_array(p_request_id, p_expected_version, p_work_orders, p_actor_employee_id));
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
    PERFORM cmms_check_site(p_company_id,
       CASE WHEN v_el ? 'asset_id' THEN (v_el->>'asset_id')::uuid WHEN NOT (v_el ? 'location_id') THEN v_req.asset_id END,
       CASE WHEN v_el ? 'location_id' THEN (v_el->>'location_id')::uuid
       WHEN coalesce((v_el->>'asset_id')::uuid,CASE WHEN NOT(v_el ? 'asset_id') THEN v_req.asset_id END) IS NULL THEN v_req.location_id END,
       CASE WHEN v_el ? 'site_id' THEN (v_el->>'site_id')::uuid
       ELSE NULL END);
    v_wo := public.cmms__create_wo(p_company_id, 'request',
      v_el->>'title', NULLIF(v_el->>'description', ''), v_el->>'priority',
      CASE WHEN v_el ? 'location_id' THEN (v_el->>'location_id')::uuid
           WHEN coalesce((v_el->>'asset_id')::uuid,CASE WHEN NOT(v_el ? 'asset_id') THEN v_req.asset_id END) IS NULL THEN v_req.location_id END,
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
  v_replay := public.cmms__idem_begin(p_company_id, p_idempotency_key, 'link_request', p_actor_user_id,
    jsonb_build_array(p_request_id, p_expected_version, p_work_order_id, p_relation_role, p_actor_employee_id));
  IF v_replay IS NOT NULL THEN RETURN v_replay; END IF;
  IF p_expected_version IS NULL THEN
    PERFORM public.cmms__fail('CMVL0', 'expected_version is required');
  END IF;
  IF p_relation_role NOT IN ('primary', 'secondary') THEN
    PERFORM public.cmms__fail('CMVL0', 'relation role must be primary or secondary');
  END IF;

  v_wo := public.cmms__lock_wo(p_company_id, p_work_order_id, NULL);
  -- Lock all requests this order may synchronize in the same order as transitions.
  PERFORM q.id FROM cmms_requests q WHERE q.company_id=p_company_id AND
    (q.id=p_request_id OR EXISTS (SELECT 1 FROM cmms_request_work_orders l WHERE l.company_id=q.company_id AND l.request_id=q.id AND l.work_order_id=p_work_order_id AND l.relation_role='primary'))
    ORDER BY q.id FOR UPDATE;
  v_req := public.cmms__lock_request(p_company_id, p_request_id, p_expected_version);
  IF v_req.status NOT IN ('new', 'under_review', 'in_progress') THEN
    PERFORM public.cmms__fail('CMIS0', format('a %s request cannot be linked', v_req.status));
  END IF;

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
  v_replay := public.cmms__idem_begin(p_company_id, p_idempotency_key, 'request:' || COALESCE(p_action, ''), p_actor_user_id,
    jsonb_build_array(p_request_id, p_action, p_expected_version, p_reason, p_actor_employee_id));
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
  v_replay := public.cmms__idem_begin(p_company_id, p_idempotency_key, 'wo:' || COALESCE(p_action, ''), p_actor_user_id,
    jsonb_build_array(p_work_order_id, p_action, p_expected_version, p_reason, p_options, p_actor_employee_id));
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
  v_replay := public.cmms__idem_begin(p_company_id, p_idempotency_key, 'assignment:' || COALESCE(p_action, ''), p_actor_user_id,
    jsonb_build_array(p_work_order_id, p_action, p_employee_id, p_expected_version, p_assignment_role, p_is_override, p_override_reason, p_reason, p_actor_employee_id));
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
  v_replay := public.cmms__idem_begin(p_company_id, p_idempotency_key, 'session:' || COALESCE(p_action, ''), p_actor_user_id,
    jsonb_build_array(p_work_order_id, p_action, p_employee_id, p_expected_version, p_client_event_id, p_end_reason, p_summary_note, p_salary_hourly_rate, p_salary_currency, p_exchange_rate, p_actor_employee_id));
  IF v_replay IS NOT NULL THEN RETURN v_replay; END IF;
  IF p_employee_id IS NULL THEN
    PERFORM public.cmms__fail('CMVL0', 'employee is required');
  END IF;

  IF p_action = 'start' THEN
    IF p_client_event_id IS NOT NULL THEN
      PERFORM pg_advisory_xact_lock(hashtextextended(p_company_id::text || p_client_event_id, 0));
      SELECT * INTO v_log FROM public.cmms_wo_work_logs
       WHERE company_id = p_company_id AND client_event_id = p_client_event_id;
      IF FOUND THEN
        IF v_log.work_order_id <> p_work_order_id OR v_log.employee_id <> p_employee_id THEN
          PERFORM cmms__fail('CMIK0','Session event belongs to another employee or order');
        END IF;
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
  v_replay := public.cmms__idem_begin(p_company_id, p_idempotency_key, 'hold:' || COALESCE(p_decision, ''), p_actor_user_id,
    jsonb_build_array(p_hold_id, p_decision, p_reason, p_actor_employee_id));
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
  v_replay := public.cmms__idem_begin(p_company_id, p_idempotency_key, 'downtime:' || COALESCE(p_action, ''), p_actor_user_id,
    jsonb_build_array(p_asset_id, p_action, p_kind, p_reason, p_work_order_id, p_actor_employee_id));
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



CREATE OR REPLACE FUNCTION public.cmms_assert_wo_site() RETURNS trigger LANGUAGE plpgsql SET search_path=public AS $$
BEGIN
 IF TG_OP='INSERT' OR (NEW.asset_id,NEW.location_id,NEW.site_id) IS DISTINCT FROM (OLD.asset_id,OLD.location_id,OLD.site_id) THEN
   PERFORM cmms_check_site(NEW.company_id,NEW.asset_id,NEW.location_id,NEW.site_id);
 END IF;
 RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS cmms_authoritative_site ON public.cmms_work_orders;
CREATE TRIGGER cmms_authoritative_site BEFORE INSERT OR UPDATE OF asset_id,location_id,site_id ON public.cmms_work_orders
FOR EACH ROW EXECUTE FUNCTION public.cmms_assert_wo_site();

-- Scope-sensitive history uses the site's identity at the time of the event.
ALTER TABLE public.cmms_asset_downtime_logs ADD COLUMN IF NOT EXISTS event_site_id uuid;
CREATE OR REPLACE FUNCTION public.cmms_stamp_downtime_site() RETURNS trigger LANGUAGE plpgsql SET search_path=public AS $$
BEGIN
 SELECT site_id INTO STRICT NEW.event_site_id FROM cmms_assets WHERE company_id=NEW.company_id AND id=NEW.asset_id FOR SHARE;
 RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS cmms_downtime_site ON public.cmms_asset_downtime_logs;
CREATE TRIGGER cmms_downtime_site BEFORE INSERT ON public.cmms_asset_downtime_logs FOR EACH ROW EXECUTE FUNCTION public.cmms_stamp_downtime_site();
DROP POLICY IF EXISTS cmms_history_scope ON public.cmms_asset_location_history;
CREATE POLICY cmms_history_scope ON public.cmms_asset_location_history AS RESTRICTIVE FOR SELECT USING (
 is_system_owner() OR (cmms_my_roles() && ARRAY['cmms_admin','maintenance_manager','team_lead','dispatcher','quality_approver'] AND
 (cmms_my_scope() IS NULL OR ((from_location_id IS NULL OR EXISTS (SELECT 1 FROM cmms_locations l WHERE l.id=from_location_id))
 AND EXISTS (SELECT 1 FROM cmms_locations l WHERE l.id=to_location_id)))));
DROP POLICY IF EXISTS cmms_downtime_scope ON public.cmms_asset_downtime_logs;
CREATE POLICY cmms_downtime_scope ON public.cmms_asset_downtime_logs AS RESTRICTIVE FOR SELECT USING (
 is_system_owner() OR CASE WHEN work_order_id IS NOT NULL THEN EXISTS (SELECT 1 FROM cmms_work_orders w WHERE w.id=work_order_id)
 ELSE cmms_my_roles() && ARRAY['cmms_admin','maintenance_manager','team_lead','dispatcher','quality_approver']
 AND (cmms_my_scope() IS NULL OR event_site_id=ANY(cmms_my_scope())) END);
DROP POLICY IF EXISTS cmms_active_labor_reader ON public.cmms_wo_labor_costs;
CREATE POLICY cmms_active_labor_reader ON public.cmms_wo_labor_costs AS RESTRICTIVE FOR SELECT USING
 (current_employee_id() IS NULL OR cmms_current_employee_active());


CREATE OR REPLACE FUNCTION public.cmms_change_checklist(c uuid, w uuid, actor uuid, emp uuid, input jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE job cmms_work_orders; list cmms_wo_checklists; tpl cmms_checklist_templates;
  item jsonb; pos integer; action text; new_items jsonb;
BEGIN
 IF (input->>'expected_version') IS NULL THEN PERFORM cmms__fail('CMST0','Client version required'); END IF;
 job := cmms__lock_wo(c,w,(input->>'expected_version')::integer);
 IF job.status IN ('closed','cancelled','pending_verification') THEN PERFORM cmms__fail('CMIS0','Order is closed for editing'); END IF;
 IF input ? 'template_id' THEN
   SELECT * INTO tpl FROM cmms_checklist_templates WHERE company_id=c AND id=(input->>'template_id')::uuid AND is_active;
   IF NOT FOUND THEN PERFORM cmms__fail('CMNF0','Unknown template'); END IF;
   SELECT coalesce(jsonb_agg((value - 'note' - 'done_by' - 'done_at') || '{"done":false}' ORDER BY n),'[]') INTO new_items
    FROM jsonb_array_elements(tpl.items) WITH ORDINALITY t(value,n);
   INSERT INTO cmms_wo_checklists(company_id,work_order_id,cycle_no,template_id,name,items)
     VALUES(c,w,job.current_cycle_no,tpl.id,tpl.name,new_items) RETURNING * INTO list;
   action := 'added';
 ELSE
   SELECT * INTO list FROM cmms_wo_checklists WHERE company_id=c AND work_order_id=w AND id=(input->>'checklist_id')::uuid FOR UPDATE;
   IF NOT FOUND THEN PERFORM cmms__fail('CMNF0','Unknown checklist'); END IF;
   IF list.cycle_no<>job.current_cycle_no THEN PERFORM cmms__fail('CMST0','Cycle changed'); END IF;
   SELECT value,n-1 INTO item,pos FROM jsonb_array_elements(list.items) WITH ORDINALITY t(value,n) WHERE value->>'id'=input->>'item_id';
   IF NOT FOUND THEN PERFORM cmms__fail('CMNF0','Unknown item'); END IF;
   IF input ? 'note' THEN
     item := item || jsonb_build_object('note',nullif(trim(input->>'note'),''));
     action := 'note_updated';
   ELSIF input ? 'done' THEN
     IF item->'done' = input->'done' THEN RETURN to_jsonb(list); END IF;
     item := item || jsonb_build_object('done',input->'done','done_by',CASE WHEN (input->>'done')::boolean THEN emp END,
      'done_at',CASE WHEN (input->>'done')::boolean THEN now() END);
     action := CASE WHEN (input->>'done')::boolean THEN 'item_done' ELSE 'item_undone' END;
   ELSE PERFORM cmms__fail('CMVL0','Missing edit'); END IF;
   new_items := jsonb_set(list.items,ARRAY[pos::text],item);
   UPDATE cmms_wo_checklists SET items=new_items,
     completed_at=CASE WHEN action='note_updated' THEN completed_at
      WHEN NOT EXISTS(SELECT 1 FROM jsonb_array_elements(new_items) i WHERE (i->>'required')::boolean AND NOT (i->>'done')::boolean)
      THEN coalesce(completed_at,now()) END
     WHERE company_id=c AND id=list.id RETURNING * INTO list;
 END IF;
 UPDATE cmms_work_orders SET version=version+1 WHERE company_id=c AND id=w;
 PERFORM cmms__audit(c,'checklist',list.id,w,action,actor,emp,NULL,NULL,input,NULL);
 RETURN to_jsonb(list);
END $$;

CREATE TABLE IF NOT EXISTS public.cmms_staged_uploads (
 storage_path text PRIMARY KEY, company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
 state text NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','attached','deleting')),
 created_at timestamptz NOT NULL DEFAULT now(), claimed_at timestamptz
);
ALTER TABLE public.cmms_staged_uploads ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.cmms_staged_uploads FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.cmms_staged_uploads TO service_role;
CREATE INDEX IF NOT EXISTS cmms_stage_cleanup ON public.cmms_staged_uploads(created_at) WHERE state<>'attached';

-- Include objects that were staged before rollout, preserving already linked files.
INSERT INTO public.cmms_staged_uploads(storage_path, company_id, state, created_at)
 SELECT o.name,c.id,CASE WHEN a.id IS NULL THEN 'pending' ELSE 'attached' END,o.created_at
 FROM storage.objects o JOIN public.companies c ON c.id::text=split_part(o.name,'/',1)
 LEFT JOIN public.cmms_attachments a ON a.storage_path=o.name
 WHERE o.bucket_id='cmms-attachments' ON CONFLICT DO NOTHING;

CREATE OR REPLACE FUNCTION public.cmms_attach_staged() RETURNS trigger LANGUAGE plpgsql SET search_path=public AS $$
BEGIN
 -- Unknown or expired upload handles require a new signed URL.
 UPDATE cmms_staged_uploads SET state='attached' WHERE storage_path=NEW.storage_path AND company_id=NEW.company_id AND state='pending';
 IF NOT FOUND AND NOT EXISTS(SELECT 1 FROM cmms_staged_uploads WHERE storage_path=NEW.storage_path AND company_id=NEW.company_id AND state='attached') THEN
  PERFORM cmms__fail('CMVL0','Upload expired');
 END IF;
 RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS cmms_attach_claim ON public.cmms_attachments;
CREATE TRIGGER cmms_attach_claim BEFORE INSERT ON public.cmms_attachments FOR EACH ROW EXECUTE FUNCTION public.cmms_attach_staged();

CREATE OR REPLACE FUNCTION public.cmms_claim_cleanup() RETURNS TABLE(storage_path text,company_id uuid)
LANGUAGE sql SET search_path=public AS $$
 WITH batch AS (SELECT s.storage_path FROM cmms_staged_uploads s WHERE
  (s.state='pending' AND s.created_at<now()-interval '24 hours') OR
  (s.state='deleting' AND s.claimed_at<now()-interval '10 minutes')
  ORDER BY s.created_at,s.storage_path LIMIT 100 FOR UPDATE SKIP LOCKED)
 UPDATE cmms_staged_uploads s SET state='deleting',claimed_at=now() FROM batch
 WHERE s.storage_path=batch.storage_path RETURNING s.storage_path,s.company_id
$$;

CREATE OR REPLACE FUNCTION public.cmms_public_submit(c uuid, q uuid, k text, intent jsonb, record jsonb, files jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE replay jsonb; r cmms_requests; file jsonb;
BEGIN
 IF k IS NULL THEN PERFORM cmms__fail('CMVL0','Submission key required'); END IF;
 replay:=cmms__idem_begin(c,k,'public_report',NULL,jsonb_build_array(q,intent));
 IF replay IS NOT NULL THEN RETURN replay; END IF;
 INSERT INTO cmms_requests(company_id,source,qr_code_id,location_id,asset_id,trade_id,description,perceived_severity,
 reporter_name,reporter_phone,submitter_fingerprint,possible_duplicate_of)
 VALUES(c,'qr',q,(record->>'location_id')::uuid,(record->>'asset_id')::uuid,(intent->>'fault_type_id')::uuid,intent->>'description',
 intent->>'severity',intent->>'name',intent->>'phone',record->>'fingerprint',(record->>'duplicate')::uuid) RETURNING * INTO r;
 FOR file IN SELECT value FROM jsonb_array_elements(files) ORDER BY value->>'path' LOOP
  INSERT INTO cmms_attachments(company_id,request_id,storage_path,kind,tag,mime_type,size_bytes,is_public_upload)
  VALUES(c,r.id,file->>'path',file->>'kind',coalesce(file->>'tag',CASE WHEN file->>'kind'='photo' THEN 'before' ELSE 'other' END),
  file->>'mime',(file->>'size')::bigint,true);
 END LOOP;
 PERFORM cmms__audit(c,'request',r.id,NULL,'created_from_qr',NULL,NULL,NULL,NULL,jsonb_build_object('qr_code_id',q,'severity',r.perceived_severity,'files',jsonb_array_length(files)),NULL);
 RETURN cmms__idem_finish(c,k,jsonb_build_object('request_no',r.request_no,'tracking_token',r.tracking_token));
END $$;

CREATE OR REPLACE FUNCTION public.cmms_field_queue(c uuid, employee uuid)
RETURNS TABLE(work_order_id uuid,assignment_role text,status text,assigned_at timestamptz)
LANGUAGE sql STABLE SET search_path=public AS $$
 SELECT a.work_order_id,a.assignment_role,a.status,a.assigned_at FROM cmms_wo_assignments a
 JOIN cmms_work_orders w ON w.company_id=a.company_id AND w.id=a.work_order_id
 WHERE a.company_id=c AND a.employee_id=employee AND a.status IN ('pending','accepted') AND w.status NOT IN ('closed','cancelled')
 ORDER BY EXISTS(SELECT 1 FROM cmms_wo_work_logs l WHERE l.company_id=c AND l.work_order_id=w.id
   AND l.employee_id=employee AND l.ended_at IS NULL) DESC,
   w.priority, array_position(ARRAY['in_progress','open','on_hold','pending_approval','pending_verification'],w.status),w.updated_at,w.id LIMIT 200
$$;
CREATE INDEX IF NOT EXISTS cmms_completed_by_company ON public.cmms_work_orders(company_id,work_completed_at)
 WHERE work_completed_at IS NOT NULL;
CREATE OR REPLACE FUNCTION public.cmms_done_today(c uuid, employee uuid, zone text)
RETURNS integer LANGUAGE sql STABLE SET search_path=public AS $$
 SELECT count(*)::integer FROM cmms_work_orders w WHERE w.company_id=c
 AND w.work_completed_at>=((now() AT TIME ZONE zone)::date::timestamp AT TIME ZONE zone)
 AND w.work_completed_at<(((now() AT TIME ZONE zone)::date+1)::timestamp AT TIME ZONE zone)
 AND EXISTS(SELECT 1 FROM cmms_wo_assignments a WHERE a.company_id=c AND a.work_order_id=w.id
 AND a.employee_id=employee AND a.status IN ('accepted','released'))
$$;

-- Service-only transaction for the CMMS registry routes. Column identifiers are quoted;
-- values always travel as typed parameters. The route supplies its validated fields.
CREATE OR REPLACE FUNCTION public.cmms_registry_write(c uuid, actor uuid, emp uuid, target_table text, target uuid,
 fields jsonb, observed jsonb, action text, reason text DEFAULT NULL, company_admin boolean DEFAULT false)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE entity text; cols text; vals text; prev jsonb; saved jsonb; view_scope uuid[]; target_scope uuid[];
BEGIN
 entity:=CASE target_table WHEN 'cmms_locations' THEN 'location' WHEN 'cmms_assets' THEN 'asset'
 WHEN 'cmms_staff' THEN 'staff' WHEN 'cmms_trades' THEN 'settings' WHEN 'cmms_asset_categories' THEN 'settings'
 WHEN 'cmms_hold_reasons' THEN 'settings' WHEN 'cmms_checklist_templates' THEN 'settings'
 WHEN 'cmms_wo_costs' THEN 'cost' WHEN 'cmms_requests' THEN 'request' WHEN 'cmms_settings' THEN 'settings'
 WHEN 'cmms_qr_codes' THEN 'qr_code' END;
 IF entity IS NULL THEN PERFORM cmms__fail('CMVL0','Unknown registry'); END IF;
 IF emp IS NOT NULL THEN
   PERFORM 1 FROM employees WHERE company_id=c AND id=emp AND status='active' FOR SHARE;
   IF NOT FOUND THEN PERFORM cmms__fail('CMFR0','Inactive actor'); END IF;
 END IF;
 IF entity='staff' AND NOT company_admin THEN
   SELECT scope_site_ids INTO view_scope FROM cmms_staff WHERE company_id=c AND employee_id=emp
    AND is_active AND 'cmms_admin'=ANY(roles) FOR UPDATE;
   IF NOT FOUND THEN PERFORM cmms__fail('CMFR0','Staff administrator required'); END IF;
 END IF;
 IF target_table='cmms_settings' THEN
   INSERT INTO cmms_settings(company_id) VALUES(c) ON CONFLICT DO NOTHING;
   SELECT to_jsonb(s) INTO prev FROM cmms_settings s WHERE company_id=c FOR UPDATE;
 ELSIF target IS NOT NULL THEN
   EXECUTE format('SELECT to_jsonb(t) FROM public.%I t WHERE company_id=$1 AND id=$2 FOR UPDATE',target_table) INTO prev USING c,target;
   IF prev IS NULL THEN PERFORM cmms__fail('CMNF0','Unknown target'); END IF;
 END IF;
 IF observed IS NOT NULL AND NOT coalesce(prev @> observed,false) THEN PERFORM cmms__fail('CMST0','Record changed'); END IF;
 IF entity='staff' AND cardinality(view_scope)>0 AND prev->>'employee_id'=emp::text AND fields ? 'roles'
 AND NOT ((prev->'roles') @> (fields->'roles')) THEN PERFORM cmms__fail('CMFR0','Cannot expand own roles'); END IF;
 IF cardinality(view_scope)>0 THEN
   IF prev IS NOT NULL THEN
     SELECT ARRAY(SELECT jsonb_array_elements_text(prev->'scope_site_ids')::uuid) INTO target_scope;
     IF cardinality(target_scope)=0 OR NOT target_scope <@ view_scope THEN PERFORM cmms__fail('CMFR0','Target exceeds scope'); END IF;
   END IF;
   SELECT ARRAY(SELECT jsonb_array_elements_text(coalesce(fields->'scope_site_ids',prev->'scope_site_ids','[]'))::uuid) INTO target_scope;
   IF cardinality(target_scope)=0 OR NOT target_scope <@ view_scope THEN PERFORM cmms__fail('CMFR0','Grant exceeds scope'); END IF;
 END IF;
 PERFORM set_config('cmms.actor_user_id',actor::text,true),set_config('cmms.reason',coalesce(reason,''),true);
 fields:=fields-'id'-'company_id';
 SELECT string_agg(format('%I',k),',' ORDER BY k),string_agg(format('v.%I',k),',' ORDER BY k) INTO cols,vals FROM jsonb_object_keys(fields) k;
 IF prev IS NULL THEN
   EXECUTE format('INSERT INTO public.%1$I AS t(company_id,%2$s) SELECT $1,%3$s FROM jsonb_populate_record(NULL::public.%1$I,$2) v RETURNING to_jsonb(t)',target_table,cols,vals)
   INTO saved USING c,fields;
 ELSE
   EXECUTE format('UPDATE public.%1$I t SET (%2$s)=(SELECT %3$s FROM jsonb_populate_record(NULL::public.%1$I,$2) v) WHERE company_id=$1 %4$s RETURNING to_jsonb(t)',target_table,cols,vals,CASE WHEN target_table='cmms_settings' THEN '' ELSE 'AND id=$3' END)
   INTO saved USING c,fields,target;
 END IF;
 IF entity='qr_code' AND action='rotated' THEN
   INSERT INTO cmms_qr_codes AS q(company_id,location_id,asset_id,rotated_from_id,created_by)
    VALUES(c,(prev->>'location_id')::uuid,(prev->>'asset_id')::uuid,target,actor) RETURNING to_jsonb(q) INTO saved;
 END IF;
 PERFORM cmms__audit(c,entity,coalesce(target,(saved->>'id')::uuid),(saved->>'work_order_id')::uuid,action,actor,emp,reason,
   prev-'tracking_token'-'submitter_fingerprint'-'qr_token'-'reporter_phone',
   saved-'tracking_token'-'submitter_fingerprint'-'qr_token'-'reporter_phone',NULL);
 RETURN saved;
END $$;
CREATE OR REPLACE FUNCTION public.cmms_public_replay(c uuid,q uuid,k text,intent jsonb)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=public AS $$
DECLARE row cmms_idempotency_keys;
BEGIN
 SELECT * INTO row FROM cmms_idempotency_keys WHERE company_id=c AND idempotency_key=k;
 IF NOT FOUND THEN RETURN NULL; END IF;
 IF row.operation <> 'public_report' OR row.payload_hash IS DISTINCT FROM sha256(convert_to(jsonb_build_array(q,intent)::text,'UTF8'))
 THEN PERFORM cmms__fail('CMIK0','Submission key already used'); END IF;
 RETURN row.result;
END $$;
DO $$
DECLARE t text;
BEGIN
 FOR t IN SELECT tablename FROM pg_tables WHERE schemaname='public' AND left(tablename,5)='cmms_' LOOP
 EXECUTE format('DROP POLICY IF EXISTS cmms_active_actor ON public.%I',t);
 EXECUTE format('CREATE POLICY cmms_active_actor ON public.%I AS RESTRICTIVE FOR SELECT TO authenticated USING
 (public.current_employee_id() IS NULL OR public.cmms_current_employee_active())',t);
 END LOOP;
END $$;

-- Assignment visibility also applies to accepted field leads outside their manager scope.
DROP POLICY IF EXISTS cmms_lead_assignment ON public.cmms_work_orders;
CREATE POLICY cmms_lead_assignment ON public.cmms_work_orders FOR SELECT TO authenticated USING (
 company_id=current_company_id() AND 'team_lead'=ANY(cmms_my_roles()) AND cmms_is_assigned_wo(id));
DROP POLICY IF EXISTS cmms_lead_linked_request ON public.cmms_requests;
CREATE POLICY cmms_lead_linked_request ON public.cmms_requests FOR SELECT TO authenticated USING (
 company_id=current_company_id() AND 'team_lead'=ANY(cmms_my_roles()) AND EXISTS (
 SELECT 1 FROM cmms_request_work_orders l WHERE l.company_id=cmms_requests.company_id AND l.request_id=cmms_requests.id
 AND cmms_is_assigned_wo(l.work_order_id)));

-- Safe projections for direct signed-in reads. Sensitive fields are served by authorized API routes.
REVOKE SELECT ON public.cmms_requests, public.cmms_assets FROM PUBLIC, anon, authenticated;
GRANT SELECT (id,company_id,request_no,source,qr_code_id,location_id,asset_id,site_id,description,
 perceived_severity,trade_id,reporter_employee_id,status,created_at,updated_at,version)
 ON public.cmms_requests TO authenticated;
GRANT SELECT (id,company_id,asset_tag,name,category_id,location_id,site_id,manufacturer,model,serial_no,
 purchase_date,install_date,criticality,operational_status,retired_at,warranty_ends_on,created_at,updated_at)
 ON public.cmms_assets TO authenticated;

-- New functions default to PUBLIC EXECUTE in PostgreSQL. Restrict them in this transaction.
DO $$
DECLARE f regprocedure;
BEGIN
 FOR f IN SELECT p.oid::regprocedure FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
 WHERE n.nspname='public' AND (left(p.proname,9)='cmms_rpc_' OR p.proname IN
 ('cmms__idem_begin','cmms_check_site','cmms_change_checklist','cmms_stamp_downtime_site','cmms_attach_staged',
 'cmms_claim_cleanup','cmms_public_submit','cmms_public_replay','cmms_field_queue','cmms_done_today','cmms_registry_write'))
 LOOP EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated',f);
 IF f::text LIKE '%cmms__idem_begin(%' THEN
   EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM service_role',f);
 ELSE EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role',f); END IF; END LOOP;
END $$;
NOTIFY pgrst,'reload schema';
COMMIT;
