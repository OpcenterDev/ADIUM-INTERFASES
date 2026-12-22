-- Primera instalacion en DEV. Si ya existe el trigger, no se reemplaza.
BEGIN;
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
CREATE TRIGGER tr_qad_ot_estado_if2
AFTER UPDATE ON live1166.xfp_ofentete
FOR EACH ROW WHEN (
    btrim(OLD.etat) IS DISTINCT FROM btrim(NEW.etat)
    AND btrim(NEW.etat) IN ('C','N','L','F','E','S')
    AND nullif(btrim(NEW.numof),'') IS NOT NULL
)
EXECUTE FUNCTION live1166.notify_qad_if2();
COMMIT;
