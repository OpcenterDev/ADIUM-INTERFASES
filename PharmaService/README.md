# PharmaTest API

API Node.js para cargar transferencias en la cola XSI de Opcenter Execution Pharma. El script de integración hacia XFP/Live se ejecuta manualmente después de verificar la transferencia.

> La API no crea directamente una orden de fabricación en Live. Inserta una transferencia en XSI; el script estándar de Opcenter debe ejecutarse manualmente tras la verificación en XSI. El resultado final debe verificarse en XSI y Live.

## Arquitectura

```text
Cliente OAuth
  │ POST /oauth/token
  ▼
PharmaTest API ──► XSI (importtransfers/importentities/importvalues)
  │                         │
  │                         ▼
  │                 Script XSI2XFP_*
  │                         │
  └────────────────────────► Live/XFP
```

Para una WO, el recorrido es:

```text
POST /api/imports (trtype=WO)
  → XSI: transferencia y entidades READY
  → Verificación en consola XSI
  → Ejecución encolada de XSI2XFP_WO
  → Live: xfp_ofentete
```

## Requisitos

- Node.js 24 o superior.
- Acceso PostgreSQL ya existente a la base Opcenter.
- Servicios de script de Opcenter activos para procesar las ejecuciones encoladas.
- Windows: NSSM para ejecutar la API como servicio (ya configurado como `PharmaTest`).

## Instalación y configuración

1. Instalar dependencias:

   ```powershell
   npm install
   ```

2. Copiar `.env.example` como `.env` y definir sus valores.

3. Generar tres secretos independientes:

   ```powershell
   node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"
   ```

4. Configurar `.env`:

   ```env
   NODE_ENV=production
   PORT=3000

   PGHOST=SERVIDOR_POSTGRES
   PGPORT=5432
   PGDATABASE=opcenterexph
   PGUSER=USUARIO_POSTGRES
   PGPASSWORD=<REEMPLAZAR>

   JWT_ACCESS_SECRET=<REEMPLAZAR>
   JWT_REFRESH_SECRET=<REEMPLAZAR>
   OAUTH_CLIENT_ID=cliente-integracion
   OAUTH_CLIENT_SECRET=<REEMPLAZAR>
   JWT_ISSUER=pharmatest-api
   JWT_AUDIENCE=pharmatest-clients

   # Lista separada por comas; admite IPv4 y CIDR IPv4.
   IP_WHITELIST=127.0.0.1,::1,192.168.122.0/24

   # HTTP local o HTTPS mediante proxy TLS.
   REQUIRE_HTTPS=false
   TRUST_PROXY=false
   ```

No versionar `.env`, tokens, contraseñas ni claves privadas.

## Autenticación OAuth técnica

Esta implementación es para integración de sistema a sistema. No administra usuarios humanos ni reemplaza un proveedor de identidad corporativo.

### Credenciales que se entregan al cliente

Entregar únicamente:

- URL base de la API.
- `OAUTH_CLIENT_ID`.
- `OAUTH_CLIENT_SECRET`.

Nunca entregar `PGPASSWORD`, `JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET` ni `.env`.

### Obtener tokens

```http
POST /oauth/token
Content-Type: application/json
```

```json
{
  "grant_type": "client_credentials",
  "client_id": "cliente-integracion",
  "client_secret": "<OAUTH_CLIENT_SECRET>"
}
```

Respuesta:

```json
{
  "access_token": "eyJ...",
  "token_type": "Bearer",
  "expires_in": 900,
  "refresh_token": "eyJ..."
}
```

### Access token

El `access_token` dura **15 minutos**. Usarlo solo como header `Authorization` para llamar a recursos protegidos:

```http
Authorization: Bearer <access_token>
```

No debe enviarse en query strings, URL, logs ni capturas de pantalla.

Ejemplo PowerShell:

```powershell
$tokenResponse = Invoke-RestMethod -Method Post `
  -Uri 'http://SERVIDOR:3000/oauth/token' `
  -ContentType 'application/json' `
  -Body (@{
    grant_type = 'client_credentials'
    client_id = 'cliente-integracion'
    client_secret = $env:PHARMATEST_CLIENT_SECRET
  } | ConvertTo-Json)

$headers = @{ Authorization = "Bearer $($tokenResponse.access_token)" }
```

### Refresh token y rotación

El `refresh_token` dura 7 días y solo sirve para obtener un par de tokens nuevo:

```http
POST /oauth/token
Content-Type: application/json
```

```json
{
  "grant_type": "refresh_token",
  "refresh_token": "<refresh_token_actual>"
}
```

Cada refresh devuelve un refresh nuevo. El anterior queda invalidado de inmediato; guardar el nuevo de forma atómica antes de descartar el anterior.

Limitación deliberada: no se persiste estado OAuth en PostgreSQL. La protección contra reuso vive en memoria y cada reinicio de Node invalida todos los access y refresh tokens emitidos previamente. Después de reiniciar, el cliente debe pedir tokens otra vez con `client_id` y `client_secret`.

## Crear una transferencia

```http
POST /api/imports
Authorization: Bearer <access_token>
Content-Type: application/json
```

Ejemplo de WO:

```json
{
  "trtype": "WO",
  "description": "WO creada por integración",
  "entities": [
    {
      "entitytype": "WO_H_CREATE_MODIFY",
      "values": [
        { "valuename": "WOH_NUMBER", "filler": "OT008" },
        { "valuename": "WOH_PRODUCTCODE", "filler": "ITEM1" },
        { "valuename": "WOH_BATCHCODE", "filler": "BATCH16" },
        { "valuename": "WOH_LAUNCHEDQUANTITY", "filler": "20" },
        { "valuename": "WOH_REFERENCECODE", "filler": "P6" },
        { "valuename": "WOH_UNIT", "filler": "kg" },
        { "valuename": "CODIGO_FO", "filler": "FO001" },
        { "valuename": "WOH_GPAODATE", "filler": "20260927103729" },
        { "valuename": "WOH_XFIELD_00", "filler": "WOH_XFIELD_00" },
        { "valuename": "WOH_XFIELD_01", "filler": "WOH_XFIELD_01" },
        { "valuename": "WOH_XFIELD_02", "filler": "WOH_XFIELD_02" },
        { "valuename": "WOH_XFIELD_03", "filler": "WOH_XFIELD_03" }
      ]
    },
    {
      "entitytype": "WO_C_CREATE_MODIFY",
      "values": [
        { "valuename": "WOC_NUMBER", "filler": "OT008" },
        { "valuename": "WOC_COMMENT", "filler": "Comentario creado por import XSI" },
        { "valuename": "WOC_COMMENTNUMBER", "filler": "1" }
      ]
    }
  ],
}
```

Restricción específica: `WOH_NUMBER` tiene un máximo de 10 caracteres en Pharma.

Respuesta esperada:

```json
{
  "transferid": "47",
  "trtype": "WO",
  "entities": [
    { "id": "47", "entitytype": "WO_H_CREATE_MODIFY", "status": "READY", "filler": null },
    { "id": "48", "entitytype": "WO_C_CREATE_MODIFY", "status": "READY", "filler": "47" }
  ],
  "scriptExecution": { "id": "...", "scriptcode": "XSI2XFP_WO", "status": "R" }
}
```

La API crea la transferencia en `READY` y encola el script correspondiente. Antes de
manualmente la importación de órdenes, verificar la transferencia y sus dos entidades
en la consola XSI. Para una WO de alta o modificación, `WO_C_CREATE_MODIFY` recibe
automáticamente en `filler` el id generado para `WO_H_CREATE_MODIFY`.

## Cancelar una OT

El endpoint específico de cancelación crea una transferencia `WO` con una entidad
`WO_H_CANCEL` y encola el mismo script `XSI2XFP_WO` utilizado para altas y
modificaciones:

```http
POST /api/work-orders/cancel
Authorization: Bearer <access_token>
Content-Type: application/json
```

Ejemplo:

```json
{
  "workOrderNumber": "OT047",
  "workOrderIndex": "0",
  "description": "PRUEBA - Cancelacion de WO - OT047"
}
```

`workOrderIndex` es opcional y, si se omite, toma el valor `"0"`. La respuesta
incluye el `transferid`, la entidad creada y `scriptExecution` con
`scriptcode: "XSI2XFP_WO"`.

## Acuse y notificaciones de OT

Los POST `/api/imports` y `/api/work-orders/cancel` responden siempre `200 OK`
como acuse de recepción. Para creación, el `messageID` se toma del valor
`MESSAGE_ID` de cada entidad y la OT del valor final `WOH_NUMBER`.

La URL se configura en `.env` mediante `NOTIFICATION_SERVICE_URL`. La
autenticación es opcional mediante `NOTIFICATION_SERVICE_AUTH`; si queda vacía,
la notificación se envía sin autenticación.

Cuando Pharma acepta la OT, el campo `status` de la notificación es `pending`.
Los errores se notifican con los códigos definidos para CREATE y CANCEL.

## Flujos soportados

| `trtype` | Script solicitado | Entidades válidas |
|---|---|---|
| `ITEM` | `XSI2XFP_ITEM` | `ITEM_CREATE_MODIFY`, `ITEM_CREATE_MODIFY_VALIDATE` |
| `PERSON` | `XSI2XFP_PERSON` | `PERSON_CREATE_MODIFY` |
| `LOT` | `XSI2XFP_LOT` | `LOT_CREATE_MODIFY` |
| `CONT` | `XSI2XFP_CONTAINER` | `CONT_CREATE_MODIFY` |
| `WO` | `XSI2XFP_WO` | `WO_H_CREATE_MODIFY`, `WO_H_CANCEL`, `WO_L_CREATE_MODIFY`, `WO_O_CREATE_MODIFY`, `WO_P_CREATE_MODIFY`, `WO_W_CREATE_MODIFY`, `WO_X_CREATE_MODIFY`, `WO_C_CREATE_MODIFY` |
| `RECEIPT` | `XSI2XFP_RECEIPT` | `RECEIPT_CREATE_MODIFY` |
| `RSPHRASES` | `XSI2XFP_RSPHRASES` | `RSPHRASES_CREATE_MODIFY` |
| `FORMULA` | `XSI2XFP_FORMULA` | `FORMULA_H_CREATE_MODIFY`, `FORMULA_L_CREATE_MODIFY` |

`TRANSAC` (XFP → XSI) y `ERROR` (XFP → XFP) se rechazan: no consumen un payload insertado por esta API.

## Estados y diagnóstico Opcenter

1. La API inserta entidades con `READY`.
2. El script XSI las procesa: normalmente `WORKING` → `END`.
3. Si falla, puede terminar en `RETRY`, `ERROR` o `CANCEL`.
4. Para WO, validar además la existencia en `live1234.xfp_ofentete`.

No reenviar una solicitud por error sin revisar XSI: podrías duplicar una transferencia. Para errores de validación de Pharma, corregir el payload y crear una transferencia nueva controlada.

## Seguridad aplicada

- JWT HS512 con `issuer`, `audience`, `jti`, scope y vida limitada.
- Refresh token de uso único con rotación.
- Comparación de secretos resistente a timing attacks.
- Whitelist de IP previa a rutas de aplicación.
- Rate limit: 100 solicitudes generales/15 min, 10 auth/15 min, 30 importaciones/15 min.
- Payload JSON limitado a 64 KB.
- `helmet`, `Cache-Control: no-store`, `x-powered-by` desactivado y errores sanitizados.
- Timeouts: request 30 s, headers 15 s, keep-alive 5 s.

Para producción, terminar TLS en IIS/nginx/Traefik y definir:

```env
REQUIRE_HTTPS=true
TRUST_PROXY=true
```

Activar `TRUST_PROXY` únicamente si el proxy inverso es de confianza y elimina/reescribe headers enviados por clientes externos.

## Operación como servicio Windows

El servicio NSSM se llama `PharmaTest` y ejecuta la copia ubicada en:

```text
C:\Program Files\Siemens\SimaticIT\Unified\CustomServices\PharmaTest
```

Comandos:

```powershell
Get-Service PharmaTest
Restart-Service PharmaTest
Stop-Service PharmaTest
Start-Service PharmaTest
```

Logs:

```text
C:\Program Files\Siemens\SimaticIT\Unified\CustomServices\PharmaTest\logs\stdout.log
C:\Program Files\Siemens\SimaticIT\Unified\CustomServices\PharmaTest\logs\stderr.log
```

Tras cambiar código, dependencias o `.env` en la carpeta del servicio, ejecutar `Restart-Service PharmaTest`. Un restart invalida todos los tokens vigentes.

## Verificación y health check

```powershell
npm run check
Invoke-WebRequest http://127.0.0.1:3000/health
```

La respuesta esperada es:

```json
{ "status": "ok" }
```
