-- PostgreSQL 14+. Solo cambia el filtro de interfaz 2.
CREATE OR REPLACE TRIGGER tr_qad_ot_estado_if2
AFTER UPDATE ON live1166.xfp_ofentete
FOR EACH ROW WHEN (
    btrim(OLD.etat) IS DISTINCT FROM btrim(NEW.etat)
    AND btrim(NEW.etat) IN ('C','N','L','F','E','S')
    AND nullif(btrim(NEW.numof),'') IS NOT NULL
)
EXECUTE FUNCTION live1166.notify_qad_if2();

SELECT tgname,tgenabled,pg_get_triggerdef(oid) AS definicion
FROM pg_trigger
WHERE tgrelid='live1166.xfp_ofentete'::regclass AND tgname='tr_qad_ot_estado_if2';
