CREATE OR REPLACE FUNCTION live1166.notify_qad_if2()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    occurred_at timestamptz := clock_timestamp();
BEGIN
    PERFORM pg_notify('qad_if2_estado',json_build_object(
        'interface','INTERFAZ-2',
        'eventId',md5(concat_ws('|',txid_current(),pg_backend_pid(),NEW.numof,OLD.etat,NEW.etat,occurred_at)),
        'OT',btrim(NEW.numof),
        'qadWorkOrderNumber',nullif(btrim(NEW.xfield_00),''),
        'previousState',btrim(OLD.etat),
        'state',btrim(NEW.etat),
        'datetime',occurred_at
    )::text);
    RETURN NEW;
END;
$$;

SELECT t.tgname, t.tgenabled,
       position('NEW.xfield_00' in pg_get_functiondef(t.tgfoid)) > 0 AS incluye_ot_qad
FROM pg_trigger t
WHERE t.tgrelid='live1166.xfp_ofentete'::regclass
  AND t.tgname='tr_qad_ot_estado_if2';
