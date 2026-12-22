# Integración QAD y eBR · 17/12/2026

Copia local para validar en DEV. Contiene archivos .env con credenciales. No distribuir la carpeta sin retirarlos. Este documento describe los cambios respecto de los README originales.

## Qué se tomó de cada copia

La base de las cuatro carpetas es Proyectos/ADIUM/integracionQAD-EBR, con sus dependencias, configuración local y archivos auxiliares. Se excluyeron logs, ejecutables de servicios instalados con rutas absolutas y transacciones pendientes. No reemplazar el XML ni el historial de identificadores de una instalación en uso.

* **PharmaService/server.js** combina Actualizacion-E-S con la respuesta del 17/12. Usa XSI2XFP_WO_LOT, base de OT de ocho caracteres y revisión de eBR. Mantiene el lote de QAD. Bloquea modificaciones y cancelaciones en E y S. Valida SKU y unidades. CODIGO_FO es obligatorio para altas (codigoFO por lote). Si falta se devuelve 422. Si no existe para el SKU se informa 2502. Si no tiene estado V se informa 2503. Si hay varias FO en V para el SKU se informa 2508. Los rechazos funcionales se envian por QADBuffer y PharmaMonitoring. No se modifica ninguna FO.
* **Respuestas**. Un lote correcto devuelve HTTP 200 con results por OT. 200 significa Mensaje recibido, sin confirmar el alta. 422 indica campos faltantes o formato incorrecto, sin aviso SOAP. 500 indica fallo interno o falta de confirmacion del buffer. Un lote mal formado devuelve 400. Los resultados funcionales se guardan en QADBuffer y se envian por SOAP, sin codigomensaje en la respuesta HTTP. Se requiere messageID por OT.
* **QADBuffer/server.js** combina Actualizacion-E-S con /work-order-state de interfaz creacion orden/DEV/ADIUM-INTERFASES. Mantiene el vínculo OT y messageID de las altas. Los eventos de estado se guardan aparte en el XML con OT, estado, fecha y eventId, sin exigir messageID ni enviarlos a QAD. Se descartan duplicados por eventId.
* **PharmaMonitoring/server.js** proviene de Actualizacion-E-S. Sigue altas y cancelaciones, registra errores XSI con 2506 y messageID desconocido en QAD con 2507. Hasta cinco reintentos después del intento inicial para fallos recuperables. Conserva los agotados para revisión. El .env apunta al XML de esta copia y a xsi1166, igual que PharmaService. Escucha del trigger desactivada. Los dos SQL heredados son variantes para revisión, no ejecutar ambos.
* **Consola QAD EBR/index.html** conserva el cliente local y agrega el recuento de OT con error aun si el lote devuelve 200. El detalle queda en el JSON. La versión histórica con seguimiento visual XSI no apareció en las carpetas revisadas. El diagnóstico XSI se procesa en el monitor y el buffer.

## Validación

Desde esta carpeta ejecutar node pruebas.cjs con Node 22. Las pruebas aisladas usan respuestas simuladas, XML temporal y los módulos locales. No arrancan servidores ni acceden a PostgreSQL. Las credenciales y direcciones heredadas no se verificaron contra servicios externos.

En DEV verificar un lote mixto, revisión y cancelación en E/S, alta con una sola FO vigente y rechazos por FO, rechazo de XSI, reintentos y respuesta SOAP. Antes de activar eventos de estado confirmar el trigger instalado y el contrato con QAD. No se desplegó ningún cambio.

La interfaz 3 de materiales quedó fuera de esta entrega de OT. En el historial seguían abiertos el procesamiento interno y los campos obligatorios.
