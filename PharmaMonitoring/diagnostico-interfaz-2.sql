-- Ejecutar completo en una ventana nueva de DEV, sin transacciones pendientes.
-- Prueba temporal del DDL real. No actualiza ninguna OT.
DO $diagnostico$
DECLARE
  paso text := 'preparacion';
  contexto text;
  detalle text;
  pista text;
  resultado text;
BEGIN
  BEGIN
    PERFORM set_config('lock_timeout','2s',true);
    paso := '1 - CREATE OR REPLACE FUNCTION';
    EXECUTE $funcion$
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
$funcion$;
    paso := '2 - CREATE TRIGGER';
    EXECUTE $trigger$
CREATE TRIGGER tr_qad_ot_estado_if2
AFTER UPDATE ON live1166.xfp_ofentete
FOR EACH ROW WHEN (
    btrim(OLD.etat) IS DISTINCT FROM btrim(NEW.etat)
    AND btrim(NEW.etat) IN ('C','N','L','F','E','S')
    AND nullif(btrim(NEW.numof),'') IS NOT NULL
)
EXECUTE FUNCTION live1166.notify_qad_if2();
$trigger$;
    -- Forzar rollback del bloque interno incluso si el cliente usa autocommit.
    RAISE EXCEPTION USING ERRCODE='ZQ201', MESSAGE='IF2_PRUEBA_OK';
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS contexto = PG_EXCEPTION_CONTEXT,
      detalle = PG_EXCEPTION_DETAIL, pista = PG_EXCEPTION_HINT;
    IF SQLSTATE='ZQ201' AND SQLERRM='IF2_PRUEBA_OK' THEN
      resultado := 'OK - ambas instrucciones funcionaron y se revirtieron';
    ELSE
      resultado := concat_ws(E'\n',paso,SQLSTATE || ' - ' || SQLERRM,
        nullif(detalle,''),nullif(pista,''),contexto);
    END IF;
  END;
  PERFORM set_config('if2.diagnostico',resultado,false);
  RAISE NOTICE '%',resultado;
END;
$diagnostico$;

SELECT current_database() AS base, current_user AS usuario,
       current_setting('server_version') AS version_pg,
       current_setting('if2.diagnostico') AS resultado,
       c.relkind, pg_get_userbyid(c.relowner) AS propietario,
       has_table_privilege(c.oid,'TRIGGER') AS permiso_trigger,
       (SELECT string_agg(tgname::text,', ') FROM pg_trigger
        WHERE tgrelid=c.oid AND NOT tgisinternal) AS triggers_actuales,
       (SELECT string_agg(evtname::text,', ') FROM pg_event_trigger
        WHERE evtenabled <> 'D' AND evtevent LIKE 'ddl_command%') AS eventos_ddl
FROM pg_class c WHERE c.oid='live1166.xfp_ofentete'::regclass;
