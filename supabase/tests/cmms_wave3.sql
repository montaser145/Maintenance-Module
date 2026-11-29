-- Copied from the HR system's maintenance test suite (wave3.sql), adapted to this
-- product's own core tables: a company needs a name and a currency, a person a
-- name, maintenance is switched on by a trigger, and "who is asking" is a real
-- sign-in with a profile (auth.uid() = the setting test.uid) rather than three
-- loose settings.
-- Run after the CMMS migrations on a disposable database. All rows roll back.
BEGIN;
DO $$
DECLARE c uuid:=gen_random_uuid(); root uuid:=gen_random_uuid(); unit uuid:=gen_random_uuid();
 actor uuid:=gen_random_uuid(); job uuid; fields jsonb; saved jsonb; replay jsonb;
BEGIN
 INSERT INTO companies(id,name,currency) VALUES(c,'Northwind Logistics','USD');
 INSERT INTO cmms_locations(id,company_id,name,level) VALUES(root,c,'Shop','building');
 INSERT INTO cmms_assets(id,company_id,name,asset_tag,location_id) VALUES(unit,c,'Filter','FILTER_%1',root);
 ASSERT (SELECT count(*) FROM cmms_assets_under(c,root))=1;
 ASSERT (SELECT count(*) FROM cmms_assets_under(gen_random_uuid(),root))=0;
 job:=(cmms_rpc_create_work_order(c,'Repair','P1',root,unit,p_actor_user_id=>actor)->>'work_order_id')::uuid;
 fields:=jsonb_build_object('company_id',c,'work_order_id',job,'cycle_no',1,'kind','part','description','Filter','quantity',1,'stage','estimated','currency','USD','exchange_rate_snapshot',1,'requested_by',actor);
 saved:=cmms_create_once(c,actor,NULL,'test-part-key','cost',fields,fields);
 replay:=cmms_create_once(c,actor,NULL,'test-part-key','cost',fields,fields);
 ASSERT replay->>'id'=saved->>'id' AND (replay->>'replayed')::boolean;
 ASSERT (SELECT count(*) FROM cmms_wo_costs WHERE work_order_id=job)=1;
 BEGIN
   PERFORM cmms_create_once(c,actor,NULL,'test-part-key','cost',fields,fields||'{"quantity":2}'::jsonb);
   RAISE EXCEPTION 'Changed intent accepted';
 EXCEPTION WHEN SQLSTATE 'CMIK0' THEN NULL; END;
END $$;
ROLLBACK;
