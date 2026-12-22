-- Ejecutar en la base de EBR de DEV, con permiso sobre live1166.xfp_ofentete.
-- QADBuffer filtra las transiciones por QAD_OT_STATE_CODES.
BEGIN;

CREATE OR REPLACE FUNCTION live1166.notify_qad_work_order_state()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
    occurred_at timestamptz := clock_timestamp();
BEGIN
    PERFORM pg_notify(
        'qad_ot_estado',
        json_build_object(
            'eventId', md5(concat_ws('|', txid_current(), pg_backend_pid(),
                                    btrim(NEW.numof), OLD.etat, NEW.etat, occurred_at)),
            'OT', btrim(NEW.numof),
            'previousState', btrim(OLD.etat),
            'state', btrim(NEW.etat),
            'datetime', occurred_at
        )::text
    );
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS tr_qad_ot_estado ON live1166.xfp_ofentete;

CREATE TRIGGER tr_qad_ot_estado
AFTER UPDATE ON live1166.xfp_ofentete
FOR EACH ROW
WHEN (
    btrim(OLD.etat) IS DISTINCT FROM btrim(NEW.etat)
    AND btrim(NEW.etat) IN ('L', 'F', 'E')
)
EXECUTE FUNCTION live1166.notify_qad_work_order_state();

COMMIT;
