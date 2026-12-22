require("dotenv").config({ path: require("node:path").join(__dirname, ".env") });

const express = require("express");
const jwt = require("jsonwebtoken");
const fs = require("fs");
const path = require("path");
const { Pool } = require("pg");
const { TokenService, configureSecurity } = require("./security");
const { configuredUrl, createServer, fetchWithTls } = require("./tls");

if (!process.env.PGPASSWORD) {
  throw new Error("Falta PGPASSWORD en el entorno");
}

const app = express();
const tokenService = new TokenService();
const limits = configureSecurity(app);
app.use(express.json({ limit: "64kb", strict: true, type: "application/json" }));
const UNIT_EQUIVALENCES_FILE = path.join(__dirname, "unit-equivalences.xml");

const pool = new Pool({
  host: process.env.PGHOST,
  port: Number(process.env.PGPORT || 5432),
  database: process.env.PGDATABASE,
  user: process.env.PGUSER,
  password: process.env.PGPASSWORD,

  // Equivalente práctico a exigir TLS sin verificar el certificado.
  // Si disponés de la CA del servidor, configurá `ca` y verificá el certificado.
  ssl: process.env.PGSSLMODE === "disable" ? false : { rejectUnauthorized: false },
});

function sqlIdentifier(name, value) {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(value || '')) {
    throw new Error(`${name} debe ser un identificador SQL válido`);
  }
  return `"${value}"`;
}

const LIVE_SCHEMA = sqlIdentifier(
  "OPCENTER_LIVE_SCHEMA",
  process.env.OPCENTER_LIVE_SCHEMA || "live1234",
);
const XSI_SCHEMA = sqlIdentifier(
  "OPCENTER_XSI_SCHEMA",
  process.env.OPCENTER_XSI_SCHEMA || "xsi1234",
);

const opcenterSchemas = {
  liveSchema: LIVE_SCHEMA.slice(1, -1),
  xsiSchema: XSI_SCHEMA.slice(1, -1),
};

// Cada transferencia que entra en XSI debe ser consumida por su script de
// integración XSI -> XFP. TRANSAC se excluye porque su dirección es XFP -> XSI.
const TRANSFER_DEFINITIONS = Object.freeze({
  CONT: { direction: "XSI_TO_XFP", scriptCode: "XSI2XFP_CONTAINER" },
  FORMULA: { direction: "XSI_TO_XFP", scriptCode: "XSI2XFP_FORMULA" },
  ITEM_OBSOLETE: { direction: "XSI_TO_XFP", scriptCode: process.env.MATERIAL_OBSOLETE_SCRIPT || "XSI2XFP_ITEM" },
  ITEM: { direction: "XSI_TO_XFP", scriptCode: "XSI2XFP_ITEM" },
  LOT: { direction: "XSI_TO_XFP", scriptCode: "XSI2XFP_LOT" },
  PERSON: { direction: "XSI_TO_XFP", scriptCode: "XSI2XFP_PERSON" },
  RECEIPT: { direction: "XSI_TO_XFP", scriptCode: "XSI2XFP_RECEIPT" },
  RSPHRASES: { direction: "XSI_TO_XFP", scriptCode: "XSI2XFP_RSPHRASES" },
  WO: { direction: "XSI_TO_XFP", scriptCode: "XSI2XFP_WO_LOT" },
  TRANSAC: { direction: "XFP_TO_XSI", scriptCode: "XFP2XSI_TRANSAC" },
  ERROR: { direction: "XFP_TO_XFP" },
});

/* The native Opcenter script is queued together with the XSI transfer.

  // Estas funciones son el mecanismo nativo que usa Opcenter para dejar una
  // ejecución en estado R (Ready). Script_001/Script_002 la recogen y cambian
  // su estado a I (In progress), C (Completed) o E (Error).
*/

async function requestOpcenterScript(client, trtype) {
  const transfer = TRANSFER_DEFINITIONS[trtype];
  if (!transfer || transfer.direction !== "XSI_TO_XFP") return null;

  const { scriptCode } = transfer;
  const executionIdResult = await client.query(
    `SELECT ${LIVE_SCHEMA}.pck_e2s_scripts_action_prepare()::text AS execution_id`
  );
  const executionId = executionIdResult.rows[0].execution_id;

  await client.query(
    `
      SELECT ${LIVE_SCHEMA}.pck_e2s_scripts_action_create_(
        $1::char(30), 0::bigint, $2::text, $3::bigint,
        $4::char(30), $5::char(30), 1::bigint, 0::bigint
      )
    `,
    [scriptCode, "Node Import API", executionId, "NODE_API", "NODE_API"]
  );

  return { id: executionId, scriptcode: scriptCode, status: "R" };
}

async function validateTransferEntities(client, trtype, entities) {
  const definition = TRANSFER_DEFINITIONS[trtype];
  if (!definition) {
    throw invalid(`trtype no esta soportado por esta API: ${trtype}`);
  }
  if (definition.direction !== "XSI_TO_XFP") {
    throw invalid(
      `${trtype} tiene direccion ${definition.direction.replaceAll("_", " -> ")}; ` +
        "no admite inserciones desde esta API"
    );
  }

  const entityTypes = [...new Set(entities.map(({ entitytype }) => entitytype))];
  const result = await client.query(
    `
      SELECT name_, trtype
      FROM ${XSI_SCHEMA}.entities_type
      WHERE name_ = ANY($1::varchar[])
    `,
    [entityTypes]
  );
  const entityTransferTypes = new Map(
    result.rows.map((row) => [row.name_, row.trtype.trim()])
  );

  for (const { entitytype } of entities) {
    const entityTrtype = entityTransferTypes.get(entitytype);
    if (!entityTrtype) {
      throw invalid(`entitytype no existe en el catalogo XSI: ${entitytype}`);
    }
    if (entityTrtype !== trtype) {
      throw invalid(
        `entitytype ${entitytype} pertenece a ${entityTrtype}, no a ${trtype}`
      );
    }
  }
}

function invalid(message) {
  const error = new Error(message);
  error.status = 400;
  return error;
}

function diagnostic(error) {
  // En desarrollo, Postman recibe datos accionables de PostgreSQL. En
  // producción se conserva la respuesta genérica para no revelar internals.
  if (process.env.NODE_ENV === "production") return undefined;

  return {
    message: error.message,
    code: error.code || null,
    constraint: error.constraint || null,
    detail: error.detail || null,
    hint: error.hint || null,
    routine: error.routine || null,
  };
}

const NOTIFICATION_SERVICE_URL = process.env.NOTIFICATION_SERVICE_URL || "";
const NOTIFICATION_SERVICE_AUTH = process.env.NOTIFICATION_SERVICE_AUTH || null;
const SERVICE_CLIENT_ID = process.env.SERVICE_CLIENT_ID || "";
const SERVICE_CLIENT_SECRET = process.env.SERVICE_CLIENT_SECRET || "";
const SERVICE_JWT_ISSUER = process.env.SERVICE_JWT_ISSUER || "pharma-integration";
const SERVICE_JWT_AUDIENCE = process.env.SERVICE_JWT_AUDIENCE || "pharma-services";
const INTEGRATION_LOG_PATH = path.resolve(
  process.env.PHARMA_LOG_PATH || path.join(__dirname, "logs", "integration.log")
);

fs.mkdirSync(path.dirname(INTEGRATION_LOG_PATH), { recursive: true });

function writeIntegrationLog(event, details = {}) {
  try {
    fs.appendFileSync(
      INTEGRATION_LOG_PATH,
      `${JSON.stringify({ timestamp: new Date().toISOString(), event, ...details })}${require("os").EOL}`,
      "utf8"
    );
  } catch (error) {
    console.error("No se pudo escribir el log de integración:", error.message);
  }
}

function serviceAuthorization() {
  if (!SERVICE_CLIENT_ID || !SERVICE_CLIENT_SECRET) {
    throw new Error("Faltan SERVICE_CLIENT_ID o SERVICE_CLIENT_SECRET");
  }
  const token = jwt.sign(
    { client_id: SERVICE_CLIENT_ID, scope: "qadbuffer:write" },
    SERVICE_CLIENT_SECRET,
    {
      algorithm: "HS256",
      issuer: SERVICE_JWT_ISSUER,
      audience: SERVICE_JWT_AUDIENCE,
      subject: `service:${SERVICE_CLIENT_ID}`,
      jwtid: require("crypto").randomUUID(),
      expiresIn: "5m",
    },
  );
  return `Bearer ${token}`;
}

function getMessageEntityValue(entities, valueName) {
  if (!Array.isArray(entities)) return null;
  const value = entities
    .flatMap((entity) => Array.isArray(entity?.values) ? entity.values : [])
    .find((candidate) => candidate?.valuename === valueName)?.filler;
  return typeof value === "string" ? value : null;
}

function getMessageId(body, data) {
  return body?.messageID || body?.messageId ||
    getMessageEntityValue(data?.entities, "MESSAGE_ID") ||
    getMessageEntityValue(body?.entities, "MESSAGE_ID");
}

function getWorkOrderNumber(body, data) {
  if (typeof body?.workOrderNumber === "string") return body.workOrderNumber;

  const entities = data?.entities || body?.entities;
  const header = Array.isArray(entities)
    ? entities.find((entity) => entity?.entitytype === "WO_H_CREATE_MODIFY")
    : null;
  return getMessageEntityValue([header], "WOH_NUMBER");
}

function notificationCodeForError(error, isCancellation) {
  if (error?.notificationCode) return error.notificationCode;
  const message = String(error?.message || "").toUpperCase();
  if (isCancellation) {
    return message.includes("PREVIAMENTE") ? "0201" : "0500";
  }
  if (message.includes("SKU NO EXISTE")) return "2500";
  if (message.includes("SKU EXISTE PERO NO ES VALIDO")) return "2501";
  if (message.includes("FO NO EXISTE")) return "2502";
  if (message.includes("FO EXISTE PERO NO ES VALIDO")) return "2503";
  return "2503";
}

function describeWorkOrderResult(options, OT) {
  const entities = options.body?.entities;
  const header = Array.isArray(entities)
    ? entities.find((entity) => entity?.entitytype === "WO_H_CREATE_MODIFY")
    : null;
  const sku = getMessageEntityValue([header], "WOH_PRODUCTCODE") ?? "";
  const fo = getMessageEntityValue([header], "CODIGO_FO") ?? "";
  const unit = getMessageEntityValue([header], "WOH_UNIT") ?? "";
  switch (options.status) {
    case "0200": return `${OT} Cancelada con éxito`;
    case "0201": return `${OT} Previamente cancelada`;
    case "0500": return `${OT} No existe en EBR`;
    case "0501":
      return options.error?.workOrderState === "S"
        ? `${OT} No modificable en EBR (estado S)`
        : `${OT} Previamente finalizada en EBR`;
    case "2200": return `${OT} Previamente creada`;
    case "2201": return `${OT} Creada con exito`;
    case "2500": return `${OT} / SKU ${sku} No existente (requiere reintento)`;
    case "2501": return `${OT} / SKU ${sku} No validado (requiere reintento)`;
    case "2502": return `${OT} / FO ${fo} No existente (requiere reintento)`;
    case "2508": return options.error.message;
    case "2503":
      return options.error?.message === "FO Existe pero no es valido"
        ? `${OT} / FO ${fo} No validado (requiere reintento)`
        : `${OT} / No se pudo procesar la OT (requiere reintento)`;
    case "2504": return `${OT} / La cantidad debe ser mayor a 0 (requiere reintento)`;
    case "2505": return `${OT} / SKU ${sku} / UoM ${unit} No válida (requiere reintento)`;
    case "3000": return "Timeout";
    case "5000": return "Cancelado por Pharma";
    default: return "";
  }
}

async function notifyWorkOrder({ body, data, status, isCancellation, transferId }, messageDetail) {
  const creation = !isCancellation && status === "pending";
  const createdOT = creation && getWorkOrderNumber(null, data);
  const qadBatchCode = createdOT && getEntityValue(data.entities, "WO_H_CREATE_MODIFY", "WOH_XFIELD_01");
  const ebrBatchCode = createdOT && getEntityValue(data.entities, "WO_H_CREATE_MODIFY", "WOH_BATCHCODE");
  const cancellationTargets = isCancellation && status === "pending"
    ? data.entities.map((entity) => ({
        OT: getEntityValue([entity], "WO_H_CANCEL", "WOH_NUMBER"),
        index: getEntityValue([entity], "WO_H_CANCEL", "WOH_INDEX"),
      }))
    : null;
  const notification = {
    messageID: getMessageId(body, data),
    OT: createdOT || getWorkOrderNumber(body) || getWorkOrderNumber(body, data),
    status,
    messageDetail,
    datetime: new Date().toISOString(),
    ...(createdOT && {
      qadWorkOrderNumber: getWorkOrderNumber(body)?.trim().slice(0, 8),
      ...(transferId && { xsiTransferId: String(transferId) }),
    }),
    ...(qadBatchCode && ebrBatchCode && { qadBatchCode, ebrBatchCode }),
    ...(cancellationTargets && { cancellationTargets }),
  };

  if (!NOTIFICATION_SERVICE_URL) {
    console.warn("NOTIFICATION_SERVICE_URL no está configurada", notification);
    writeIntegrationLog("notification_skipped", {
      messageID: notification.messageID,
      OT: notification.OT,
      status,
      reason: "NOTIFICATION_SERVICE_URL no configurada",
    });
    return;
  }

  let authorization;
  try {
    authorization = serviceAuthorization();
  } catch (error) {
    writeIntegrationLog("notification_error", {
      messageID: notification.messageID,
      OT: notification.OT,
      status,
      error: error.message,
    });
    console.error("No se pudo preparar la notificación de OT:", error.message);
    return;
  }

  const headers = {
    "content-type": "application/json",
    authorization,
  };

  writeIntegrationLog("notification_attempt", {
    messageID: notification.messageID,
    OT: notification.OT,
    status,
    url: NOTIFICATION_SERVICE_URL,
  });

  return fetchWithTls(NOTIFICATION_SERVICE_URL, {
    signal: AbortSignal.timeout(10000),
    method: "POST",
    headers,
    body: JSON.stringify(notification),
  })
    .then(async (response) => {
      if (!response.ok) {
        throw new Error(`Servicio de notificaciones respondió HTTP ${response.status}`);
      }
      writeIntegrationLog("notification_result", {
        messageID: notification.messageID,
        OT: notification.OT,
        status,
        httpStatus: response.status,
        result: "ok",
      });
      return true;
    })
    .catch((error) => {
      writeIntegrationLog("notification_result", {
        messageID: notification.messageID,
        OT: notification.OT,
        status,
        result: "error",
        error: error.message,
      });
      console.error("No se pudo enviar la notificación de OT:", error.message);
    });
}

async function acknowledgeWorkOrder(res, options) {
  const OT = getWorkOrderNumber(options.body, options.data);
  const messageDetail = describeWorkOrderResult(options, OT);
  writeIntegrationLog("work_order_result", {
    messageID: getMessageId(options.body, options.data),
    OT,
    status: options.status,
    messageDetail,
    cancellation: Boolean(options.isCancellation),
    result: "acknowledged",
    ...(options.error && {
      failureStage: options.failureStage,
      error: options.error.message,
      sqlState: options.error.code || null,
    }),
  });
  const incomplete = options.failureStage === "request_validation";
  const technical = options.error && ![400, 404, 409, 422].includes(options.error.status);
  const isOrder = options.isCancellation || options.data?.trtype === "WO";
  let status = technical ? 500 : incomplete ? 422 : 200;
  if (status === 200 && isOrder) {
    // El resultado funcional viaja por QADBuffer, nunca en el acuse HTTP.
    const saved = await notifyWorkOrder(options, messageDetail);
    if (!saved) status = 500;
  }
  const result = {
    status,
    messageID: getMessageId(options.body, options.data),
    workOrderNumber: getWorkOrderNumber(options.body) || OT,
    mensaje: status === 500 ? "Error interno al procesar la OT"
      : status === 422 ? options.error.message : "Mensaje recibido",
  };
  return res.status(status).json(result);
}

function requiredString(value, name) {
  if (typeof value !== "string" || value.trim() === "") {
    throw invalid(`${name} debe ser un texto no vacío`);
  }
  return value;
}

function optionalString(value, name) {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") {
    throw invalid(`${name} debe ser un texto`);
  }
  return value;
}

function requiredValue(entity, name) {
  const value = entity.values.find((candidate) => candidate.valuename === name);
  if (!value || value.filler === null || value.filler.trim() === "") {
    throw invalid(`${entity.entitytype} requiere ${name}`);
  }
  return value.filler;
}

function validateBusinessValues(trtype, entities) {
  if (trtype !== "WO") return;

  const headers = entities.filter(
    (entity) => entity.entitytype === "WO_H_CREATE_MODIFY"
  );
  const comments = entities.filter(
    (entity) => entity.entitytype === "WO_C_CREATE_MODIFY"
  );

  // WO_H_CREATE_MODIFY alone can delete an existing work order. The XSI
  // procedure requires the header and comment in the same transfer.
  if (headers.length > 0 && comments.length === 0) {
    throw invalid("Una WO con cabecera requiere al menos una entidad WO_C_CREATE_MODIFY");
  }
  if (comments.length > 0 && headers.length !== 1) {
    throw invalid("WO_C_CREATE_MODIFY requiere una unica cabecera WO_H_CREATE_MODIFY");
  }

  for (const header of headers) {
    requiredValue(header, "WOH_NUMBER");

    for (const requiredName of [
      "WOH_PRODUCTCODE",
      "WOH_BATCHCODE",
      "WOH_LAUNCHEDQUANTITY",
      "WOH_REFERENCECODE",
      "WOH_UNIT",
    ]) {
      requiredValue(header, requiredName);
    }
  }

  for (const comment of comments) {
    const commentNumber = requiredValue(comment, "WOC_NUMBER");
    requiredValue(comment, "WOC_COMMENT");
    requiredValue(comment, "WOC_COMMENTNUMBER");
    if (headers.length === 1 && commentNumber !== requiredValue(headers[0], "WOH_NUMBER")) {
      throw invalid("WOC_NUMBER debe coincidir con WOH_NUMBER");
    }
  }
}

function validateCancellationBody(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw invalid("El body debe ser un objeto JSON");
  }

  const workOrderNumber = requiredString(
    body.workOrderNumber,
    "workOrderNumber"
  );
  const workOrderPrefix = workOrderNumber.split("-", 1)[0].trim();
  if (workOrderPrefix === "") {
    throw invalid("workOrderNumber debe contener un número antes de '-'");
  }
  if (workOrderPrefix.length > 10) {
    throw invalid(
      "La parte de workOrderNumber anterior a '-' no puede superar 10 caracteres en Pharma"
    );
  }

  return {
    workOrderPrefix,
    description: optionalString(body.description, "description"),
  };
}

function isNonModifiableWorkOrder({ estado }) {
  return estado === "E" || estado === "S";
}

function nonModifiableWorkOrderError(workOrders) {
  const workOrderState = workOrders.some(({ estado }) => estado === "S") ? "S" : "E";
  const error = new Error(
    `OT no modificable en EBR: ${workOrders.map(({ numof, estado }) => numof + " (" + estado + ")").join(", ")}`
  );
  error.status = 409;
  error.notificationCode = "0501";
  error.workOrderState = workOrderState;
  return error;
}

async function findWorkOrdersToCancel(client, workOrderPrefix) {
  const result = await client.query(
    `
      SELECT
        TRIM(e.numof) AS numof,
        TRIM(e.etat) AS estado,
        TRIM(e.indiceof::text) AS indiceof,
        e.dtdatedernierchgtetat AS fecha_estado
      FROM ${LIVE_SCHEMA}.xfp_ofentete e
      WHERE TRIM(e.etat) <> 'N'
        AND TRIM(e.numof) ILIKE '%' || $1 || '%'
      ORDER BY TRIM(e.numof), e.indiceof
    `,
    [workOrderPrefix]
  );

  const blocked = result.rows.filter(isNonModifiableWorkOrder);
  if (blocked.length > 0) throw nonModifiableWorkOrderError(blocked);
  return result.rows;
}

async function validateWorkOrdersModifiable(client, cancellationEntities) {
  const numbers = [...new Set(
    cancellationEntities
      .map((entity) => getEntityValue([entity], "WO_H_CANCEL", "WOH_NUMBER"))
      .filter((number) => typeof number === "string" && number.trim() !== "")
      .map((number) => number.trim())
  )];
  if (numbers.length === 0) return;

  const result = await client.query(
    `
      SELECT DISTINCT TRIM(e.numof) AS numof, TRIM(e.etat) AS estado
      FROM ${LIVE_SCHEMA}.xfp_ofentete e
      WHERE TRIM(e.numof) = ANY($1::text[])
        AND TRIM(e.etat) IN ('E', 'S')
      ORDER BY numof
    `,
    [numbers]
  );
  if (result.rows.length > 0) {
    throw nonModifiableWorkOrderError(result.rows);
  }
}

function buildCancellationData(request, workOrders) {
  return {
    trtype: "WO",
    mode_: null,
    filler: null,
    description: request.description,
    entities: buildCancellationEntities(workOrders),
  };
}

function buildCancellationEntities(workOrders) {
  return workOrders.map((workOrder) => ({
      entitytype: "WO_H_CANCEL",
      status: "READY",
      filler: null,
      values: [
        { valuename: "WOH_NUMBER", filler: workOrder.numof, tip: null },
        {
          valuename: "WOH_INDEX",
          filler: workOrder.indiceof || "0",
          tip: null,
        },
      ],
    }));
}

function getEntityValue(entities, entitytype, valuename) {
  const entity = entities.find((candidate) => candidate.entitytype === entitytype);
  if (!entity) return null;
  const value = entity.values.find((candidate) => candidate.valuename === valuename);
  return value && value.filler !== null ? value.filler : null;
}

function readXmlAttribute(attributes, name) {
  const match = attributes.match(
    new RegExp(`${name}\\s*=\\s*["']([^"']*)["']`, "i")
  );
  return match ? match[1].trim() : "";
}

function loadUnitEquivalences() {
  let xml;
  try {
    xml = fs.readFileSync(UNIT_EQUIVALENCES_FILE, "utf8");
  } catch (error) {
    error.message = `No se pudo leer ${path.basename(UNIT_EQUIVALENCES_FILE)}: ${error.message}`;
    throw error;
  }

  const equivalences = new Map();
  const unitTagPattern = /<unit\b([^>]*)\/?\s*>/gi;
  let match;
  while ((match = unitTagPattern.exec(xml)) !== null) {
    const incoming = readXmlAttribute(match[1], "incoming").toUpperCase();
    const target = readXmlAttribute(match[1], "target");
    const multiplierText = readXmlAttribute(match[1], "multiplier") || "1";
    const multiplier = Number(multiplierText.replace(",", "."));
    if (!incoming) {
      throw new Error("unit-equivalences.xml contiene una entrada sin atributo incoming");
    }
    if (!Number.isFinite(multiplier) || multiplier <= 0) {
      throw new Error(
        `Multiplicador inválido para ${incoming}: ${multiplierText}`
      );
    }
    equivalences.set(incoming, { target, multiplier });
  }

  return equivalences;
}

function workOrderInputError(message, notificationCode) {
  const error = invalid(message);
  error.notificationCode = notificationCode;
  return error;
}

function requireUnitEquivalence(value) {
  const incoming = requiredString(value, "WOH_UNIT").trim();
  const equivalence = loadUnitEquivalences().get(incoming.toUpperCase());
  if (!equivalence) {
    throw workOrderInputError(`WOH_UNIT '${incoming}' no figura en unit-equivalences.xml`, "2505");
  }
  if (!equivalence.target || !equivalence.target.trim()) {
    throw workOrderInputError(`WOH_UNIT '${incoming}' no tiene unidad destino en unit-equivalences.xml`, "2505");
  }
  return equivalence;
}

function convertQuantityForPharma(value, multiplier) {
  const numericValue = Number(String(value).trim().replace(",", "."));
  if (!Number.isFinite(numericValue)) {
    throw invalid("WOH_LAUNCHEDQUANTITY debe ser numérica para convertirla");
  }

  const converted = numericValue * multiplier;
  if (numericValue <= 0 || converted <= 0 || !Number.isFinite(converted)) {
    throw workOrderInputError("WOH_LAUNCHEDQUANTITY debe ser mayor a 0 y producir una cantidad finita", "2504");
  }
  return String(Number(converted.toPrecision(15)));
}

function replaceWorkOrderUnit(data, incomingUnit, mappedUnit) {
  if (incomingUnit === mappedUnit) {
    return data;
  }

  return {
    ...data,
    entities: data.entities.map((entity) =>
      entity.entitytype === "WO_H_CREATE_MODIFY"
        ? {
            ...entity,
            values: entity.values.map((value) =>
              value.valuename === "WOH_UNIT"
                ? { ...value, filler: mappedUnit }
                : value
            ),
          }
        : entity
    ),
  };
}

function replaceWorkOrderQuantity(data, mappedQuantity) {
  return {
    ...data,
    entities: data.entities.map((entity) =>
      entity.entitytype === "WO_H_CREATE_MODIFY"
        ? {
            ...entity,
            values: entity.values.map((value) =>
              value.valuename === "WOH_LAUNCHEDQUANTITY"
                ? { ...value, filler: mappedQuantity }
                : value
            ),
          }
        : entity
    ),
  };
}

async function findActiveWorkOrders(client, base) {
  const result = await client.query(
    `
      SELECT
        TRIM(e.numof) AS numof,
        TRIM(e.etat) AS estado,
        TRIM(e.codeproduit) AS productcode,
        TRIM(e.numlotpharma) AS batchcode,
        e.quantiteof AS launchedquantity,
        TRIM(e.codereference) AS referencecode,
        TRIM(e.uniteof) AS unit,
        TRIM(e.indiceof::text) AS indiceof
      FROM ${LIVE_SCHEMA}.xfp_ofentete e
      WHERE TRIM(e.etat) <> 'N'
        AND (
          TRIM(e.numof) = TRIM($1)
          OR regexp_replace(TRIM(e.numof), '([A-Z][1-9]|-[0-9]+)$', '') = TRIM($1)
        )
    `,
    [base]
  );

  if (result.rowCount === 0) return [];

  const revisions = result.rows
    .filter((row) => revisionBase(String(row.numof)) === base)
    .sort((left, right) => revisionOrdinal(right.numof) - revisionOrdinal(left.numof));
  const latestOrdinal = revisionOrdinal(revisions[0]?.numof);
  const blocked = revisions.filter((revision) =>
    revisionOrdinal(revision.numof) === latestOrdinal && isNonModifiableWorkOrder(revision)
  );
  if (blocked.length > 0) throw nonModifiableWorkOrderError(blocked);
  return revisions.filter((revision) => !isNonModifiableWorkOrder(revision));
}

function workOrderMatchesRequest(workOrder, fields) {
  return (
    String(workOrder.productcode).trim() === String(fields.productCode).trim() &&
    String(workOrder.batchcode).trim() === String(fields.batchCode).trim() &&
    Number(workOrder.launchedquantity) === Number(fields.launchedQuantity) &&
    String(workOrder.referencecode).trim() === String(fields.referenceCode).trim() &&
    String(workOrder.unit).trim().toLowerCase() ===
      String(fields.unit).trim().toLowerCase()
  );
}

async function ensureRevisionNotQueued(client, number) {
  const result = await client.query(
    `
      SELECT 1
      FROM ${XSI_SCHEMA}.importtransfers it
      JOIN ${XSI_SCHEMA}.importentities ie ON ie.transferid = it.id
      JOIN ${XSI_SCHEMA}.importvalues iv ON iv.transferid = it.id AND iv.entityid = ie.id
      WHERE it.trtype = 'WO' AND TRIM(ie.entitytype) = 'WO_H_CREATE_MODIFY'
        AND COALESCE(NULLIF(TRIM(ie.status), ''), 'READY') NOT IN ('END', 'ERROR', 'CANCEL', 'C')
        AND TRIM(iv.valuename) = 'WOH_NUMBER' AND TRIM(iv.filler) = $1
      LIMIT 1
    `,
    [number]
  );
  if (result.rowCount > 0) {
    throw invalid("La revisión " + number + " está pendiente en XSI");
  }
}

async function prepareWorkOrderCreate(client, data) {
  if (data.trtype !== "WO") return { data, alreadyExists: false };

  const header = data.entities.find(
    (entity) => entity.entitytype === "WO_H_CREATE_MODIFY"
  );
  if (!header) return { data, alreadyExists: false };

  const fields = {
    number: requiredValue(header, "WOH_NUMBER"),
    productCode: requiredValue(header, "WOH_PRODUCTCODE"),
    batchCode: requiredValue(header, "WOH_BATCHCODE"),
    launchedQuantity: requiredValue(header, "WOH_LAUNCHEDQUANTITY"),
    referenceCode: requiredValue(header, "WOH_REFERENCECODE"),
    unit: requiredValue(header, "WOH_UNIT"),
  };
  const base = fields.number.trim().slice(0, 8);
  await lockWorkOrderFamily(client, base);
  const active = await findActiveWorkOrders(client, base);

  const incomingUnit = fields.unit;
  const { target, multiplier } = requireUnitEquivalence(incomingUnit);
  fields.unit = target;
  data = replaceWorkOrderUnit(data, incomingUnit, fields.unit);
  fields.launchedQuantity = convertQuantityForPharma(
    fields.launchedQuantity,
    multiplier
  );
  data = replaceWorkOrderQuantity(data, fields.launchedQuantity);

  const latest = active[0];
  if (latest && workOrderMatchesRequest(latest, fields)) {
    return {
      data: replaceInitialRevisionValues(data, latest.numof),
      alreadyExists: true,
    };
  }

  const originalValues = new Map([
    ["WOH_XFIELD_00", fields.number],
    ["WOH_XFIELD_01", fields.batchCode],
  ]);
  data = {
    ...data,
    entities: data.entities.map((entity) => {
      if (entity.entitytype !== "WO_H_CREATE_MODIFY") return entity;

      const values = entity.values.filter(({ valuename }) => !originalValues.has(valuename));
      for (const [valuename, filler] of originalValues) {
        const existing = entity.values.find((value) => value.valuename === valuename);
        values.push({ valuename, filler, tip: existing?.tip ?? null });
      }
      return { ...entity, values };
    }),
  };
  const nextNumber = await nextAvailableWorkOrderNumber(client, base);
  await ensureRevisionNotQueued(client, nextNumber);
  data = replaceInitialRevisionValues(data, nextNumber);
  return {
    data: { ...data, entities: [...buildCancellationEntities(active), ...data.entities] },
    alreadyExists: false,
  };
}

async function validateWorkOrderSku(client, data) {
  if (data.trtype !== "WO") return;

  const header = data.entities.find(
    (entity) => entity.entitytype === "WO_H_CREATE_MODIFY"
  );
  if (!header) return;

  const sku = requiredValue(header, "WOH_PRODUCTCODE");
  const result = await client.query(
    `
      SELECT
        TRIM(codeart) AS sku,
        TRIM(etatart) AS estado
      FROM ${LIVE_SCHEMA}.xfp_articles
      WHERE TRIM(codeart) = TRIM($1)
    `,
    [sku]
  );

  if (result.rowCount === 0) {
    const error = new Error("SKU NO EXISTE");
    error.status = 400;
    throw error;
  }

  const skuValidated = result.rows.some((row) => row.estado === "V");
  if (!skuValidated) {
    const error = new Error("SKU Existe pero no es valido");
    error.status = 400;
    throw error;
  }
}

function readWorkOrderFormula(data) {
  if (data.trtype !== "WO") return;

  const header = data.entities.find(
    (entity) => entity.entitytype === "WO_H_CREATE_MODIFY"
  );
  if (!header) return;

  const formulaValues = header.values
    .filter(({ valuename }) => valuename === "CODIGO_FO")
    .map(({ filler }) => optionalString(filler, "CODIGO_FO"));
  const formulaCode = requiredString(formulaValues[0], "CODIGO_FO").trim();
  return { formulaCode, productCode: requiredValue(header, "WOH_PRODUCTCODE") };
}

async function validateWorkOrderFormula(client, formula) {
  if (!formula) return;
  const { formulaCode, productCode } = formula;
  // Una sola lectura para validar la FO solicitada y la vigencia por SKU.
  const { rows } = await client.query(
    `SELECT TRIM(codeformule) AS codigo_fo, TRIM(etat) AS estado
       FROM ${LIVE_SCHEMA}.xfp_formuleentete
      WHERE TRIM(codeproduit) = TRIM($2)
        AND (TRIM(codeformule) = TRIM($1) OR TRIM(etat) = 'V')`,
    [formulaCode, productCode]
  );
  const requested = rows.filter(row => row.codigo_fo === formulaCode);
  if (!requested.length) throw workOrderInputError("FO NO EXISTE", "2502");
  const active = rows.filter(row => row.estado === "V");
  if (active.length > 1) {
    throw workOrderInputError(
      `SKU ${productCode} tiene más de una FO vigente. No se creó la OT.`, "2508"
    );
  }
  if (!requested.some(row => row.estado === "V")) {
    throw workOrderInputError("FO Existe pero no es valido", "2503");
  }
}

function removeWorkOrderValidationValues(data) {
  if (data.trtype !== "WO") return data;

  return {
    ...data,
    entities: data.entities.map((entity) =>
      entity.entitytype === "WO_H_CREATE_MODIFY"
        ? {
            ...entity,
            values: entity.values.filter(
              (value) => value.valuename !== "CODIGO_FO"
            ),
          }
        : entity
    ),
  };
}

const REVISION_LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const REVISIONS_PER_LETTER = 9;
const MAX_REVISION_ORDINAL = REVISION_LETTERS.length * REVISIONS_PER_LETTER;

function parseRevision(value) {
  const text = String(value || "").trim();
  const modern = text.match(/^(.*?)([A-Z])([1-9])$/);
  if (modern) {
    return {
      base: modern[1],
      ordinal: REVISION_LETTERS.indexOf(modern[2]) * REVISIONS_PER_LETTER +
        Number(modern[3]),
    };
  }

  // Compatibilidad de lectura con OTs antiguas que usaban -1, -2, etc.
  const legacy = text.match(/^(.*?)-(\d+)$/);
  if (legacy) {
    return { base: legacy[1], ordinal: Number(legacy[2]) };
  }

  return { base: text, ordinal: 0 };
}

function revisionBase(value) {
  return parseRevision(value).base;
}

function revisionOrdinal(value) {
  return parseRevision(value).ordinal;
}

function formatRevision(base, ordinal) {
  if (ordinal < 1 || ordinal > MAX_REVISION_ORDINAL) {
    throw invalid(`Se alcanzó el máximo de revisiones para ${base}: Z9`);
  }
  const number = (ordinal - 1) % REVISIONS_PER_LETTER + 1;
  const letter = REVISION_LETTERS[Math.floor((ordinal - 1) / REVISIONS_PER_LETTER)];
  return `${base}${letter}${number}`;
}

async function lockWorkOrderFamily(client, base) {
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [base]);
}

async function nextAvailableWorkOrderNumber(client, base) {
  const result = await client.query(
    `
      SELECT TRIM(e.numof) AS numof
      FROM ${LIVE_SCHEMA}.xfp_ofentete e
      WHERE TRIM(e.numof) = $1
         OR regexp_replace(TRIM(e.numof), '([A-Z][1-9]|-[0-9]+)$', '') = $1
    `,
    [base]
  );

  let highestSuffix = 0;

  for (const row of result.rows) {
    const storedNumber = String(row.numof || "");
    highestSuffix = Math.max(
      highestSuffix,
      storedNumber === base ? 1 : revisionOrdinal(storedNumber),
    );
  }

  const next = formatRevision(base, highestSuffix + 1);
  if (next.length > 10) {
    throw invalid("El nuevo WOH_NUMBER " + next + " no puede superar 10 caracteres en Pharma");
  }
  return next;
}

function replaceInitialRevisionValues(data, workOrderNumber) {
  return {
    ...data,
    entities: data.entities.map((entity) => {
      if (
        entity.entitytype !== "WO_H_CREATE_MODIFY" &&
        entity.entitytype !== "WO_C_CREATE_MODIFY"
      ) {
        return entity;
      }

      return {
        ...entity,
        values: entity.values.map((value) => {
          if (
            entity.entitytype === "WO_H_CREATE_MODIFY" &&
            value.valuename === "WOH_NUMBER"
          ) {
            return { ...value, filler: workOrderNumber };
          }
          if (
            entity.entitytype === "WO_C_CREATE_MODIFY" &&
            value.valuename === "WOC_NUMBER"
          ) {
            return { ...value, filler: workOrderNumber };
          }
          return value;
        }),
      };
    }),
  };
}

function validateBody(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw invalid("El body debe ser un objeto JSON");
  }

  const trtype = requiredString(body.trtype, "trtype");

  if (!Array.isArray(body.entities) || body.entities.length === 0) {
    throw invalid("entities debe contener al menos una entidad");
  }

  const entities = body.entities.map((entity, entityIndex) => {
    if (!entity || typeof entity !== "object" || Array.isArray(entity)) {
      throw invalid(`entities[${entityIndex}] debe ser un objeto`);
    }

    if (!Array.isArray(entity.values) || entity.values.length === 0) {
      throw invalid(`entities[${entityIndex}].values no puede estar vacío`);
    }

    return {
      entitytype: requiredString(
        entity.entitytype,
        `entities[${entityIndex}].entitytype`
      ),
      // El cliente no decide cuándo el importador terminó de procesar.
      status: "READY",
      filler: optionalString(
        entity.filler,
        `entities[${entityIndex}].filler`
      ),
      values: entity.values.map((value, valueIndex) => {
        if (!value || typeof value !== "object" || Array.isArray(value)) {
          throw invalid(
            `entities[${entityIndex}].values[${valueIndex}] debe ser un objeto`
          );
        }

        return {
          valuename: requiredString(
            value.valuename,
            `entities[${entityIndex}].values[${valueIndex}].valuename`
          ),
          filler: trtype === "WO" && entity.entitytype === "WO_H_CREATE_MODIFY" && value.valuename === "CODIGO_FO"
            ? value.filler
            : optionalString(value.filler, `entities[${entityIndex}].values[${valueIndex}].filler`),
          tip: optionalString(
            value.tip,
            `entities[${entityIndex}].values[${valueIndex}].tip`
          ),
        };
      }),
    };
  });

  const data = {
    trtype,
    mode_: optionalString(body.mode_, "mode_"),
    filler: optionalString(body.filler, "filler"),
    description: optionalString(body.description, "description"),
    entities,
  };

  validateBusinessValues(data.trtype, data.entities);
  return data;
}

// Los IDs son numeric en PostgreSQL: operamos con BigInt y enviamos
// cadenas al driver para no perder precisión con Number de JavaScript.
async function nextId(client, table) {
  // `table` solo recibe constantes definidas por este servidor.
  const result = await client.query(`
    SELECT COALESCE(MAX(id), 0)::text AS max_id
    FROM ${XSI_SCHEMA}.${table}
  `);

  return (BigInt(result.rows[0].max_id) + 1n).toString();
}

app.post("/oauth/token", limits.authLimiter, (req, res) => {
  const { grant_type: grantType, client_id: clientId, client_secret: clientSecret, refresh_token: refreshToken } = req.body || {};
  try {
    if (grantType === "client_credentials") {
      if (!tokenService.verifyClient(clientId, clientSecret)) return res.status(401).json({ error: "Cliente OAuth inválido" });
      return res.status(200).json(tokenService.mint(clientId));
    }
    if (grantType === "refresh_token") {
      if (typeof refreshToken !== "string") return res.status(400).json({ error: "refresh_token requerido" });
      return res.status(200).json(tokenService.refresh(refreshToken));
    }
    return res.status(400).json({ error: "grant_type no soportado" });
  } catch {
    return res.status(401).json({ error: "Refresh token inválido o vencido" });
  }
});

async function createImportTransfer(client, data) {
  await client.query("SET LOCAL lock_timeout = '5s'");
  await client.query(`
    LOCK TABLE
      ${XSI_SCHEMA}.importtransfers,
      ${XSI_SCHEMA}.importentities,
      ${XSI_SCHEMA}.importvalues
    IN SHARE ROW EXCLUSIVE MODE
  `);

  const transferId = await nextId(client, "importtransfers");
  let entityId = BigInt(await nextId(client, "importentities"));
  let valueId = BigInt(await nextId(client, "importvalues"));

  await client.query(
    `
    INSERT INTO ${XSI_SCHEMA}.importtransfers
      (id, trtype, mode_, filler, datetrans, description)
    VALUES
      ($1, $2, $3, $4, CURRENT_TIMESTAMP, $5)
    `,
    [transferId, data.trtype, data.mode_, data.filler, data.description]
  );

  const material = ["ITEM","ITEM_OBSOLETE"].includes(data.trtype);
  const createdEntities = [];
  const entitiesWithIds = data.entities.map((entity) => {
    const id = entityId.toString();
    entityId += 1n;
    return { ...entity, id };
  });
  const header = entitiesWithIds.find(
    (entity) => entity.entitytype === "WO_H_CREATE_MODIFY"
  );
  const entityRecords = entitiesWithIds.map((entity) => ({
    ...entity,
    filler:
      entity.entitytype === "WO_C_CREATE_MODIFY" && header
        ? header.id
        : entity.filler,
  }));

  for (const entity of entityRecords) {
    const currentEntityId = entity.id;
    await client.query(
      `
      INSERT INTO ${XSI_SCHEMA}.importentities
        (
          id, transferid, entitytype, status,
          datecreation, datestatus, error, errordescription, errorsource,
          numberofattemps, filler
        )
      VALUES
        ($1, $2, $3, $4, CURRENT_TIMESTAMP,
         ${material ? "CURRENT_TIMESTAMP, NULL, NULL, '|'" : "NULL, NULL, NULL, NULL"}, 0, $5)
      `,
      [
        currentEntityId,
        transferId,
        entity.entitytype,
        entity.status,
        entity.filler,
      ]
    );

    const createdValues = [];
    for (const value of entity.values) {
      const currentValueId = valueId.toString();
      valueId += 1n;
      await client.query(
        `
        INSERT INTO ${XSI_SCHEMA}.importvalues
          (id, transferid, entityid, valuename, filler, tip)
        VALUES
          ($1, $2, $3, $4, $5, $6)
        `,
        [
          currentValueId,
          transferId,
          currentEntityId,
          value.valuename,
          value.filler,
          value.tip,
        ]
      );
      createdValues.push({ id: currentValueId, valuename: value.valuename });
    }

    createdEntities.push({
      id: currentEntityId,
      transferid: transferId,
      entitytype: entity.entitytype,
      status: entity.status,
      filler: entity.filler,
      values: createdValues,
    });
  }

  const scriptExecution = await requestOpcenterScript(client, data.trtype);
  return { transferid: transferId, trtype: data.trtype, entities: createdEntities, scriptExecution };
}

async function waitForWorkOrdersCancelled(client, workOrders, timeoutMs = 15000) {
  const numbers = workOrders.map((workOrder) => workOrder.numof);
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const result = await client.query(
      `
        SELECT COUNT(*)::int AS active_count
        FROM ${LIVE_SCHEMA}.xfp_ofentete
        WHERE TRIM(numof) = ANY($1::text[])
          AND TRIM(etat) NOT IN ('N', 'E')
      `,
      [numbers]
    );
    if (result.rows[0].active_count === 0) return true;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }

  return false;
}

function requiredBatchOrderValue(order, name) {
  return requiredString(order[name], `orders[].${name}`);
}

function buildSingleCreationBody(batch, order, index) {
  const messageID = requiredBatchOrderValue(order, "messageID");

  if (Array.isArray(order.entities)) {
    if (order.entities.length === 0) {
      throw invalid(`orders[${index}].entities debe contener al menos una entidad`);
    }
    return {
      messageID,
      trtype: batch.trtype || "WO",
      description:
        optionalString(order.description, `orders[${index}].description`) ||
        optionalString(batch.description, "description"),
      entities: order.entities,
    };
  }

  const workOrderNumber = requiredBatchOrderValue(order, "workOrderNumber");
  const productCode = requiredBatchOrderValue(order, "productCode");
  const batchCode = requiredBatchOrderValue(order, "batchCode");
  const quantity = requiredBatchOrderValue(order, "quantity");
  const referenceCode = requiredBatchOrderValue(order, "referenceCode");
  const unit = requiredBatchOrderValue(order, "unit");
  const comment =
    optionalString(order.comment, `orders[${index}].comment`) ||
    batch.description ||
    `Creación de ${workOrderNumber}`;
  const commentNumber =
    optionalString(order.commentNumber, `orders[${index}].commentNumber`) ||
    "1";

  return {
    messageID,
    trtype: "WO",
    description: optionalString(batch.description, "description"),
    entities: [
      {
        entitytype: "WO_H_CREATE_MODIFY",
        values: [
          { valuename: "WOH_NUMBER", filler: workOrderNumber },
          { valuename: "WOH_PRODUCTCODE", filler: productCode },
          { valuename: "WOH_BATCHCODE", filler: batchCode },
          { valuename: "WOH_LAUNCHEDQUANTITY", filler: quantity },
          { valuename: "WOH_REFERENCECODE", filler: referenceCode },
          { valuename: "WOH_UNIT", filler: unit },
          { valuename: "CODIGO_FO", filler: order.codigoFO },
        ],
      },
      {
        entitytype: "WO_C_CREATE_MODIFY",
        values: [
          { valuename: "WOC_NUMBER", filler: workOrderNumber },
          { valuename: "WOC_COMMENT", filler: comment },
          { valuename: "WOC_COMMENTNUMBER", filler: commentNumber },
        ],
      },
    ],
  };
}

function buildSingleCancellationBody(batch, order, index) {
  return {
    messageID: optionalString(order.messageID, `orders[${index}].messageID`),
    workOrderNumber: requiredBatchOrderValue(order, "workOrderNumber"),
    description:
      optionalString(order.description, `orders[${index}].description`) ||
      optionalString(batch.description, "description"),
  };
}

async function handleBatchRequest(req, res) {
  const batch = req.body || {};
  if (!Array.isArray(batch.orders) || batch.orders.length === 0) {
    return res.status(400).json({ status: 400, error: "orders debe contener al menos una OT" });
  }

  const isCancellation = req.path === "/api/work-orders/cancel";
  writeIntegrationLog("batch_attempt", {
    path: req.path,
    cancellation: isCancellation,
    orders: batch.orders.map((order) => ({
      messageID: order?.messageID || batch.messageID || null,
      OT: order?.workOrderNumber || null,
    })),
  });
  const baseUrl = configuredUrl(`http://127.0.0.1:${Number(process.env.PORT || 3000)}`);
  const authorization = req.get("authorization");

  const results = await Promise.all(
    batch.orders.map(async (order, index) => {
      const identity = {
        index,
        workOrderNumber: getWorkOrderNumber(order),
        messageID: getMessageId(order) ?? batch.messageID ?? null,
      };
      let body;
      try {
        body = isCancellation
          ? buildSingleCancellationBody(batch, order, index)
          : buildSingleCreationBody(batch, order, index);
      } catch (error) {
        return { ...identity, status: 422, mensaje: error.message };
      }

      try {
        const response = await fetchWithTls(
          `${baseUrl}${isCancellation ? "/api/work-orders/cancel" : "/api/imports"}`,
          {
            method: "POST",
            headers: {
              authorization,
              "content-type": "application/json",
            },
            body: JSON.stringify(body),
          }
        );
        if ([200, 422, 500].includes(response.status)) {
          const result = await response.json();
          return { ...identity, ...result, index, status: response.status };
        }
        throw new Error("PharmaService respondió HTTP " + response.status);
      } catch (error) {
        writeIntegrationLog("batch_record_error", { ...identity, error: error.message });
        return { ...identity, status: 500, mensaje: "Error interno al procesar la OT" };
      }
    })
  );

  return res.status(200).json({ status: 200, results });
}

const materialBuffer = require("../material-buffer.cjs")(NOTIFICATION_SERVICE_URL, fetchWithTls, serviceAuthorization);
app.post("/api/materials", limits.importLimiter, tokenService.authenticate.bind(tokenService),
  require("./materials").receive(jobs => {
    if (!process.env.OPCENTER_LIVE_SCHEMA || !process.env.OPCENTER_XSI_SCHEMA) {
      throw new Error("Faltan esquemas de materiales");
    }
    return materialBuffer("POST", {
      batchID: jobs[0].batchID,
      jobs: jobs.map(({batchID, ...job}) => job)
    });
  })
);

app.post(["/api/imports", "/api/work-orders/cancel"], limits.importLimiter, tokenService.authenticate.bind(tokenService), async (req, res) => {
  if (false) {
    return res.status(401).json({ error: "API key inválida" });
  }

  if (req.body && Object.hasOwn(req.body, "orders")) {
    return handleBatchRequest(req, res);
  }
  if (req.path === "/api/imports" && !Array.isArray(req.body?.entities)) {
    return res.status(400).json({ status: 400, error: "Enviá orders para un lote o entities para una OT individual" });
  }

  const requestBody = req.body || {};
  const isCancellation = req.path === "/api/work-orders/cancel";
  writeIntegrationLog("work_order_attempt", {
    ...opcenterSchemas,
    path: req.path,
    cancellation: isCancellation,
    messageID: getMessageId(requestBody),
    OT: getWorkOrderNumber(requestBody),
  });
  let data;
  let formula;
  try {
    data = isCancellation
      ? validateCancellationBody(req.body)
      : validateBody(req.body);
    if (isCancellation || data.trtype === "WO") {
      requiredString(getMessageId(requestBody, data), "messageID");
    }
    if (!isCancellation) formula = readWorkOrderFormula(data);
  } catch (error) {
    return acknowledgeWorkOrder(res, {
      body: requestBody,
      data,
      isCancellation,
      status: notificationCodeForError(error, isCancellation),
      error,
      failureStage: "request_validation",
    });
  }

  let client;
  let transactionStarted = false;
  let failureStage = "database_connection";

  try {
    client = await pool.connect();
    await client.query("BEGIN");
    transactionStarted = true;

    // Las funciones de ejecuciÃ³n de Opcenter usan objetos sin esquema, como
    // seq_e2s_scriptexecution_id. XSI Console inicia con LIVE en su path;
    // Node se conecta como postgres y debe establecerlo explÃ­citamente.
    await client.query(`SET LOCAL search_path TO ${LIVE_SCHEMA}, ${XSI_SCHEMA}, public`);

    failureStage = "work_order_preparation";
    if (req.path === "/api/work-orders/cancel") {
      const workOrders = await findWorkOrdersToCancel(client, data.workOrderPrefix);
      if (workOrders.length === 0) {
        const error = new Error(
          `No se encontraron órdenes cancelables para ${data.workOrderPrefix}`
        );
        error.status = 404;
        throw error;
      }
      data = buildCancellationData(data, workOrders);
    } else {
      failureStage = "sku_validation";
      await validateWorkOrderSku(client, data);
      failureStage = "active_formula_check";
      await validateWorkOrderFormula(client, formula);

      failureStage = "work_order_preparation";
      const prepared = await prepareWorkOrderCreate(client, data);
      if (prepared.alreadyExists) {
        await client.query("ROLLBACK");
        transactionStarted = false;
        return acknowledgeWorkOrder(res, {
          body: requestBody,
          data: prepared.data,
          isCancellation: false,
          status: "2200",
        });
      }
      data = prepared.data;
    }

    data = removeWorkOrderValidationValues(data);

    const cancellationEntities = data.entities.filter(
      (entity) => entity.entitytype === "WO_H_CANCEL"
    );
    const creationEntities = data.entities.filter(
      (entity) => entity.entitytype !== "WO_H_CANCEL"
    );

    if (!isCancellation && cancellationEntities.length > 0) {
      failureStage = "cancellation_validation";
      await validateWorkOrdersModifiable(client, cancellationEntities);
    }

    if (cancellationEntities.length > 0 && creationEntities.length > 0) {
      failureStage = "revision_cancellation";
      const cancellationData = {
        ...data,
        entities: cancellationEntities,
        description: `${data.description || ""} - cancelación de revisiones anteriores`,
      };
      await validateTransferEntities(
        client,
        cancellationData.trtype,
        cancellationData.entities
      );
      const cancellationResult = await createImportTransfer(
        client,
        cancellationData
      );
      await client.query("COMMIT");
      transactionStarted = false;

      const cancellationWorkOrders = cancellationEntities.map((entity) => ({
        numof: entity.values.find(
          (value) => value.valuename === "WOH_NUMBER"
        ).filler,
      }));
      const cancelled = await waitForWorkOrdersCancelled(
        client,
        cancellationWorkOrders
      );
      if (!cancelled) {
        await validateWorkOrdersModifiable(client, cancellationEntities);
        const error = new Error("No se puede crear la nueva revision: las revisiones anteriores siguen activas");
        error.status = 409;
        return acknowledgeWorkOrder(res, {
          body: requestBody,
          data,
          isCancellation: false,
          status: notificationCodeForError(error, false),
          error,
          failureStage: "revision_cancellation",
        });
        return res.status(409).json({
          error: "No se puede crear la nueva revisión: las revisiones anteriores siguen activas",
          cancellationTransfer: cancellationResult,
        });
      }

      await client.query("BEGIN");
      transactionStarted = true;
      await client.query(`SET LOCAL search_path TO ${LIVE_SCHEMA}, ${XSI_SCHEMA}, public`);
      const nextNumber = getEntityValue(creationEntities, "WO_H_CREATE_MODIFY", "WOH_NUMBER");
      if (nextNumber) {
        failureStage = "work_order_preparation";
        const base = revisionBase(nextNumber);
        await lockWorkOrderFamily(client, base);
        await validateWorkOrdersModifiable(client, cancellationEntities);
        if (await nextAvailableWorkOrderNumber(client, base) !== nextNumber) {
          throw invalid("Cambió la revisión vigente en EBR mientras se cancelaban las anteriores: " + base);
        }
        await ensureRevisionNotQueued(client, nextNumber);
      }
      data = { ...data, entities: creationEntities };
      // La espera de cancelaciones separa dos transacciones.
      failureStage = "active_formula_check";
      await validateWorkOrderFormula(client, formula);
    }

    // La FK valida que el tipo exista, pero no que la entidad pertenezca al
    // mismo flujo. Esto evita, por ejemplo, una entidad ITEM dentro de WO.
    failureStage = "xsi_catalog_validation";
    await validateTransferEntities(client, data.trtype, data.entities);

    // Desactivado: el alta nunca cambia el estado de las FO.
    // if (formula) {
      // failureStage = "formula_validation";
      // const { formulaCode, productCode } = formula;
      // await client.query(
        // "SELECT pg_advisory_xact_lock(hashtextextended('pharma-fo:' || TRIM($1), 0))",
        // [productCode]
      // );
      // await validateWorkOrderFormula(client, formula);

      // failureStage = "formula_status_update";
      // await client.query(
        // `UPDATE ${LIVE_SCHEMA}.xfp_formuleentete AS f
         // SET etat = 'A'
         // WHERE TRIM(f.codeproduit) = TRIM($1)
           // AND TRIM(f.codeformule) <> TRIM($2)
           // AND TRIM(f.etat) = 'V'`,
        // [productCode, formulaCode]
      // );
    // }

    failureStage = "xsi_insert";
    await client.query("SET LOCAL lock_timeout = '5s'");

    // Bloquea escritores concurrentes mientras calculamos MAX(id) y
    // cargamos transferencia, entidades y valores.
    await client.query(`
      LOCK TABLE
        ${XSI_SCHEMA}.importtransfers,
        ${XSI_SCHEMA}.importentities,
        ${XSI_SCHEMA}.importvalues
      IN SHARE ROW EXCLUSIVE MODE
    `);

    const transferId = await nextId(client, "importtransfers");
    let entityId = BigInt(await nextId(client, "importentities"));
    let valueId = BigInt(await nextId(client, "importvalues"));

    await client.query(
      `
      INSERT INTO ${XSI_SCHEMA}.importtransfers
        (id, trtype, mode_, filler, datetrans, description)
      VALUES
        ($1, $2, $3, $4, CURRENT_TIMESTAMP, $5)
      `,
      [
        transferId,
        data.trtype,
        data.mode_,
        data.filler,
        data.description,
      ]
    );

    const createdEntities = [];
    const entitiesWithIds = data.entities.map((entity) => {
      const id = entityId.toString();
      entityId += 1n;
      return { ...entity, id };
    });
    const header = entitiesWithIds.find(
      (entity) => entity.entitytype === "WO_H_CREATE_MODIFY"
    );

    // WO_C_CREATE_MODIFY se vincula a la entidad cabecera por medio de
    // importentities.filler. El filler recibido del cliente no se usa para
    // este vínculo: debe apuntar siempre al id generado para la cabecera de
    // la misma transferencia.
    const entityRecords = entitiesWithIds.map((entity) => ({
      ...entity,
      filler:
        entity.entitytype === "WO_C_CREATE_MODIFY" && header
          ? header.id
          : entity.filler,
    }));

    for (const entity of entityRecords) {
      const currentEntityId = entity.id;

      await client.query(
        `
        INSERT INTO ${XSI_SCHEMA}.importentities
          (
            id, transferid, entitytype, status,
            datecreation, datestatus, error, errordescription, errorsource,
            numberofattemps, filler
          )
        VALUES
          ($1, $2, $3, $4, CURRENT_TIMESTAMP,
           NULL, NULL, NULL, NULL, 0, $5)
        `,
        [
          currentEntityId,
          transferId,
          entity.entitytype,
          entity.status,
          entity.filler,
        ]
      );

      const createdValues = [];

      for (const value of entity.values) {
        const currentValueId = valueId.toString();
        valueId += 1n;

        await client.query(
          `
          INSERT INTO ${XSI_SCHEMA}.importvalues
            (id, transferid, entityid, valuename, filler, tip)
          VALUES
            ($1, $2, $3, $4, $5, $6)
          `,
          [
            currentValueId,
            transferId,
            currentEntityId,
            value.valuename,
            value.filler,
            value.tip,
          ]
        );

        createdValues.push({
          id: currentValueId,
          valuename: value.valuename,
        });
      }

      createdEntities.push({
        id: currentEntityId,
        transferid: transferId,
        entitytype: entity.entitytype,
        status: entity.status,
        filler: entity.filler,
        values: createdValues,
      });
    }

    // Se hace antes del COMMIT para que o se confirmen juntas la transferencia
    // y su orden de ejecución, o no se confirme ninguna de las dos.
    // Encola la ejecuciÃ³n nativa de Opcenter dentro de la misma transacciÃ³n.
    // Si no se puede crear la ejecuciÃ³n, tampoco se confirma la transferencia.
    failureStage = "opcenter_script_queue";
    const scriptExecution = await requestOpcenterScript(client, data.trtype);

    failureStage = "database_commit";
    await client.query("COMMIT");
    transactionStarted = false;

    return acknowledgeWorkOrder(res, {
      body: requestBody,
      data,
      isCancellation,
      status: "pending",
      transferId,
    });
  } catch (error) {
    if (transactionStarted) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackError) {
        console.error("Falló el ROLLBACK:", rollbackError);
      }
    }

    console.error("Error al crear importación:", error);

    return acknowledgeWorkOrder(res, {
      body: requestBody,
      data,
      isCancellation,
      status: notificationCodeForError(error, isCancellation),
      error,
      failureStage,
    });

    if (error.status) {
      return res.status(error.status).json({ error: error.message });
    }

    if (error.code === "23503") {
      return res.status(400).json({
        error: "Un tipo, estado o nombre de valor no existe en su catálogo",
        constraint: error.constraint,
      });
    }

    if (error.code === "23505") {
      return res.status(409).json({
        error: "Conflicto de ID o restricción UNIQUE",
        constraint: error.constraint,
      });
    }

    if (error.code === "55P03") {
      return res.status(503).json({
        error: "No se pudo obtener el bloqueo de las tablas en 5 segundos",
      });
    }

    return res.status(500).json({
      diagnostic: diagnostic(error),
      error: "No se pudo crear la importación",
    });
  } finally {
    if (client) client.release();
  }
});

app.get("/health", async (_req, res) => {
  try {
    await pool.query("SELECT 1");
    res.json({ status: "ok" });
  } catch {
    res.status(503).json({ status: "database_unavailable" });
  }
});

app.use((error, _req, res, _next) => {
  if (error?.type === "entity.too.large") {
    return res.status(413).json({ error: "El cuerpo supera el límite de 64 KB" });
  }
  if (error instanceof SyntaxError && "body" in error) {
    return res.status(400).json({ error: "JSON inválido" });
  }
  console.error("Error HTTP:", error?.message);
  return res.status(500).json({ error: "Error interno" });
});

const port = Number(process.env.PORT || 3000);
const bindHost = process.env.BIND_HOST || "0.0.0.0";
const server = createServer(app);
server.listen(port, bindHost, () => {
  writeIntegrationLog("opcenter_schema_config", opcenterSchemas);
  if (NOTIFICATION_SERVICE_URL && process.env.OPCENTER_LIVE_SCHEMA && process.env.OPCENTER_XSI_SCHEMA) {
    require("./material-worker").start({
      buffer: materialBuffer, pool, live: LIVE_SCHEMA, xsi: XSI_SCHEMA,
      units: loadUnitEquivalences, insert: createImportTransfer, log: writeIntegrationLog
    });
  }
  console.log(`API escuchando en http://${bindHost}:${port}`);
});
server.requestTimeout = 30_000;
server.headersTimeout = 15_000;
server.keepAliveTimeout = 5_000;
server.maxHeadersCount = 100;
