-- Copied from the HR system's maintenance test suite (wave1.sql), adapted to this
-- product's own core tables: a company needs a name and a currency, a person a
-- name, maintenance is switched on by a trigger, and "who is asking" is a real
-- sign-in with a profile (auth.uid() = the setting test.uid) rather than three
-- loose settings.
-- Run on the disposable bootstrap database after both 1A migrations and Wave 1.
-- Roll back all fixtures. Run with ON_ERROR_STOP enabled.
BEGIN;
DO $$
DECLARE
 c uuid:=gen_random_uuid(); a uuid:=gen_random_uuid(); b uuid:=gen_random_uuid();
 asset uuid:=gen_random_uuid(); actor uuid:=gen_random_uuid(); tech uuid:=gen_random_uuid(); tech_user uuid:=gen_random_uuid();
 wo uuid; tpl uuid:=gen_random_uuid(); list uuid; q uuid:=gen_random_uuid(); key text:=gen_random_uuid()::text;
 item jsonb; provenance jsonb; reply jsonb; req uuid; v int; result jsonb;
 evidence text:=c::text||'/public/'||gen_random_uuid()::text;
 orphan text:=c::text||'/public/'||gen_random_uuid()::text;
BEGIN
 INSERT INTO companies(id,name,currency) VALUES(c,'Northwind Logistics','USD');
 ASSERT cmms_enabled_for(c), 'maintenance is on for a new company';
 INSERT INTO employees(id,company_id,status,first_name,last_name) VALUES(tech,c,'active','Samer','Najjar');
 INSERT INTO auth.users(id,email) VALUES(tech_user,'samer@example.com');
 INSERT INTO profiles(id,company_id,employee_id,role) VALUES(tech_user,c,tech,'employee');
 INSERT INTO cmms_locations(id,company_id,level,name) VALUES(a,c,'building','West'),(b,c,'building','East');
 INSERT INTO cmms_assets(id,company_id,name,asset_tag,location_id) VALUES(asset,c,'Unit','U1',a);
 INSERT INTO cmms_staff(company_id,employee_id,roles,scope_site_ids) VALUES(c,tech,ARRAY['cmms_admin'],ARRAY[b]);
 BEGIN
  PERFORM cmms_registry_write(c,actor,tech,'cmms_staff',(SELECT id FROM cmms_staff WHERE employee_id=tech),'{"scope_site_ids":[]}',NULL,'updated');
  RAISE EXCEPTION 'Delegation ceiling failed';
 EXCEPTION WHEN SQLSTATE 'CMFR0' THEN NULL; END;
 BEGIN
  PERFORM cmms_rpc_create_work_order(c,'wrong','P1',b,asset,p_site_id=>b);
  RAISE EXCEPTION 'Asset/location mismatch accepted';
 EXCEPTION WHEN SQLSTATE 'CMVL0' THEN NULL; END;
 result:=cmms_rpc_create_work_order(c,'repair','P1',NULL,asset,p_actor_user_id=>actor,p_idempotency_key=>key,p_site_id=>a);
 wo:=(result->>'work_order_id')::uuid;
 ASSERT (cmms_rpc_create_work_order(c,'repair','P1',NULL,asset,p_actor_user_id=>actor,p_idempotency_key=>key,p_site_id=>a)->>'replayed')::boolean;
 BEGIN
  PERFORM cmms_rpc_create_work_order(c,'changed','P1',NULL,asset,p_actor_user_id=>actor,p_idempotency_key=>key,p_site_id=>a);
  RAISE EXCEPTION 'Changed payload replayed';
 EXCEPTION WHEN SQLSTATE 'CMIK0' THEN NULL; END;
 INSERT INTO cmms_checklist_templates(id,company_id,name,items) VALUES(tpl,c,'inspection','[{"id":"seal","label":"Seal","required":true}]');
 SELECT version INTO v FROM cmms_work_orders WHERE id=wo;
 result:=cmms_change_checklist(c,wo,actor,tech,jsonb_build_object('expected_version',v,'template_id',tpl));
 list:=(result->>'id')::uuid;
 item:=jsonb_build_object('checklist_id',list,'item_id','seal');
 result:=cmms_change_checklist(c,wo,actor,tech,item||jsonb_build_object('expected_version',v+1,'done',true));
 provenance:=result->'items'->0;
 result:=cmms_change_checklist(c,wo,actor,NULL,item||jsonb_build_object('expected_version',v+2,'note','ok'));
 ASSERT (result->'items'->0)-'note'=provenance-'note';
 result:=cmms_change_checklist(c,wo,actor,NULL,item||jsonb_build_object('expected_version',v+3,'note',NULL));
 ASSERT result->'items'->0->>'note' IS NULL;
 ASSERT (SELECT count(*)=1 FROM cmms_audit_logs WHERE entity_id=list AND action='item_done');
 BEGIN
  PERFORM cmms_change_checklist(c,wo,actor,tech,item||jsonb_build_object('expected_version',v+1,'done',false));
  RAISE EXCEPTION 'Stale edit accepted';
 EXCEPTION WHEN SQLSTATE 'CMST0' THEN NULL; END;
 INSERT INTO cmms_qr_codes(id,company_id,asset_id) VALUES(q,c,asset);
 INSERT INTO cmms_staged_uploads(storage_path,company_id,created_at) VALUES(evidence,c,now()-interval '2 days'),(orphan,c,now()-interval '2 days');
 key:=gen_random_uuid()::text;
 reply:=cmms_public_submit(c,q,key,'{"severity":"high"}',jsonb_build_object('location_id',a,'asset_id',asset),
   jsonb_build_array(jsonb_build_object('path',evidence,'kind','photo','mime','image/jpeg','size',100)));
 ASSERT cmms_public_replay(c,q,key,'{"severity":"high"}')=reply;
 ASSERT (SELECT array_agg(storage_path)=ARRAY[orphan] FROM cmms_claim_cleanup());
 SELECT id INTO req FROM cmms_requests WHERE tracking_token=reply->>'tracking_token';
 BEGIN
  PERFORM cmms_public_submit(c,q,gen_random_uuid()::text,'{"severity":"high"}',jsonb_build_object('location_id',a),
   jsonb_build_array(jsonb_build_object('path',orphan,'kind','photo','mime','image/jpeg','size',100)));
  RAISE EXCEPTION 'Cleanup claim failed';
 EXCEPTION WHEN SQLSTATE 'CMVL0' THEN NULL; END;
 ASSERT (SELECT count(*)=1 FROM cmms_requests WHERE company_id=c);
 ASSERT (SELECT count(*)=1 FROM cmms_audit_logs WHERE company_id=c AND action='created_from_qr');
 BEGIN
  PERFORM cmms_rpc_convert_request(c,req,1,jsonb_build_array(jsonb_build_object('title','wrong','priority','P2','asset_id',asset,'site_id',b)));
  RAISE EXCEPTION 'Mismatched conversion accepted';
 EXCEPTION WHEN SQLSTATE 'CMVL0' THEN NULL; END;
 PERFORM cmms_registry_write(c,actor,NULL,'cmms_locations',NULL,'{"level":"building","name":"Registry"}',NULL,'created');
 BEGIN
  PERFORM cmms_registry_write(c,actor,NULL,'cmms_locations',NULL,'{"level":"building","name":"Rollback"}',NULL,repeat('x',61));
  RAISE EXCEPTION 'Invalid audit accepted';
 EXCEPTION WHEN check_violation THEN NULL; END;
 ASSERT NOT EXISTS(SELECT 1 FROM cmms_locations WHERE company_id=c AND name='Rollback');
 INSERT INTO cmms_wo_assignments(company_id,work_order_id,assignment_role,status,employee_id) VALUES(c,wo,'lead','accepted',tech);
 PERFORM cmms_rpc_labor_session(c,wo,'start',tech,p_client_event_id=>'session-event-1');
 BEGIN
  PERFORM cmms_rpc_labor_session(c,gen_random_uuid(),'start',tech,p_client_event_id=>'session-event-1');
  RAISE EXCEPTION 'Session replayed against another order';
 EXCEPTION WHEN SQLSTATE 'CMIK0' THEN NULL; END;
 UPDATE cmms_work_orders SET work_completed_at=now() WHERE id=wo;
 -- Assignment changes may be older than the completion day.
 ALTER TABLE cmms_wo_assignments DISABLE TRIGGER cmms_wo_assignments_updated_at;
 UPDATE cmms_wo_assignments SET updated_at=now()-interval '5 days' WHERE work_order_id=wo;
 ALTER TABLE cmms_wo_assignments ENABLE TRIGGER cmms_wo_assignments_updated_at;
 ASSERT cmms_done_today(c,tech,'Asia/Hebron')=1;
 WITH backlog AS (
   INSERT INTO cmms_work_orders(company_id,title,origin,location_id,status,priority)
   SELECT c,'Backlog '||n,'manual',a,'open','P4' FROM generate_series(1,201) n RETURNING id
 )
 INSERT INTO cmms_wo_assignments(company_id,work_order_id,employee_id,assignment_role,status)
 SELECT c,id,tech,'lead','pending' FROM backlog;
 ASSERT (SELECT count(*)=200 AND bool_or(work_order_id=wo) FROM cmms_field_queue(c,tech));
 UPDATE cmms_assets SET location_id=b WHERE id=asset;
 PERFORM set_config('test.uid',tech_user::text,true);
 SET LOCAL ROLE authenticated;
 ASSERT NOT EXISTS(SELECT 1 FROM cmms_asset_location_history WHERE asset_id=asset AND from_location_id=a);
 ASSERT NOT EXISTS(SELECT 1 FROM cmms_work_orders WHERE id=wo);
 RESET ROLE;
 UPDATE employees SET status='terminated' WHERE id=tech;
 UPDATE profiles SET role='company_admin' WHERE id=tech_user;
 ASSERT cardinality(cmms_my_roles())=0;
 UPDATE profiles SET employee_id=NULL WHERE id=tech_user;
 ASSERT 'cmms_admin'=ANY(cmms_my_roles());
END $$;
ROLLBACK;
