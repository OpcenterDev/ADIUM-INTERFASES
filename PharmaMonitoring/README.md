# PharmaMonitoring

Servicio Node.js que lee `TemporaryRevision.xml`, consulta el estado de la OT en
PostgreSQL y notifica el resultado a QAD mediante SOAP/XML.

## Configuración

Copiar `.env.example` como `.env` y completar las credenciales PostgreSQL, la ruta
del XML, la URL de QAD Simulator y la URL DELETE de QADBuffer.

## Reglas de estado

- `status` distinto de `pending`: se envía directamente ese estado y se elimina la revisión.
- `pending` + `etat = C`: se envía `2201` y se elimina la revisión.
- `pending` + `etat = N`: se envía `5000` y se elimina la revisión.
- `pending` no creada durante 10 minutos: se envía `3000` y se elimina la revisión.

Para cada notificación se ejecuta `auth` y luego `ebr_resp`. El XML de `ebr_resp`
incluye `messageID`, `OT` y `status`.

La revisión solo se elimina después de que QAD Simulator responda correctamente.

## Ejecución

```powershell
npm install
npm start
```

Para instalarlo como servicio de Windows, ejecutar PowerShell como administrador:

```powershell
npm run install-service
```
