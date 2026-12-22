# Interfaz 2 · Cambios de estado de OT

Para DEV ya instalado, actualizar QADBuffer/server.js, reiniciar QADBuffer y ejecutar PharmaMonitoring/actualizar-trigger-if2-S.sql. Cada cambio entre E y S genera otro aviso 3205 con la letra correspondiente.

## Instalación en DEV

1. Ejecutar verificar-campos-interfaz-2.sql y revisar las funciones de ambos triggers existentes antes de instalar. Confirmar que no envíen avisos duplicados.
2. Respaldar los dos server.js y la configuración. Reemplazar QADBuffer/server.js y PharmaMonitoring/server.js. Mantener el XML y los archivos .env propios del cliente. Reiniciar primero QADBuffer.
3. Para la primera instalación, verificar permisos TRIGGER en la tabla, USAGE y CREATE en el esquema y EXECUTE en la función. Ejecutar interfaz-2.sql en DEV solo si tr_qad_ot_estado_if2 aún no existe. El nuevo trigger escucha UPDATE sobre live1166.xfp_ofentete. Usa el canal qad_if2_estado. Conservar los triggers anteriores hasta verificar la migración. No iniciar otro monitor sobre el mismo XML.
4. En PharmaMonitoring configurar OPCENTER_LIVE_SCHEMA=live1166, OPCENTER_XSI_SCHEMA=xsi1166 y QAD_IF2_ENABLED=true. Confirmar que TEMPORARY_REVISION_XML_PATH apunta al XML de QADBuffer. Reiniciar el monitor antes de provocar cambios en DEV. La opción nueva selecciona el canal de interfaz 2 en lugar del canal antiguo del trigger. El sondeo de interfaz 1 permanece activo.
5. Verificar en monitoring.log el SOAP ebr_resp y su respuesta. Para volver al modo anterior configurar QAD_IF2_ENABLED=false, restablecer QAD_OT_STATUS_LISTEN a su valor anterior y reiniciar el monitor. Los eventos de interfaz 2 pendientes permanecen en el XML.

## Contrato

| etat | Código | Significado |
|---|---|---|
| C | 3201 | Creada |
| N | 3202 | Cancelada |
| L | 3203 | Lanzada |
| F | 3204 | En ejecución |
| E, S | 3205 | Cerrada |

Solo se publica un cambio efectivo de etat. Una inserción directa en C no dispara el trigger. El trigger transmite NEW.xfield_00 completo como OT QAD y NEW.numof como secuencia. Si falta xfield_00, el monitor busca una única OT QAD en la misma tabla LIVE por numof. Si falta o es ambigua conserva el aviso pendiente. Revisar los eventos sin resolver para que no demoren los posteriores de esa secuencia.

Ejemplo para C.

    <urn:mensajeid>OT181680</urn:mensajeid>
    <urn:codigomensaje>3201</urn:codigomensaje>
    <urn:mensajedetalle>La Orden OT181680 en la version  OT181680A1 pasó al estado  Creada (C).</urn:mensajedetalle>

Los eventos se guardan por eventId. La interfaz 1 sigue usando su messageID. El envío comparte autenticación, operación SOAP y política de reintentos. PostgreSQL NOTIFY no conserva eventos si el monitor está desconectado. Un fallo antes de persistir el aviso en el buffer requiere conciliación manual.
