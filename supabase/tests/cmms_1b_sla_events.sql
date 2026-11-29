-- Copied from the HR system's maintenance test suite (phase1b_sla_events.sql), adapted to this
-- product's own core tables: a company needs a name and a currency, a person a
-- name, maintenance is switched on by a trigger, and "who is asking" is a real
-- sign-in with a profile (auth.uid() = the setting test.uid) rather than three
-- loose settings.
-- Run after every CMMS migration (1A, hardening, 1B part 1) on a disposable
-- database. All rows roll back. Run with ON_ERROR_STOP enabled.
--
-- Time is moved by hand: shifting sla_clock_from back by N minutes is "N
-- minutes went by", and a hold's started_at / ended_at say how long it lasted.
BEGIN;
DO $$
DECLARE
 c uuid:=gen_random_uuid(); c2 uuid:=gen_random_uuid(); c3 uuid:=gen_random_uuid();
 site uuid:=gen_random_uuid(); site2 uuid:=gen_random_uuid(); site3 uuid:=gen_random_uuid();
 actor uuid:=gen_random_uuid(); other uuid:=gen_random_uuid();
 tech uuid:=gen_random_uuid(); tech2 uuid:=gen_random_uuid(); tech_user uuid:=gen_random_uuid();
 pause_free uuid:=gen_random_uuid(); pause_approved uuid:=gen_random_uuid(); no_pause uuid:=gen_random_uuid();
 w cmms_work_orders; r jsonb; wo uuid; asg uuid; hold uuid; n int; v int;
 due_response timestamptz; due_restoration timestamptz; t0 timestamptz;
 z constant text:='Asia/Hebron'; sun date;
BEGIN
 INSERT INTO companies(id,timezone,name,currency) VALUES(c,z,'Northwind Logistics','USD'),(c2,z,'Second Company','USD'),(c3,z,'Third Company','USD');
 INSERT INTO employees(id,company_id,status,first_name,last_name) VALUES(tech,c,'active','Samer','Najjar'),(tech2,c,'active','Maher','Zeidan');
 INSERT INTO auth.users(id,email) VALUES(tech_user,'samer@example.com');
 INSERT INTO profiles(id,company_id,employee_id,role) VALUES(tech_user,c,tech,'employee');
 INSERT INTO cmms_locations(id,company_id,level,name) VALUES(site,c,'building','A'),(site2,c2,'building','B'),(site3,c3,'building','C');
 INSERT INTO cmms_staff(company_id,employee_id,roles) VALUES(c,tech,ARRAY['technician']),(c,tech2,ARRAY['technician']);
 INSERT INTO cmms_hold_reasons(id,company_id,code,name,pauses_sla,requires_approval) VALUES
  (pause_free,c,'waiting_access','Access',true,false),(pause_approved,c,'waiting_parts','Parts',true,true),
  (no_pause,c,'shift_end','Shift end',false,false);

 -- ---- 1. Starts at creation when approval is not required; defaults; 24/7 with no calendar.
 r:=cmms_rpc_create_work_order(c,'leak','P1',site,p_actor_user_id=>actor); wo:=(r->>'work_order_id')::uuid;
 SELECT * INTO w FROM cmms_work_orders WHERE id=wo;
 ASSERT w.sla_started_at=w.approved_at AND w.sla_clock_from=w.sla_started_at, 'starts at creation';
 ASSERT w.sla_calendar='24x7' AND w.sla_response_minutes=15 AND w.sla_restoration_minutes=240, 'P1 default rule';
 ASSERT w.response_due_at=w.sla_started_at+interval '15 minutes' AND w.restoration_due_at=w.sla_started_at+interval '4 hours', 'P1 due dates';
 ASSERT w.response_breached IS NULL AND w.restoration_breached IS NULL AND NOT w.original_sla_breached;
 ASSERT (SELECT count(*)=1 FROM cmms_events WHERE work_order_id=wo AND event_type='sla.started');
 r:=cmms_rpc_create_work_order(c,'door','P3',site,p_actor_user_id=>actor);
 SELECT * INTO w FROM cmms_work_orders WHERE id=(r->>'work_order_id')::uuid;
 ASSERT w.sla_calendar='business_hours' AND w.response_due_at=w.sla_started_at+interval '4 hours'
   AND w.restoration_due_at=w.sla_started_at+interval '24 hours', 'no calendar set: a business-hours rule runs 24/7';

 -- ---- 2. Accepting in time meets the response; the notice waits out the undo window.
 SELECT version INTO v FROM cmms_work_orders WHERE id=wo;
 r:=cmms_rpc_manage_assignment(c,wo,'assign',tech,v,p_actor_user_id=>actor); asg:=(r->>'assignment_id')::uuid;
 ASSERT (SELECT deliver_after=(SELECT assigned_at FROM cmms_wo_assignments WHERE id=asg)+interval '10 seconds'
           AND employee_id=tech AND actor_user_id=actor AND payload->>'role'='lead'
           FROM cmms_events WHERE assignment_id=asg AND event_type='assignment.created'), 'notice delayed by the undo window';
 PERFORM cmms_rpc_manage_assignment(c,wo,'accept',tech);
 SELECT * INTO w FROM cmms_work_orders WHERE id=wo;
 ASSERT w.response_breached IS FALSE AND w.restoration_breached IS NULL AND NOT w.original_sla_breached, 'response met';
 ASSERT (SELECT count(*)=1 FROM cmms_events WHERE work_order_id=wo AND event_type='sla.response_met');
 ASSERT (SELECT count(*)=1 FROM cmms_events WHERE assignment_id=asg AND event_type='assignment.accepted');

 -- ---- 3. The sweep marks a response that ran out; a late acceptance does not undo it.
 r:=cmms_rpc_create_work_order(c,'power','P1',site,p_actor_user_id=>actor); wo:=(r->>'work_order_id')::uuid;
 UPDATE cmms_work_orders SET sla_clock_from=sla_clock_from-interval '20 minutes' WHERE id=wo;
 SELECT * INTO w FROM cmms_work_orders WHERE id=wo;
 ASSERT w.response_due_at=w.sla_started_at-interval '5 minutes' AND w.response_breached IS NULL, 'late but not yet seen';
 r:=cmms_sla_sweep();
 ASSERT (r->>'response_breached')::int=1 AND (r->>'restoration_breached')::int=0, r::text;
 ASSERT (SELECT response_breached AND original_sla_breached AND version=w.version FROM cmms_work_orders WHERE id=wo), 'breach marked, version untouched';
 ASSERT (SELECT count(*)=1 FROM cmms_events WHERE work_order_id=wo AND event_type='sla.response_breached');
 ASSERT (cmms_sla_sweep()->>'response_breached')::int=0, 'marked once';
 PERFORM cmms_rpc_manage_assignment(c,wo,'assign',tech,w.version,p_actor_user_id=>actor);
 PERFORM cmms_rpc_manage_assignment(c,wo,'accept',tech);
 ASSERT (SELECT response_breached FROM cmms_work_orders WHERE id=wo), 'a breach stays';
 ASSERT (SELECT count(*)=0 FROM cmms_events WHERE work_order_id=wo AND event_type='sla.response_met');

 -- ---- 4. A warning when 75% of the target is used, once per due date.
 r:=cmms_rpc_create_work_order(c,'cooling','P2',site,p_actor_user_id=>actor); wo:=(r->>'work_order_id')::uuid;
 ASSERT (cmms_sla_sweep()->>'response_warnings')::int=0, 'too early to warn';
 UPDATE cmms_work_orders SET sla_clock_from=sla_clock_from-interval '50 minutes' WHERE id=wo;
 r:=cmms_sla_sweep();
 ASSERT (r->>'response_warnings')::int=1 AND (r->>'restoration_warnings')::int=0 AND (r->>'response_breached')::int=0, r::text;
 ASSERT (cmms_sla_sweep()->>'response_warnings')::int=0, 'warned once';
 ASSERT (SELECT count(*)=1 FROM cmms_events WHERE work_order_id=wo AND event_type='sla.response_warning');

 -- ---- 5. A hold that pauses the SLA: no breach while it lasts, due dates move by exactly its length.
 r:=cmms_rpc_create_work_order(c,'pump','P2',site,p_actor_user_id=>actor); wo:=(r->>'work_order_id')::uuid;
 UPDATE cmms_work_orders SET sla_clock_from=sla_clock_from-interval '45 minutes' WHERE id=wo;
 SELECT * INTO w FROM cmms_work_orders WHERE id=wo; due_response:=w.response_due_at; due_restoration:=w.restoration_due_at;
 PERFORM cmms_rpc_transition_wo(c,wo,'put_on_hold',w.version,NULL,jsonb_build_object('hold_reason_id',pause_free),actor);
 SELECT * INTO w FROM cmms_work_orders WHERE id=wo;
 ASSERT w.status='on_hold' AND w.sla_paused_at IS NOT NULL, 'clocks stopped';
 ASSERT (SELECT count(*)=1 FROM cmms_events WHERE work_order_id=wo AND event_type='sla.paused');
 PERFORM cmms_sla_sweep(now()+interval '10 days');
 ASSERT (SELECT response_breached IS NULL AND restoration_breached IS NULL FROM cmms_work_orders WHERE id=wo), 'never breached while paused';
 -- The other work orders did run out in those ten days; this test continues from a clean slate.
 UPDATE cmms_wo_holds SET started_at=now()-interval '30 minutes' WHERE work_order_id=wo;
 PERFORM cmms_rpc_transition_wo(c,wo,'resume',w.version,NULL,'{}',actor);
 SELECT * INTO w FROM cmms_work_orders WHERE id=wo;
 ASSERT w.status='open' AND w.sla_paused_at IS NULL AND w.sla_paused_seconds=1800, 'half an hour credited';
 ASSERT w.response_due_at=due_response+interval '30 minutes' AND w.restoration_due_at=due_restoration+interval '30 minutes', 'due dates moved exactly';
 ASSERT (SELECT count(*)=1 FROM cmms_events WHERE work_order_id=wo AND event_type='sla.resumed');

 -- ---- 6. A hold that needs approval.
 -- 6a. Rejected: the clocks run again and nothing is credited, then or later.
 r:=cmms_rpc_create_work_order(c,'valve','P2',site,p_actor_user_id=>actor); wo:=(r->>'work_order_id')::uuid;
 UPDATE cmms_work_orders SET sla_clock_from=sla_clock_from-interval '45 minutes' WHERE id=wo;
 SELECT * INTO w FROM cmms_work_orders WHERE id=wo; due_response:=w.response_due_at; due_restoration:=w.restoration_due_at;
 PERFORM cmms_rpc_transition_wo(c,wo,'put_on_hold',w.version,NULL,jsonb_build_object('hold_reason_id',pause_approved),actor);
 SELECT id INTO hold FROM cmms_wo_holds WHERE work_order_id=wo;
 ASSERT (SELECT sla_paused_at IS NOT NULL FROM cmms_work_orders WHERE id=wo), 'stopped while the hold waits for a decision';
 PERFORM cmms_rpc_decide_hold(c,hold,'reject','not justified',actor);
 SELECT * INTO w FROM cmms_work_orders WHERE id=wo;
 ASSERT w.status='on_hold' AND w.sla_paused_at IS NULL AND w.sla_paused_seconds=0 AND w.response_due_at=due_response, 'rejected: running, nothing credited';
 UPDATE cmms_wo_holds SET started_at=now()-interval '30 minutes' WHERE id=hold;
 PERFORM cmms_rpc_transition_wo(c,wo,'resume',w.version,NULL,'{}',actor);
 ASSERT (SELECT sla_paused_seconds=0 AND response_due_at=due_response AND restoration_due_at=due_restoration FROM cmms_work_orders WHERE id=wo), 'a rejected hold never counts';
 -- 6b. Approved while open: credited when it ends.
 r:=cmms_rpc_create_work_order(c,'valve 2','P2',site,p_actor_user_id=>actor); wo:=(r->>'work_order_id')::uuid;
 UPDATE cmms_work_orders SET sla_clock_from=sla_clock_from-interval '45 minutes' WHERE id=wo;
 SELECT * INTO w FROM cmms_work_orders WHERE id=wo; due_restoration:=w.restoration_due_at;
 PERFORM cmms_rpc_transition_wo(c,wo,'put_on_hold',w.version,NULL,jsonb_build_object('hold_reason_id',pause_approved),actor);
 SELECT id INTO hold FROM cmms_wo_holds WHERE work_order_id=wo;
 PERFORM cmms_rpc_decide_hold(c,hold,'approve',NULL,actor);
 ASSERT (SELECT sla_paused_at IS NOT NULL AND sla_paused_seconds=0 FROM cmms_work_orders WHERE id=wo), 'approved: still stopped';
 UPDATE cmms_wo_holds SET started_at=now()-interval '30 minutes' WHERE id=hold;
 SELECT version INTO v FROM cmms_work_orders WHERE id=wo;
 PERFORM cmms_rpc_transition_wo(c,wo,'resume',v,NULL,'{}',actor);
 ASSERT (SELECT sla_paused_at IS NULL AND sla_paused_seconds=1800 AND restoration_due_at=due_restoration+interval '30 minutes' FROM cmms_work_orders WHERE id=wo), 'approved hold credited';
 -- 6c. Work resumed before the decision: the hold's time stays credited meanwhile; approval changes nothing.
 r:=cmms_rpc_create_work_order(c,'valve 3','P2',site,p_actor_user_id=>actor); wo:=(r->>'work_order_id')::uuid;
 UPDATE cmms_work_orders SET sla_clock_from=sla_clock_from-interval '45 minutes' WHERE id=wo;
 SELECT * INTO w FROM cmms_work_orders WHERE id=wo; due_response:=w.response_due_at; due_restoration:=w.restoration_due_at;
 PERFORM cmms_rpc_transition_wo(c,wo,'put_on_hold',w.version,NULL,jsonb_build_object('hold_reason_id',pause_approved),actor);
 SELECT id INTO hold FROM cmms_wo_holds WHERE work_order_id=wo;
 ASSERT (SELECT sla_paused_at IS NOT NULL AND sla_pause_provisional FROM cmms_work_orders WHERE id=wo), 'stopped provisionally';
 UPDATE cmms_wo_holds SET started_at=now()-interval '30 minutes' WHERE id=hold;
 SELECT version INTO v FROM cmms_work_orders WHERE id=wo;
 PERFORM cmms_rpc_transition_wo(c,wo,'resume',v,NULL,'{}',actor);
 ASSERT (SELECT sla_paused_at IS NULL AND NOT sla_pause_provisional AND sla_paused_seconds=1800
           AND response_due_at=due_response+interval '30 minutes' AND restoration_due_at=due_restoration+interval '30 minutes'
           FROM cmms_work_orders WHERE id=wo), 'resumed before the decision: the clock is not broken';
 ASSERT (SELECT sla_credited_seconds=1800 FROM cmms_wo_holds WHERE id=hold);
 PERFORM cmms_rpc_decide_hold(c,hold,'approve',NULL,actor);
 ASSERT (SELECT sla_paused_seconds=1800 AND restoration_due_at=due_restoration+interval '30 minutes' FROM cmms_work_orders WHERE id=wo), 'approved later: the credit stands, once';
 -- 6d. The same, rejected later: the credit is taken back exactly.
 r:=cmms_rpc_create_work_order(c,'valve 4','P2',site,p_actor_user_id=>actor); wo:=(r->>'work_order_id')::uuid;
 UPDATE cmms_work_orders SET sla_clock_from=sla_clock_from-interval '45 minutes' WHERE id=wo;
 SELECT * INTO w FROM cmms_work_orders WHERE id=wo; due_response:=w.response_due_at; due_restoration:=w.restoration_due_at;
 PERFORM cmms_rpc_transition_wo(c,wo,'put_on_hold',w.version,NULL,jsonb_build_object('hold_reason_id',pause_approved),actor);
 SELECT id INTO hold FROM cmms_wo_holds WHERE work_order_id=wo;
 UPDATE cmms_wo_holds SET started_at=now()-interval '30 minutes' WHERE id=hold;
 PERFORM cmms_rpc_transition_wo(c,wo,'resume',w.version+1,NULL,'{}',actor);
 -- Accepted 20 minutes later: in time only thanks to the credit (due = now+45m with it, now+15m without).
 UPDATE cmms_work_orders SET first_response_at=now()+interval '20 minutes' WHERE id=wo;
 ASSERT (SELECT response_breached IS FALSE AND response_due_at=due_response+interval '30 minutes' FROM cmms_work_orders WHERE id=wo), 'met while the credit holds';
 PERFORM cmms_rpc_decide_hold(c,hold,'reject','not justified',actor);
 SELECT * INTO w FROM cmms_work_orders WHERE id=wo;
 ASSERT w.sla_paused_seconds=0 AND w.response_due_at=due_response AND w.restoration_due_at=due_restoration, 'credit taken back';
 ASSERT w.response_breached AND w.original_sla_breached AND w.restoration_breached IS NULL, 'judged again without the credit';
 ASSERT (SELECT sla_credited_seconds=0 FROM cmms_wo_holds WHERE id=hold);
 ASSERT (SELECT count(*)=1 FROM cmms_events WHERE work_order_id=wo AND event_type='sla.response_met')
    AND (SELECT count(*)=1 FROM cmms_events WHERE work_order_id=wo AND event_type='sla.response_breached'), 'the change of verdict is an event';
 -- 6e. Accepted while the hold still waits for approval: no verdict yet; approval makes it met.
 r:=cmms_rpc_create_work_order(c,'valve 5','P2',site,p_actor_user_id=>actor); wo:=(r->>'work_order_id')::uuid;
 SELECT version INTO v FROM cmms_work_orders WHERE id=wo;
 PERFORM cmms_rpc_transition_wo(c,wo,'put_on_hold',v,NULL,jsonb_build_object('hold_reason_id',pause_approved),actor);
 SELECT id INTO hold FROM cmms_wo_holds WHERE work_order_id=wo;
 PERFORM cmms_rpc_manage_assignment(c,wo,'assign',tech,v+1,p_actor_user_id=>actor);
 PERFORM cmms_rpc_manage_assignment(c,wo,'accept',tech);
 SELECT * INTO w FROM cmms_work_orders WHERE id=wo;
 ASSERT w.first_response_at IS NOT NULL AND w.response_breached IS NULL AND w.sla_pause_provisional, 'not stamped met on an unapproved pause';
 ASSERT (SELECT count(*)=0 FROM cmms_events WHERE work_order_id=wo AND event_type IN ('sla.response_met','sla.response_breached'));
 PERFORM cmms_rpc_decide_hold(c,hold,'approve',NULL,actor);
 ASSERT (SELECT response_breached IS FALSE AND sla_paused_at IS NOT NULL AND NOT sla_pause_provisional FROM cmms_work_orders WHERE id=wo), 'approved: met';
 -- 6f. Accepted during a pause that is then rejected: judged against the due date as it stood.
 r:=cmms_rpc_create_work_order(c,'valve 6','P1',site,p_actor_user_id=>actor); wo:=(r->>'work_order_id')::uuid;
 SELECT version INTO v FROM cmms_work_orders WHERE id=wo;
 PERFORM cmms_rpc_transition_wo(c,wo,'put_on_hold',v,NULL,jsonb_build_object('hold_reason_id',pause_approved),actor);
 SELECT id INTO hold FROM cmms_wo_holds WHERE work_order_id=wo;
 PERFORM cmms_rpc_manage_assignment(c,wo,'assign',tech,v+1,p_actor_user_id=>actor);
 PERFORM cmms_rpc_manage_assignment(c,wo,'accept',tech);
 UPDATE cmms_work_orders SET first_response_at=now()+interval '20 minutes' WHERE id=wo;
 ASSERT (SELECT response_breached IS NULL FROM cmms_work_orders WHERE id=wo), 'still waiting for the decision';
 PERFORM cmms_rpc_decide_hold(c,hold,'reject','no',actor);
 ASSERT (SELECT response_breached AND sla_paused_at IS NULL AND sla_paused_seconds=0 FROM cmms_work_orders WHERE id=wo), 'rejected: 20 minutes on a 15-minute target is late';
 r:=cmms_rpc_create_work_order(c,'valve 7','P1',site,p_actor_user_id=>actor); wo:=(r->>'work_order_id')::uuid;
 SELECT version INTO v FROM cmms_work_orders WHERE id=wo;
 PERFORM cmms_rpc_transition_wo(c,wo,'put_on_hold',v,NULL,jsonb_build_object('hold_reason_id',pause_approved),actor);
 SELECT id INTO hold FROM cmms_wo_holds WHERE work_order_id=wo;
 PERFORM cmms_rpc_manage_assignment(c,wo,'assign',tech,v+1,p_actor_user_id=>actor);
 PERFORM cmms_rpc_manage_assignment(c,wo,'accept',tech);
 PERFORM cmms_rpc_decide_hold(c,hold,'reject','no',actor);
 ASSERT (SELECT response_breached IS FALSE FROM cmms_work_orders WHERE id=wo), 'rejected, but accepted in time: met';
 -- 6g. A priority change restarts the clock; a rejection after that takes nothing back.
 r:=cmms_rpc_create_work_order(c,'valve 8','P3',site,p_actor_user_id=>actor); wo:=(r->>'work_order_id')::uuid;
 UPDATE cmms_work_orders SET sla_clock_from=sla_clock_from-interval '45 minutes' WHERE id=wo;
 SELECT version INTO v FROM cmms_work_orders WHERE id=wo;
 PERFORM cmms_rpc_transition_wo(c,wo,'put_on_hold',v,NULL,jsonb_build_object('hold_reason_id',pause_approved),actor);
 SELECT id INTO hold FROM cmms_wo_holds WHERE work_order_id=wo;
 UPDATE cmms_wo_holds SET started_at=now()-interval '30 minutes' WHERE id=hold;
 PERFORM cmms_rpc_transition_wo(c,wo,'resume',v+1,NULL,'{}',actor);
 PERFORM cmms_rpc_transition_wo(c,wo,'set_priority',v+2,NULL,jsonb_build_object('priority','P2'),actor);
 SELECT * INTO w FROM cmms_work_orders WHERE id=wo;
 ASSERT w.sla_paused_seconds=0 AND w.response_due_at=now()+interval '1 hour';
 PERFORM cmms_rpc_decide_hold(c,hold,'reject','no',actor);
 ASSERT (SELECT sla_paused_seconds=0 AND response_due_at=w.response_due_at AND restoration_due_at=w.restoration_due_at FROM cmms_work_orders WHERE id=wo), 'nothing to take back from a restarted clock';

 -- ---- 7. A hold that does not pause the SLA: the clocks keep running and the sweep marks it.
 r:=cmms_rpc_create_work_order(c,'light','P1',site,p_actor_user_id=>actor); wo:=(r->>'work_order_id')::uuid;
 SELECT version INTO v FROM cmms_work_orders WHERE id=wo;
 PERFORM cmms_rpc_transition_wo(c,wo,'put_on_hold',v,NULL,jsonb_build_object('hold_reason_id',no_pause),actor);
 ASSERT (SELECT sla_paused_at IS NULL FROM cmms_work_orders WHERE id=wo), 'not paused';
 UPDATE cmms_work_orders SET sla_clock_from=sla_clock_from-interval '20 minutes' WHERE id=wo;
 PERFORM cmms_sla_sweep();
 ASSERT (SELECT response_breached AND status='on_hold' FROM cmms_work_orders WHERE id=wo), 'breached on a non-pausing hold';

 -- ---- 8. Already late when the hold starts: marked at that moment, not hidden by the pause.
 r:=cmms_rpc_create_work_order(c,'lift','P1',site,p_actor_user_id=>actor); wo:=(r->>'work_order_id')::uuid;
 UPDATE cmms_work_orders SET sla_clock_from=sla_clock_from-interval '20 minutes' WHERE id=wo;
 SELECT version INTO v FROM cmms_work_orders WHERE id=wo;
 PERFORM cmms_rpc_transition_wo(c,wo,'put_on_hold',v,NULL,jsonb_build_object('hold_reason_id',pause_free),actor);
 ASSERT (SELECT response_breached AND restoration_breached IS NULL AND sla_paused_at IS NOT NULL FROM cmms_work_orders WHERE id=wo), 'late response marked as the clocks stop';

 -- ---- 9. Restoration stops at work completed (not the quality check); rejected work runs again.
 r:=cmms_rpc_create_work_order(c,'fan','P1',site,p_actor_user_id=>actor); wo:=(r->>'work_order_id')::uuid;
 SELECT version INTO v FROM cmms_work_orders WHERE id=wo;
 PERFORM cmms_rpc_transition_wo(c,wo,'emergency_start',v,NULL,'{}',actor);
 ASSERT (SELECT response_breached IS FALSE FROM cmms_work_orders WHERE id=wo), 'an emergency start answers the response';
 UPDATE cmms_work_orders SET sla_clock_from=sla_clock_from-interval '1 hour' WHERE id=wo;
 ASSERT (SELECT response_breached IS FALSE AND restoration_due_at=sla_started_at+interval '3 hours' FROM cmms_work_orders WHERE id=wo), 'a decided clock is left alone';
 PERFORM cmms_rpc_transition_wo(c,wo,'complete_work',v+1,NULL,'{}',actor);
 SELECT * INTO w FROM cmms_work_orders WHERE id=wo; due_restoration:=w.restoration_due_at;
 ASSERT w.status='pending_verification' AND w.restoration_breached IS FALSE, 'met at completion, before the quality check';
 ASSERT (SELECT count(*)=1 FROM cmms_events WHERE work_order_id=wo AND event_type='sla.restoration_met');
 UPDATE cmms_work_orders SET work_completed_at=now()-interval '40 minutes' WHERE id=wo;
 PERFORM cmms_rpc_transition_wo(c,wo,'verify_reject',w.version,'still leaking','{}',actor);
 SELECT * INTO w FROM cmms_work_orders WHERE id=wo;
 ASSERT w.status='open' AND w.restoration_breached IS NULL AND w.response_breached IS FALSE, 'restoration runs again';
 ASSERT w.sla_paused_seconds=2400 AND w.restoration_due_at=due_restoration+interval '40 minutes', 'the wait since completion is credited';
 -- Completed late: decided at completion, without waiting for the sweep.
 r:=cmms_rpc_create_work_order(c,'fan 2','P1',site,p_actor_user_id=>actor); wo:=(r->>'work_order_id')::uuid;
 UPDATE cmms_work_orders SET sla_clock_from=sla_clock_from-interval '5 hours' WHERE id=wo;
 SELECT version INTO v FROM cmms_work_orders WHERE id=wo;
 PERFORM cmms_rpc_transition_wo(c,wo,'emergency_start',v,NULL,'{}',actor);
 PERFORM cmms_rpc_transition_wo(c,wo,'complete_work',v+1,NULL,'{}',actor);
 SELECT * INTO w FROM cmms_work_orders WHERE id=wo;
 ASSERT w.response_breached AND w.restoration_breached AND w.original_sla_breached, 'late response and late restoration';
 PERFORM cmms_rpc_transition_wo(c,wo,'verify_reject',w.version,'again','{}',actor);
 ASSERT (SELECT restoration_breached AND original_sla_breached FROM cmms_work_orders WHERE id=wo), 'a breached restoration stays breached';

 -- ---- 10. With approval required the SLA starts at approval (or at an emergency start).
 INSERT INTO cmms_settings(company_id,require_wo_approval) VALUES(c2,true);
 r:=cmms_rpc_create_work_order(c2,'roof','P2',site2,p_actor_user_id=>actor); wo:=(r->>'work_order_id')::uuid;
 SELECT * INTO w FROM cmms_work_orders WHERE id=wo;
 ASSERT w.status='pending_approval' AND w.sla_started_at IS NULL AND w.response_due_at IS NULL AND w.restoration_due_at IS NULL, 'not started';
 ASSERT (SELECT count(*)=0 FROM cmms_events WHERE work_order_id=wo);
 ASSERT (cmms_sla_sweep()->>'checked')::int>=0;
 PERFORM cmms_rpc_transition_wo(c2,wo,'approve',w.version,NULL,'{}',actor);
 SELECT * INTO w FROM cmms_work_orders WHERE id=wo;
 ASSERT w.sla_started_at=w.approved_at AND w.response_due_at=w.approved_at+interval '1 hour' AND w.restoration_due_at=w.approved_at+interval '8 hours', 'starts at approval';
 r:=cmms_rpc_create_work_order(c2,'flood','P1',site2,p_actor_user_id=>actor); wo:=(r->>'work_order_id')::uuid;
 SELECT version INTO v FROM cmms_work_orders WHERE id=wo;
 PERFORM cmms_rpc_transition_wo(c2,wo,'emergency_start',v,NULL,'{}',actor);
 SELECT * INTO w FROM cmms_work_orders WHERE id=wo;
 ASSERT w.status='in_progress' AND w.sla_started_at IS NOT NULL AND w.response_breached IS FALSE AND w.restoration_due_at=w.sla_started_at+interval '4 hours', 'emergency start from waiting for approval';

 -- ---- 11. A new priority gives the new target from that moment.
 r:=cmms_rpc_create_work_order(c,'drip','P3',site,p_actor_user_id=>actor); wo:=(r->>'work_order_id')::uuid;
 UPDATE cmms_work_orders SET sla_clock_from=sla_clock_from-interval '3 hours', sla_started_at=sla_started_at-interval '3 hours' WHERE id=wo;
 SELECT * INTO w FROM cmms_work_orders WHERE id=wo; t0:=w.sla_started_at;
 PERFORM cmms_rpc_transition_wo(c,wo,'set_priority',w.version,'now flooding',jsonb_build_object('priority','P1'),actor);
 SELECT * INTO w FROM cmms_work_orders WHERE id=wo;
 ASSERT w.sla_started_at=t0 AND w.sla_clock_from=now() AND w.sla_calendar='24x7' AND w.sla_response_minutes=15, 'rule replaced, start kept';
 ASSERT w.response_due_at=now()+interval '15 minutes' AND w.restoration_due_at=now()+interval '4 hours' AND w.response_breached IS NULL, 'targets from the change';

 -- ---- 12. Working hours: Sunday to Thursday 08:00-16:00, company time zone.
 INSERT INTO cmms_sla_calendar_hours(company_id,weekday,opens,closes) SELECT c3,d,'08:00','16:00' FROM generate_series(0,4) d;
 ASSERT cmms__sla_add(c3,'business_hours',timestamp '2026-11-29 15:00' AT TIME ZONE z,7200)=timestamp '2026-11-30 09:00' AT TIME ZONE z, 'rolls into the next working day';
 ASSERT cmms__sla_add(c3,'business_hours',timestamp '2026-12-03 15:30' AT TIME ZONE z,3600)=timestamp '2026-12-06 08:30' AT TIME ZONE z, 'skips the weekend';
 ASSERT cmms__sla_add(c3,'business_hours',timestamp '2026-11-27 10:00' AT TIME ZONE z,0)=timestamp '2026-11-29 08:00' AT TIME ZONE z, 'starts at the next opening';
 ASSERT cmms__sla_add(c3,'24x7',timestamp '2026-11-29 15:00' AT TIME ZONE z,7200)=timestamp '2026-11-29 17:00' AT TIME ZONE z, 'a 24/7 rule ignores the calendar';
 ASSERT cmms__sla_add(c,'business_hours',timestamp '2026-11-29 15:00' AT TIME ZONE z,7200)=timestamp '2026-11-29 17:00' AT TIME ZONE z, 'no calendar: 24/7';
 ASSERT cmms__sla_between(c3,'business_hours',timestamp '2026-11-29 15:00' AT TIME ZONE z,timestamp '2026-11-30 09:00' AT TIME ZONE z)=7200;
 ASSERT cmms__sla_between(c3,'business_hours',timestamp '2026-12-03 15:30' AT TIME ZONE z,timestamp '2026-12-06 08:30' AT TIME ZONE z)=3600;
 ASSERT cmms__sla_between(c3,'business_hours',timestamp '2026-12-04 09:00' AT TIME ZONE z,timestamp '2026-12-05 20:00' AT TIME ZONE z)=0, 'nothing on the weekend';
 ASSERT cmms__sla_between(c3,'24x7',timestamp '2026-12-04 09:00' AT TIME ZONE z,timestamp '2026-12-05 09:00' AT TIME ZONE z)=86400;
 INSERT INTO cmms_sla_calendar_closures(company_id,closed_on) VALUES(c3,'2026-11-30');
 ASSERT cmms__sla_add(c3,'business_hours',timestamp '2026-11-29 15:00' AT TIME ZONE z,7200)=timestamp '2026-12-01 09:00' AT TIME ZONE z, 'a closed day is skipped';
 ASSERT cmms__sla_between(c3,'business_hours',timestamp '2026-11-29 15:00' AT TIME ZONE z,timestamp '2026-11-30 12:00' AT TIME ZONE z)=3600;
 DELETE FROM cmms_sla_calendar_closures WHERE company_id=c3;
 -- An invalid or missing time zone falls back instead of failing.
 UPDATE companies SET timezone='Not/AZone' WHERE id=c3; ASSERT cmms__company_tz(c3)=z;
 UPDATE companies SET timezone='UTC' WHERE id=c3; ASSERT cmms__company_tz(c3)=z;
 UPDATE companies SET timezone=z WHERE id=c3;
 -- A work order under working hours; a hold from Sunday 15:00 to Monday 09:00 is two working hours.
 r:=cmms_rpc_create_work_order(c3,'chiller','P2',site3,p_actor_user_id=>actor); wo:=(r->>'work_order_id')::uuid;
 SELECT * INTO w FROM cmms_work_orders WHERE id=wo;
 ASSERT w.sla_calendar='business_hours' AND w.response_due_at=cmms__sla_add(c3,'business_hours',w.sla_started_at,3600), 'due date counted in working time';
 r:=cmms_rpc_create_work_order(c3,'fire','P1',site3,p_actor_user_id=>actor);
 ASSERT (SELECT sla_calendar='24x7' AND response_due_at=sla_started_at+interval '15 minutes' FROM cmms_work_orders WHERE id=(r->>'work_order_id')::uuid), 'P1 stays 24/7';
 sun:=date_trunc('week',now() AT TIME ZONE z)::date+13;
 ASSERT EXTRACT(DOW FROM sun)=0 AND sun>(now() AT TIME ZONE z)::date;
 UPDATE cmms_work_orders SET sla_clock_from=(sun+time '08:00') AT TIME ZONE z WHERE id=wo;
 ASSERT (SELECT restoration_due_at=(sun+time '16:00') AT TIME ZONE z FROM cmms_work_orders WHERE id=wo), 'eight working hours end at closing time';
 hold:=gen_random_uuid();
 INSERT INTO cmms_hold_reasons(id,company_id,code,name,pauses_sla) VALUES(hold,c3,'waiting_access','Access',true);
 SELECT version INTO v FROM cmms_work_orders WHERE id=wo;
 PERFORM cmms_rpc_transition_wo(c3,wo,'put_on_hold',v,NULL,jsonb_build_object('hold_reason_id',hold),actor);
 UPDATE cmms_wo_holds SET started_at=(sun+time '15:00') AT TIME ZONE z, ended_at=(sun+1+time '09:00') AT TIME ZONE z WHERE work_order_id=wo;
 SELECT * INTO w FROM cmms_work_orders WHERE id=wo;
 ASSERT w.sla_paused_at IS NULL AND w.sla_paused_seconds=7200, 'two working hours credited, the night is not';
 ASSERT w.restoration_due_at=(sun+1+time '10:00') AT TIME ZONE z, 'the hour that was left runs after the hold';

 -- ---- 13. Undo.
 r:=cmms_rpc_create_work_order(c,'tap','P2',site,p_actor_user_id=>actor); wo:=(r->>'work_order_id')::uuid;
 SELECT version INTO v FROM cmms_work_orders WHERE id=wo;
 r:=cmms_rpc_manage_assignment(c,wo,'assign',tech,v,p_actor_user_id=>actor); asg:=(r->>'assignment_id')::uuid;
 ASSERT (SELECT first_assigned_at IS NOT NULL FROM cmms_work_orders WHERE id=wo);
 BEGIN
  PERFORM cmms_rpc_undo_assignment(c,wo,asg,other);
  RAISE EXCEPTION 'someone else undid the assignment';
 EXCEPTION WHEN SQLSTATE 'CMFR0' THEN NULL; END;
 BEGIN
  PERFORM cmms_rpc_undo_assignment(c2,wo,asg,actor);
  RAISE EXCEPTION 'undone across companies';
 EXCEPTION WHEN SQLSTATE 'CMNF0' THEN NULL; END;
 r:=cmms_rpc_undo_assignment(c,wo,asg,actor,NULL,'undo-key-0001');
 ASSERT (r->>'undone')::boolean AND (r->>'version')::int=v+2, r::text;
 ASSERT (SELECT status='undone' AND ended_at IS NOT NULL FROM cmms_wo_assignments WHERE id=asg);
 ASSERT (SELECT first_assigned_at IS NULL AND version=v+2 FROM cmms_work_orders WHERE id=wo), 'as if never assigned';
 ASSERT (SELECT cancelled_at IS NOT NULL AND delivered_at IS NULL FROM cmms_events WHERE assignment_id=asg AND event_type='assignment.created'), 'the notice never goes out';
 ASSERT (SELECT payload->>'notice_sent'='false' FROM cmms_events WHERE assignment_id=asg AND event_type='assignment.undone');
 ASSERT (SELECT count(*)=1 FROM cmms_audit_logs WHERE entity_id=asg AND action='undo' AND actor_user_id=actor);
 PERFORM set_config('test.uid',tech_user::text,true);
 ASSERT NOT cmms_is_assigned_wo(wo), 'an undone assignment shows the technician nothing';
 ASSERT (cmms_rpc_undo_assignment(c,wo,asg,actor,NULL,'undo-key-0001')->>'replayed')::boolean, 'same key: the first answer';
 ASSERT cmms_rpc_undo_assignment(c,wo,asg,actor)->>'reason'='not_pending', 'undoing twice changes nothing';
 -- The same person can be assigned again, and the technician accepting first wins cleanly.
 r:=cmms_rpc_manage_assignment(c,wo,'assign',tech,v+2,p_actor_user_id=>actor); asg:=(r->>'assignment_id')::uuid;
 ASSERT cmms_is_assigned_wo(wo), 'a live assignment does';
 PERFORM set_config('test.uid','',true);
 PERFORM cmms_rpc_manage_assignment(c,wo,'accept',tech);
 SELECT version INTO v FROM cmms_work_orders WHERE id=wo;
 r:=cmms_rpc_undo_assignment(c,wo,asg,actor);
 ASSERT NOT (r->>'undone')::boolean AND r->>'reason'='accepted', r::text;
 ASSERT (SELECT status='accepted' FROM cmms_wo_assignments WHERE id=asg) AND (SELECT version=v FROM cmms_work_orders WHERE id=wo), 'an accepted assignment is not touched';
 -- A member can be undone; a lead with a member cannot; first_assigned_at stays while others exist.
 r:=cmms_rpc_manage_assignment(c,wo,'assign',tech2,v,'member',p_actor_user_id=>actor);
 ASSERT cmms_rpc_undo_assignment(c,wo,asg,actor)->>'reason'='accepted';
 ASSERT (cmms_rpc_undo_assignment(c,wo,(r->>'assignment_id')::uuid,actor)->>'undone')::boolean;
 ASSERT (SELECT first_assigned_at IS NOT NULL FROM cmms_work_orders WHERE id=wo);
 r:=cmms_rpc_create_work_order(c,'tap 2','P2',site,p_actor_user_id=>actor); wo:=(r->>'work_order_id')::uuid;
 SELECT version INTO v FROM cmms_work_orders WHERE id=wo;
 r:=cmms_rpc_manage_assignment(c,wo,'assign',tech,v,p_actor_user_id=>actor); asg:=(r->>'assignment_id')::uuid;
 PERFORM cmms_rpc_manage_assignment(c,wo,'assign',tech2,v+1,'member',p_actor_user_id=>actor);
 ASSERT cmms_rpc_undo_assignment(c,wo,asg,actor)->>'reason'='has_members';
 -- Undone twice in a row: the first undone assignment does not keep the date alive.
 r:=cmms_rpc_create_work_order(c,'tap 5','P2',site,p_actor_user_id=>actor); wo:=(r->>'work_order_id')::uuid;
 SELECT version INTO v FROM cmms_work_orders WHERE id=wo;
 r:=cmms_rpc_manage_assignment(c,wo,'assign',tech,v,p_actor_user_id=>actor);
 ASSERT (cmms_rpc_undo_assignment(c,wo,(r->>'assignment_id')::uuid,actor)->>'undone')::boolean;
 r:=cmms_rpc_manage_assignment(c,wo,'assign',tech2,v+2,p_actor_user_id=>actor);
 ASSERT (SELECT first_assigned_at IS NOT NULL FROM cmms_work_orders WHERE id=wo);
 ASSERT (cmms_rpc_undo_assignment(c,wo,(r->>'assignment_id')::uuid,actor)->>'undone')::boolean;
 ASSERT (SELECT first_assigned_at IS NULL FROM cmms_work_orders WHERE id=wo), 'never really assigned';
 -- After the window (plus five seconds of grace).
 r:=cmms_rpc_create_work_order(c,'tap 3','P2',site,p_actor_user_id=>actor); wo:=(r->>'work_order_id')::uuid;
 SELECT version INTO v FROM cmms_work_orders WHERE id=wo;
 r:=cmms_rpc_manage_assignment(c,wo,'assign',tech,v,p_actor_user_id=>actor); asg:=(r->>'assignment_id')::uuid;
 UPDATE cmms_wo_assignments SET assigned_at=now()-interval '14 seconds' WHERE id=asg;
 ASSERT (cmms_rpc_undo_assignment(c,wo,asg,actor,NULL,'undo-in-grace')->>'undone')::boolean, 'inside the grace';
 r:=cmms_rpc_manage_assignment(c,wo,'assign',tech,v+2,p_actor_user_id=>actor); asg:=(r->>'assignment_id')::uuid;
 UPDATE cmms_wo_assignments SET assigned_at=now()-interval '16 seconds' WHERE id=asg;
 ASSERT cmms_rpc_undo_assignment(c,wo,asg,actor)->>'reason'='window_expired';
 -- A reassignment is not undone (it ended someone else's assignment).
 r:=cmms_rpc_manage_assignment(c,wo,'reassign',tech2,v+3,p_actor_user_id=>actor);
 ASSERT cmms_rpc_undo_assignment(c,wo,(r->>'assignment_id')::uuid,actor)->>'reason'='reassignment';
 ASSERT (SELECT cancelled_at IS NOT NULL FROM cmms_events WHERE assignment_id=asg AND event_type='assignment.created'), 'replaced before the notice went out';
 ASSERT (SELECT payload->>'notice_sent'='false' FROM cmms_events WHERE assignment_id=asg AND event_type='assignment.reassigned');
 -- The window is a company setting.
 INSERT INTO cmms_settings(company_id,assignment_undo_seconds) VALUES(c,30);
 r:=cmms_rpc_create_work_order(c,'tap 4','P2',site,p_actor_user_id=>actor); wo:=(r->>'work_order_id')::uuid;
 SELECT version INTO v FROM cmms_work_orders WHERE id=wo;
 r:=cmms_rpc_manage_assignment(c,wo,'assign',tech,v,p_actor_user_id=>actor); asg:=(r->>'assignment_id')::uuid;
 ASSERT (SELECT e.deliver_after=a.assigned_at+interval '30 seconds' FROM cmms_events e JOIN cmms_wo_assignments a ON a.id=e.assignment_id
          WHERE e.assignment_id=asg AND e.event_type='assignment.created');

 -- ---- 14. Reminder with a cooldown.
 r:=cmms_rpc_remind_assignment(c,wo,asg,actor);
 ASSERT (r->>'reminded')::boolean AND (r->>'count')::int=1, r::text;
 ASSERT (SELECT employee_id=tech AND actor_user_id=actor AND deliver_after<=now() FROM cmms_events WHERE assignment_id=asg AND event_type='assignment.reminder');
 ASSERT (SELECT version=v+1 FROM cmms_work_orders WHERE id=wo), 'a reminder does not change the work order';
 r:=cmms_rpc_remind_assignment(c,wo,asg,actor);
 ASSERT NOT (r->>'reminded')::boolean AND r->>'reason'='cooldown' AND (r->>'next_at')::timestamptz=now()+interval '15 minutes', r::text;
 ASSERT (SELECT count(*)=1 FROM cmms_events WHERE assignment_id=asg AND event_type='assignment.reminder');
 SET LOCAL session_replication_role=replica;
 UPDATE cmms_events SET created_at=now()-interval '16 minutes' WHERE assignment_id=asg AND event_type='assignment.reminder';
 SET LOCAL session_replication_role=origin;
 r:=cmms_rpc_remind_assignment(c,wo,asg,actor);
 ASSERT (r->>'reminded')::boolean AND (r->>'count')::int=2, 'after the cooldown';
 ASSERT (SELECT count(*)=2 FROM cmms_audit_logs WHERE entity_id=asg AND action='remind');
 PERFORM cmms_rpc_manage_assignment(c,wo,'accept',tech);
 ASSERT cmms_rpc_remind_assignment(c,wo,asg,actor)->>'reason'='not_pending';

 -- ---- 15. Events cannot be rewritten; a consumer stamps what it handled, once.
 BEGIN
  UPDATE cmms_events SET payload='{"x":1}' WHERE assignment_id=asg AND event_type='assignment.accepted';
  RAISE EXCEPTION 'an event was rewritten';
 EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 SELECT count(*) INTO n FROM cmms_events WHERE company_id=c AND delivered_at IS NULL AND cancelled_at IS NULL AND deliver_after<=now();
 ASSERT n>0;
 ASSERT cmms_events_ack(ARRAY(SELECT id FROM cmms_events WHERE company_id=c))=(SELECT count(*) FROM cmms_events WHERE company_id=c AND cancelled_at IS NULL), 'cancelled events are not stamped';
 ASSERT cmms_events_ack(ARRAY(SELECT id FROM cmms_events WHERE company_id=c))=0, 'stamped once';
 BEGIN
  UPDATE cmms_events SET delivered_at=now()+interval '1 hour' WHERE company_id=c AND delivered_at IS NOT NULL;
  RAISE EXCEPTION 'a delivery stamp was changed';
 EXCEPTION WHEN insufficient_privilege THEN NULL; END;

 -- ---- 16. Settings: reading and saving the rules and the calendar.
 r:=cmms_sla_config(c);
 ASSERT jsonb_array_length(r->'policies')=4 AND r->'policies'->0->>'priority'='P1' AND (r->'policies'->0->>'is_default')::boolean
   AND (r->'policies'->1->>'response_minutes')::int=60 AND r->'hours'='[]' AND r->>'timezone'=z, r::text;
 r:=cmms_rpc_save_sla_config(c,'[{"priority":"P2","response_minutes":30,"restoration_minutes":300,"calendar":"24x7"}]',
   '[{"weekday":0,"opens":"08:00","closes":"16:00"},{"weekday":1,"opens":"00:00","closes":"24:00"}]',
   '[{"closed_on":"2026-12-25","note":"Holiday"}]',actor);
 ASSERT (r->'policies'->1->>'response_minutes')::int=30 AND NOT (r->'policies'->1->>'is_default')::boolean
   AND (r->'policies'->0->>'is_default')::boolean AND jsonb_array_length(r->'hours')=2 AND r->'hours'->1->>'closes'='24:00'
   AND r->'closures'->0->>'closed_on'='2026-12-25', r::text;
 ASSERT (SELECT count(*)=1 FROM cmms_audit_logs WHERE company_id=c AND action='sla_config' AND actor_user_id=actor);
 ASSERT (SELECT response_due_at=sla_started_at+interval '1 hour' FROM cmms_work_orders WHERE id=wo), 'a running work order keeps its rule';
 r:=cmms_rpc_create_work_order(c,'new rule','P2',site,p_actor_user_id=>actor);
 ASSERT (SELECT sla_calendar='24x7' AND response_due_at=sla_started_at+interval '30 minutes' AND restoration_due_at=sla_started_at+interval '5 hours'
           FROM cmms_work_orders WHERE id=(r->>'work_order_id')::uuid), 'new work orders use the saved rule';
 r:=cmms_rpc_save_sla_config(c,NULL,'[]',NULL,actor);
 ASSERT r->'hours'='[]' AND jsonb_array_length(r->'closures')=1 AND (r->'policies'->1->>'response_minutes')::int=30, 'a part left out is not touched';
 BEGIN
  PERFORM cmms_rpc_save_sla_config(c,NULL,'[{"weekday":2,"opens":"08:00","closes":"16:00"},{"weekday":2,"opens":"09:00","closes":"10:00"}]');
  RAISE EXCEPTION 'a weekday was saved twice';
 EXCEPTION WHEN SQLSTATE 'CMVL0' THEN NULL; END;
 BEGIN
  PERFORM cmms_rpc_save_sla_config(c,'[{"priority":"P1","response_minutes":500,"restoration_minutes":240,"calendar":"24x7"}]');
  RAISE EXCEPTION 'response longer than restoration was saved';
 EXCEPTION WHEN SQLSTATE 'CMVL0' THEN NULL; END;
 BEGIN
  PERFORM cmms_rpc_save_sla_config(c,NULL,NULL,'[{"closed_on":"2026-02-30"}]');
  RAISE EXCEPTION 'an impossible date was saved';
 EXCEPTION WHEN SQLSTATE 'CMVL0' THEN NULL; END;
 -- Bad input is always CMVL0, never a cast error; a missing target never switches a clock off.
 FOR r IN SELECT * FROM jsonb_array_elements('[
   {"p":[{"priority":"P1","response_minutes":null,"restoration_minutes":240,"calendar":"24x7"}]},
   {"p":[{"priority":"P1","calendar":"24x7"}]},
   {"p":[{"priority":"P1","response_minutes":"abc","restoration_minutes":240,"calendar":"24x7"}]},
   {"p":[{"priority":"P1","response_minutes":15.5,"restoration_minutes":240,"calendar":"24x7"}]},
   {"p":[{"priority":"P1","response_minutes":0,"restoration_minutes":240,"calendar":"24x7"}]},
   {"p":[{"priority":"P1","response_minutes":15,"restoration_minutes":9999999,"calendar":"24x7"}]},
   {"p":[{"priority":"P9","response_minutes":15,"restoration_minutes":240,"calendar":"24x7"}]},
   {"p":[{"priority":"P1","response_minutes":15,"restoration_minutes":240,"calendar":"always"}]},
   {"p":{"priority":"P1"}}, {"p":["P1"]},
   {"h":[{"weekday":0,"opens":"25:00","closes":"26:00"}]},
   {"h":[{"weekday":0,"opens":"abc","closes":"16:00"}]},
   {"h":[{"weekday":0,"opens":"16:00","closes":"08:00"}]},
   {"h":[{"weekday":0,"opens":"08:00","closes":"08:00"}]},
   {"h":[{"weekday":7,"opens":"08:00","closes":"16:00"}]},
   {"h":[{"weekday":"x","opens":"08:00","closes":"16:00"}]},
   {"h":[{"opens":"08:00","closes":"16:00"}]}, {"h":"08:00"}, {"h":[1]},
   {"x":[{"closed_on":"tomorrow"}]}, {"x":[{}]}, {"x":{}}, {"x":["2026-12-25"]}
 ]'::jsonb) AS t(r) LOOP
  BEGIN
   PERFORM cmms_rpc_save_sla_config(c,r->'p',r->'h',r->'x');
   RAISE EXCEPTION 'bad settings were saved: %', r;
  EXCEPTION WHEN SQLSTATE 'CMVL0' THEN NULL; END;
 END LOOP;
 ASSERT (cmms_sla_config(c)->'policies'->1->>'response_minutes')::int=30 AND jsonb_array_length(cmms_sla_config(c)->'closures')=1, 'a refused save changes nothing';
 ASSERT (SELECT max_live_jobs=5 AND assignment_reminder_cooldown_minutes=15 AND sla_warning_percent=75 FROM cmms_settings WHERE company_id=c);
 INSERT INTO cmms_trades(company_id,name) VALUES(c,'General');
 ASSERT (SELECT NOT is_general FROM cmms_trades WHERE company_id=c), 'a trade is specific unless flagged';

 -- ---- 17. A work order from before this migration is left without an SLA.
 SET LOCAL session_replication_role=replica;
 wo:=gen_random_uuid();
 INSERT INTO cmms_work_orders(id,company_id,wo_no,title,origin,location_id,site_id,priority,status)
   VALUES(wo,c,900001,'old','manual',site,site,'P1','open');
 INSERT INTO cmms_wo_cycles(company_id,work_order_id,cycle_no) VALUES(c,wo,1);
 SET LOCAL session_replication_role=origin;
 UPDATE cmms_work_orders SET title='old, edited' WHERE id=wo;
 SELECT * INTO w FROM cmms_work_orders WHERE id=wo;
 ASSERT w.sla_started_at IS NULL AND w.response_due_at IS NULL AND w.response_breached IS NULL, 'no SLA after the fact';
 PERFORM cmms_rpc_transition_wo(c,wo,'put_on_hold',w.version,NULL,jsonb_build_object('hold_reason_id',pause_free),actor);
 PERFORM cmms_rpc_transition_wo(c,wo,'resume',w.version+1,NULL,'{}',actor);
 PERFORM cmms_sla_sweep(now()+interval '30 days');
 ASSERT (SELECT sla_paused_at IS NULL AND response_breached IS NULL AND NOT original_sla_breached FROM cmms_work_orders WHERE id=wo);
 ASSERT (SELECT count(*)=0 FROM cmms_events WHERE work_order_id=wo);

 -- ---- 18. Who may touch what.
 GRANT ALL ON cmms_work_orders, cmms_counters, cmms_locations, cmms_assets TO service_role;
 SET LOCAL ROLE authenticated;
 BEGIN PERFORM 1 FROM cmms_events LIMIT 1; RAISE EXCEPTION 'a signed-in user read events'; EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 BEGIN PERFORM 1 FROM cmms_sla_policies LIMIT 1; RAISE EXCEPTION 'a signed-in user read the rules'; EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 BEGIN PERFORM cmms_sla_sweep(); RAISE EXCEPTION 'a signed-in user ran the sweep'; EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 BEGIN PERFORM cmms_rpc_undo_assignment(c,wo,asg,actor); RAISE EXCEPTION 'a signed-in user called undo'; EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 BEGIN PERFORM cmms_sla_config(c); RAISE EXCEPTION 'a signed-in user read the settings'; EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 RESET ROLE;
 SET LOCAL ROLE service_role;
 PERFORM 1 FROM cmms_events LIMIT 1;
 PERFORM cmms_sla_config(c);
 ASSERT (cmms_sla_sweep()->>'checked') IS NOT NULL;
 BEGIN INSERT INTO cmms_events(company_id,event_type) VALUES(c,'sla.started'); RAISE EXCEPTION 'an event was written directly'; EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 BEGIN UPDATE cmms_events SET cancelled_at=now() WHERE company_id=c; RAISE EXCEPTION 'an event was changed directly'; EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 BEGIN INSERT INTO cmms_sla_policies(company_id,priority) VALUES(c,'P4'); RAISE EXCEPTION 'a rule was written directly'; EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 BEGIN PERFORM cmms__emit(c,'sla.started',NULL,NULL,NULL,NULL); RAISE EXCEPTION 'an internal helper was called'; EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 -- A direct write by the API still runs the engine and records its events.
 wo:=gen_random_uuid();
 INSERT INTO cmms_work_orders(id,company_id,title,origin,location_id,priority) VALUES(wo,c,'direct','manual',site,'P4');
 RESET ROLE;
 SELECT * INTO w FROM cmms_work_orders WHERE id=wo;
 ASSERT w.sla_started_at=w.created_at AND w.response_due_at=w.created_at+interval '8 hours' AND w.restoration_due_at=w.created_at+interval '72 hours', 'direct insert starts the SLA';
 ASSERT (SELECT count(*)=1 FROM cmms_events WHERE work_order_id=wo AND event_type='sla.started');
END $$;
ROLLBACK;
