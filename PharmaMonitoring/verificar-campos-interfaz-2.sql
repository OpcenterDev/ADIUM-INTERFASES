-- Solo lectura. Confirmar numero original, secuencia y estado.
SELECT btrim(xfield_00) AS ot_qad,btrim(numof) AS ot_ebr,btrim(etat) AS estado
FROM live1166.xfp_ofentete WHERE btrim(numof)='OT181680A1';

SELECT pg_get_functiondef('live1166.notificar_estado_ot()'::regprocedure)
UNION ALL
SELECT pg_get_functiondef('live1166.notify_qad_work_order_state_lfe()'::regprocedure);

SELECT tgname,tgenabled,pg_get_triggerdef(oid)
FROM pg_trigger WHERE tgrelid='live1166.xfp_ofentete'::regclass
AND NOT tgisinternal AND tgname LIKE 'tr_qad_ot_estado%';
