# PharmaBuffer

## Instalación y ejecución

```powershell
npm install
npm start
```

El puerto por defecto es `3400`. También se puede cambiar con la variable de entorno `PORT`.

## Instalar como servicio de Windows

Abrí PowerShell como administrador desde esta carpeta y ejecutá:

```powershell
npm run install-service
```

El servicio queda registrado con el nombre `PharmaBuffer`, inicia automáticamente y escucha en el puerto `3400`.

Para quitarlo:

```powershell
npm run uninstall-service
```

## Crear o actualizar

`POST /temporary-revision`

```json
{
  "messageID": "654654654654656",
  "OT": "OT1234",
  "status": "Pending",
  "datetime": "2026-11-25T12:30:00.000Z"
}
```

La combinación `messageID` y `OT` funciona como clave. Si ya existe, el objeto se actualiza; si no, se crea.

## Eliminar

`DELETE /temporary-revision`

```json
{
  "messageID": "654654654654656",
  "OT": "OT1234"
}
```

Devuelve `404` si no existe el objeto.
