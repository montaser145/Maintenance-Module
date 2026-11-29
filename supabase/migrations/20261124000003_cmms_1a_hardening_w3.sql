BEGIN;

CREATE OR REPLACE FUNCTION public.cmms_assets_under(c uuid, root uuid)
RETURNS SETOF public.cmms_assets LANGUAGE sql STABLE SECURITY INVOKER SET search_path=public AS $$
  WITH RECURSIVE tree(id) AS (
    SELECT id FROM cmms_locations WHERE company_id=c AND id=root
    UNION
    SELECT l.id FROM cmms_locations l JOIN tree t ON t.id=l.parent_id WHERE l.company_id=c
  )
  SELECT a.* FROM cmms_assets a JOIN tree t ON t.id=a.location_id WHERE a.company_id=c
$$;

CREATE OR REPLACE FUNCTION public.cmms_create_once(c uuid, actor uuid, emp uuid, k text, kind text, fields jsonb, intent jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path=public AS $$
DECLARE saved jsonb;
BEGIN
  IF kind NOT IN ('cost','request') OR kind IS NULL OR k IS NULL THEN RAISE EXCEPTION 'Invalid creation intent'; END IF;
  saved := cmms__idem_begin(c,k,kind||'_create',actor,intent);
  IF saved IS NOT NULL THEN RETURN saved; END IF;
  saved := cmms_registry_write(c,actor,emp,CASE kind WHEN 'cost' THEN 'cmms_wo_costs' ELSE 'cmms_requests' END,NULL,fields,NULL,CASE kind WHEN 'cost' THEN 'cost_'||(fields->>'stage') ELSE 'created' END);
  RETURN cmms__idem_finish(c,k,saved);
END $$;

REVOKE ALL ON FUNCTION public.cmms_assets_under(uuid,uuid), public.cmms_create_once(uuid,uuid,uuid,text,text,jsonb,jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cmms_assets_under(uuid,uuid), public.cmms_create_once(uuid,uuid,uuid,text,text,jsonb,jsonb) TO service_role;
NOTIFY pgrst,'reload schema';
COMMIT;
