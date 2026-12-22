# Interfaz 3 · Materiales

Desplegar los tres servicios juntos, conservando la estructura del repositorio y el módulo compartido material-buffer.cjs en la raíz. Iniciar QADBuffer antes que PharmaService y PharmaMonitoring. Usar una instancia de cada servicio por ambiente. No compartir el buffer entre ambientes.

## Configuración

Definir OPCENTER_LIVE_SCHEMA y OPCENTER_XSI_SCHEMA en los .env de PharmaService y PharmaMonitoring. Verificar que ambos usen la misma base y esquemas. NOTIFICATION_SERVICE_URL y QAD_BUFFER_URL deben apuntar al mismo QADBuffer, con la ruta de revisiones actual. Los clientes usan la ruta hermana /materials con JWT de servicio.

Validar en DEV antes de habilitar tráfico real las siguientes convenciones provisionales.

- PharmaMonitoring usa MATERIAL_XSI_SUCCESS_STATUSES, lista separada por comas con valor inicial COMPLETED. Reemplazar por los estados terminales reales de importentities. READY, RETRY y ERROR nunca confirman éxito. Si XSI elimina la entidad al procesar, se requiere otra evidencia de éxito.
- PharmaService usa MATERIAL_OBSOLETE_SCRIPT para bajas. El valor inicial es XSI2XFP_ITEM, igual que en altas.
- Confirmar los códigos con el diccionario de QAD. 2210/2211/2212 indican alta, actualización y baja. 2510 indica obsoleto, incluso para baja repetida. 2511 indica inexistente para baja, 2512 unidad inválida y 2513 estado inesperado. 2514/2515/2516 identifican errores de alta, actualización y baja. 2517 indica falla técnica y 3000 vencimiento.

## Operación

POST /api/materials usa el mismo Bearer de Órdenes. Ver ejemplos-materiales. Límite de entrada de 64 KB. Un lote contiene una operación. Cada material requiere un MESSAGE_ID y los 12 campos variables para ITEM o solamente ITEM_ITEMCODE para ITEM_OBSOLETE. Usar números JSON y SI/NO en mayúsculas.

Un lote interpretable recibe HTTP 201 con results individuales. Los rechazados se excluyen del buffer y del SOAP. Si no se puede confirmar la persistencia se responde 503. Los aceptados quedan en TemporaryItems.xml, separado de Órdenes. Solo se deduplican los MESSAGE_ID presentes en el buffer. Evitar repetir solicitudes ya finalizadas.

PharmaService procesa la cola cada cinco segundos. Para ITEM crea si no existe, actualiza en V y bloquea los demás estados. Para ITEM_OBSOLETE requiere existencia y estado informado distinto de S. Usa unit-equivalences.xml. Cada transferencia conserva el UUID del trabajo en la descripción para recuperar un commit después de un fallo de comunicación. Se realizan hasta cinco intentos técnicos.

PharmaMonitoring verifica transferid y entityid, además de V para alta o modificación y S para baja. Usa PENDING_TIMEOUT_MS y MONITOR_INTERVAL_MS. Ante ERROR informa la operación fallida. RETRY espera hasta el vencimiento. Los resultados se entregan mediante ebr_resp con MESSAGE_ID. Después de cinco envíos fallidos el registro queda en el XML para revisión manual. Si falla el borrado tras una entrega, QAD puede recibir una repetición.

## Verificación local

Ejecutar node pruebas.cjs y node --test materiales.test.cjs. Las pruebas usan SQL y SOAP simulados. Validar en DEV una creación, una actualización sin cambio de estado, una baja y un error XSI antes del pase a producción.
