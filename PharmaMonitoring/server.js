const fs = require('node:fs/promises');
const syncFs = require('node:fs');
const path = require('node:path');
const { Pool } = require('pg');
const jwt = require('jsonwebtoken');
const { create } = require('xmlbuilder2');
const { fetchWithTls } = require('./tls');

require('dotenv').config({ path: path.join(__dirname, '.env') });
if (!process.env.PGPASSWORD) {
  require('dotenv').config({
    path: path.resolve(__dirname, '../PharmaService/.env'),
    override: false,
  });
}

const requiredEnv = [
  'PGPASSWORD',
  'TEMPORARY_REVISION_XML_PATH',
  'QAD_SOAP_URL',
  'QAD_BUFFER_URL',
  'SERVICE_CLIENT_ID',
  'SERVICE_CLIENT_SECRET',
  'QAD_AUTH_USUARIO',
  'QAD_AUTH_PASSWORD',
  'QAD_AUTH_DNS',
  'QAD_AUTH_SISTEMA',
  'QAD_AUTH_DOMINIO',
];

for (const name of requiredEnv) {
  if (!process.env[name]) throw new Error(`Falta ${name} en el entorno`);
}

const XML_PATH = path.resolve(__dirname, process.env.TEMPORARY_REVISION_XML_PATH);
const QAD_SOAP_URL = process.env.QAD_SOAP_URL;
const QAD_BUFFER_URL = process.env.QAD_BUFFER_URL;
const MONITOR_INTERVAL_MS = Number(process.env.MONITOR_INTERVAL_MS || 30000);
const PENDING_TIMEOUT_MS = Number(process.env.PENDING_TIMEOUT_MS || 600000);
const SERVICE_JWT_ISSUER = process.env.SERVICE_JWT_ISSUER || 'pharma-integration';
const SERVICE_JWT_AUDIENCE = process.env.SERVICE_JWT_AUDIENCE || 'pharma-services';
const MONITOR_LOG_PATH = path.resolve(
  process.env.PHARMA_MONITORING_LOG_PATH || path.join(__dirname, 'logs', 'monitoring.log'),
);

syncFs.mkdirSync(path.dirname(MONITOR_LOG_PATH), { recursive: true });

function writeMonitoringLog(event, details = {}) {
  try {
    syncFs.appendFileSync(
      MONITOR_LOG_PATH,
      `${JSON.stringify({ timestamp: new Date().toISOString(), event, ...details })}\n`,
      'utf8',
    );
  } catch (error) {
    console.error('No se pudo escribir el log de PharmaMonitoring:', error.message);
  }
}

const pool = new Pool({
  host: process.env.PGHOST,
  port: Number(process.env.PGPORT || 5432),
  database: process.env.PGDATABASE,
  user: process.env.PGUSER,
  password: process.env.PGPASSWORD,
  ssl: process.env.PGSSLMODE === 'disable' ? false : { rejectUnauthorized: false },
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
  'OPCENTER_XSI_SCHEMA',
  process.env.OPCENTER_XSI_SCHEMA || 'xsi1234',
);

const processing = new Set();
const retryUpdates = new Map();
const MAX_RETRIES = 5;
let stopped = false;
let stateListener = null;

function serviceAuthorization() {
  const token = jwt.sign(
    { client_id: process.env.SERVICE_CLIENT_ID, scope: 'qadbuffer:write' },
    process.env.SERVICE_CLIENT_SECRET,
    {
      algorithm: 'HS256',
      issuer: SERVICE_JWT_ISSUER,
      audience: SERVICE_JWT_AUDIENCE,
      subject: `service:${process.env.SERVICE_CLIENT_ID}`,
      jwtid: require('node:crypto').randomUUID(),
      expiresIn: '5m',
    },
  );
  return `Bearer ${token}`;
}

function xmlEscape(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function redactSoap(xml) {
  return String(xml || '')
    .replace(/(<(?:[A-Za-z0-9_-]+:)?password\b[^>]*>)[\s\S]*?(<\/(?:[A-Za-z0-9_-]+:)?password>)/gi, '$1[REDACTED]$2')
    .replace(/(<(?:[A-Za-z0-9_-]+:)?token\b[^>]*>)[\s\S]*?(<\/(?:[A-Za-z0-9_-]+:)?token>)/gi, '$1[REDACTED]$2');
}

function soapEnvelope(operationXml) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:urn="urn:qad:ws_ebr:ws_ebr">
  <soapenv:Header/>
  <soapenv:Body>
    ${operationXml}
  </soapenv:Body>
</soapenv:Envelope>`;
}

async function postQadSoap(body, soapAction, delivery) {
  const ebrResult = soapAction === 'ebr_resp' ? {
    mensajeid: delivery.messageID,
    codigomensaje: delivery.status,
    mensajedetalle: delivery.messageDetail,
  } : {};
  writeMonitoringLog('qad_soap_attempt', {
    ...delivery,
    ...ebrResult,
    soapAction,
    url: QAD_SOAP_URL,
    requestXml: redactSoap(body),
  });

  const response = await fetchWithTls(QAD_SOAP_URL, {
    method: 'POST',
    signal: AbortSignal.timeout(15_000),
    headers: {
      'content-type': 'text/xml; charset=utf-8',
      SOAPAction: soapAction,
    },
    body,
  });
  const responseText = await response.text();
  const responseXml = redactSoap(responseText);
  const hasSoapFault = /<(?:[A-Za-z0-9_-]+:)?Fault\b/i.test(responseText);
  writeMonitoringLog('qad_soap_response', {
    ...delivery,
    ...ebrResult,
    soapAction,
    httpStatus: response.status,
    result: response.ok && !hasSoapFault ? 'ok' : 'error',
    responseXml,
  });
  if (!response.ok) {
    throw new Error(`QAD SOAP respondió HTTP ${response.status}: ${responseXml.slice(0, 300)}`);
  }
  if (hasSoapFault) {
    throw new Error(`QAD SOAP devolvió Fault: ${responseXml.slice(0, 500)}`);
  }
  return responseText;
}

async function authenticateQad(delivery) {
  const responseText = await postQadSoap(
    soapEnvelope(`
      <urn:auth>
        <urn:usuario>${xmlEscape(process.env.QAD_AUTH_USUARIO)}</urn:usuario>
        <urn:password>${xmlEscape(process.env.QAD_AUTH_PASSWORD)}</urn:password>
        <urn:dns>${xmlEscape(process.env.QAD_AUTH_DNS)}</urn:dns>
        <urn:sistema>${xmlEscape(process.env.QAD_AUTH_SISTEMA)}</urn:sistema>
        <urn:dominio>${xmlEscape(process.env.QAD_AUTH_DOMINIO)}</urn:dominio>
      </urn:auth>`),
    'auth',
    delivery,
  );

  const tokenMatch = responseText.match(/<(?:[A-Za-z0-9_-]+:)?token\b[^>]*>([^<]+)<\/(?:[A-Za-z0-9_-]+:)?token>/i);
  if (!tokenMatch?.[1]) throw new Error('QAD SOAP no devolvió token de autenticación');
  return tokenMatch[1].trim();
}

function readText(node, name) {
  const child = Array.from(node.childNodes || []).find(
    (candidate) => candidate.nodeType === 1 && candidate.nodeName === name,
  );
  return child?.textContent?.trim() || '';
}

async function readRevisions() {
  const xml = await fs.readFile(XML_PATH, 'utf8');
  const document = create(xml);
  const root = document.root();

  return Array.from(root.node.childNodes || [])
    .filter((node) => node.nodeType === 1 && node.nodeName === 'TemporaryRevision')
    .map((node) => ({
      messageID: readText(node, 'messageID'),
      OT: readText(node, 'OT'),
      status: readText(node, 'status'),
      datetime: readText(node, 'datetime'),
      messageDetail: readText(node, 'messageDetail'),
      eventId: readText(node, 'eventId'),
      interface: readText(node, 'interface'),
      state: readText(node, 'state'),
      cancellationTargets: readText(node, 'cancellationTargets'),
      xsiTransferId: readText(node, 'xsiTransferId'),
      retryCount: Number(readText(node, 'retryCount')) || 0,
      retryExhausted: readText(node, 'retryExhausted') === 'true',
      qadDelivered: readText(node, 'qadDelivered') === 'true',
    }));
}

async function findWorkOrder(OT) {
  const result = await pool.query(
    `
      SELECT TRIM(numof) AS numof, TRIM(etat) AS etat
      FROM ${LIVE_SCHEMA}.xfp_ofentete
      WHERE TRIM(numof) = $1
      LIMIT 1
    `,
    [OT],
  );
  return result.rows[0] || null;
}

async function findXsiImportError(transferId, includeRetry) {
  const { rows } = await pool.query(
    `SELECT TRIM(errordescription) AS description
     FROM ${XSI_SCHEMA}.importentities
     WHERE transferid = $1
       AND (UPPER(TRIM(status)) = 'ERROR'
         OR ($2 AND UPPER(TRIM(status)) = 'RETRY'))
     ORDER BY (UPPER(TRIM(status)) = 'ERROR') DESC,
              (NULLIF(TRIM(errordescription), '') IS NOT NULL) DESC,
              datestatus DESC NULLS LAST, id DESC
     LIMIT 1`,
    [transferId, includeRetry],
  );
  return rows[0]
    ? rows[0].description || 'XSI registró un error de importación sin descripción.'
    : null;
}

async function saveXsiImportError(revision, messageDetail) {
  const url = new URL(QAD_BUFFER_URL);
  url.pathname = url.pathname.replace(/\/$/, '') + '/xsi-error';
  const response = await fetchWithTls(url.href, {
    method: 'PATCH',
    signal: AbortSignal.timeout(10_000),
    headers: {
      'content-type': 'application/json',
      authorization: serviceAuthorization(),
    },
    body: JSON.stringify({
      messageID: revision.messageID,
      OT: revision.OT,
      xsiTransferId: revision.xsiTransferId,
      messageDetail,
    }),
  });
  if (!response.ok && response.status !== 404) {
    throw new Error(`QADBuffer respondió HTTP ${response.status} al guardar el error XSI`);
  }
}

async function getCancellationResult(targets) {
  if (!Array.isArray(targets) || targets.length === 0) throw new Error('Faltan revisiones de cancelación.');
  const { rows } = await pool.query(
    `
      SELECT TRIM(order_header.etat) AS state
      FROM json_to_recordset($1::json) AS requested(ot text, idx text)
      LEFT JOIN ${LIVE_SCHEMA}.xfp_ofentete AS order_header
        ON TRIM(order_header.numof) = requested.ot
       AND TRIM(order_header.indiceof::text) = requested.idx
    `,
    [JSON.stringify(targets.map(({ OT, index }) => ({ ot: OT, idx: index })))],
  );
  if (rows.some(({ state }) => state === 'S')) {
    return { status: '0501', blockedState: 'S' };
  }
  if (rows.some(({ state }) => state === 'E')) return { status: '0501' };
  if (rows.length === targets.length && rows.every(({ state }) => state === 'N')) {
    return { status: '0200' };
  }
  return null;
}

async function sendToQad(delivery) {
  const token = await authenticateQad(delivery);
  const response = await postQadSoap(
    soapEnvelope(`
      <urn:ebr_resp>
        <urn:token>${xmlEscape(token)}</urn:token>
        <urn:dominio>${xmlEscape(process.env.QAD_AUTH_DOMINIO)}</urn:dominio>
        <urn:sistema>${xmlEscape(process.env.QAD_AUTH_SISTEMA)}</urn:sistema>
        <urn:mensajeid>${xmlEscape(delivery.messageID)}</urn:mensajeid>
        <urn:codigomensaje>${xmlEscape(delivery.status)}</urn:codigomensaje>
        <urn:mensajedetalle>${xmlEscape(delivery.messageDetail)}</urn:mensajedetalle>
      </urn:ebr_resp>`),
    'ebr_resp',
    delivery,
  );
  const code = response.match(/<(?:[\w.-]+:)?codigo\b[^>]*>\s*([^<]+?)\s*<\//i)?.[1];
  if (code === '3') {
    const message = response.match(/<(?:[\w.-]+:)?mensaje\b[^>]*>([^<]*)<\//i)?.[1] || '';
    if (/no se encontr[oó] registro en zebrd_det para zebrd_id\s*:/i.test(message)) {
      const error = new Error(`MessageID inexistente en QAD: ${delivery.messageID}`);
      error.bufferStatus = '2507';
      throw error;
    }
    throw new Error('QAD rechazó ebr_resp con código funcional 3.');
  }
}

async function saveRetryState(revision, state) {
  const { messageID, OT, eventId } = revision;
  const response = await fetchWithTls(QAD_BUFFER_URL, {
    method: 'PATCH',
    signal: AbortSignal.timeout(10_000),
    headers: { 'content-type': 'application/json', authorization: serviceAuthorization() },
    body: JSON.stringify({ messageID, OT, eventId, ...state }),
  });
  if (!response.ok && response.status !== 404) {
    throw new Error('QADBuffer respondió HTTP ' + response.status + ' al guardar el reintento.');
  }
  return response.ok;
}

async function deleteFromQadBuffer(revision) {
  const response = await fetchWithTls(QAD_BUFFER_URL, {
    method: 'DELETE',
    signal: AbortSignal.timeout(10_000),
    headers: {
      'content-type': 'application/json',
      authorization: serviceAuthorization(),
    },
    body: JSON.stringify({ messageID: revision.messageID, OT: revision.OT, eventId: revision.eventId }),
  });

  if (!response.ok && response.status !== 404) {
    throw new Error(`QADBuffer respondió HTTP ${response.status} al eliminar`);
  }
}

function describeMonitoringResult(revision, status) {
  if (revision.status === status && revision.messageDetail) return revision.messageDetail;
  switch (status) {
    case '0200': return `${revision.OT} Cancelada con éxito`;
    case '0201': return `${revision.OT} Previamente cancelada`;
    case '0500': return `${revision.OT} No existe en EBR`;
    case '0501': return `${revision.OT} Previamente finalizada en EBR`;
    case '2200': return `${revision.OT} Previamente creada`;
    case '2201': return `${revision.OT} Creada con exito`;
    case '3000': return 'Timeout';
    case '5000': return 'Cancelado por Pharma';
    default: return `${revision.OT} / Código ${status}`;
  }
}

async function notifyAndDelete(revision, status, messageDetail = describeMonitoringResult(revision, status)) {
  const delivery = {
    attemptId: require('node:crypto').randomUUID(),
    messageID: revision.messageID,
    OT: revision.OT,
    ...(revision.eventId && { eventId: revision.eventId }),
    status,
    messageDetail,
  };
  writeMonitoringLog('qad_attempt', delivery);
  await sendToQad(delivery);
  revision.qadDelivered = true;
  await deleteFromQadBuffer(revision);
  writeMonitoringLog('qad_result', {
    ...delivery,
    result: 'sent_and_deleted',
  });
  console.log(`OT ${revision.OT}: notificada con estado ${status} y eliminada del XML.`);
}

async function resolveQadOrder(revision) {
  const {rows} = await pool.query(
    `SELECT DISTINCT btrim(xfield_00) AS qad_ot
       FROM ${LIVE_SCHEMA}.xfp_ofentete
      WHERE btrim(numof)=$1 AND nullif(btrim(xfield_00),'') IS NOT NULL
      LIMIT 2`, [revision.OT]);
  if (rows.length !== 1) {
    writeMonitoringLog('if2_unresolved',{OT:revision.OT,eventId:revision.eventId, matches:rows.length});
    return;
  }
  await forwardWorkOrderState(JSON.stringify({
    interface:'INTERFAZ-2',eventId:revision.eventId,OT:revision.OT,
    state:revision.state,datetime:revision.datetime,qadWorkOrderNumber:rows[0].qad_ot
  }));
}

async function processRevision(revision) {
  if (!revision.OT || !revision.datetime) return;
  if (!revision.messageID && revision.interface !== 'INTERFAZ-2') return;
  const entryKey = JSON.stringify([revision.messageID, revision.OT, revision.eventId]);
  if (revision.retryExhausted && !retryUpdates.has(entryKey)) return;

  const stateEvent = revision.interface === 'INTERFAZ-2';
  if (stateEvent && (!revision.eventId || process.env.QAD_IF2_ENABLED !== 'true')) return;
  const key = stateEvent ? JSON.stringify(['INTERFAZ-2', revision.OT]) : revision.OT;
  if (processing.has(key)) return;
  processing.add(key);

  try {
    if (stateEvent && !revision.messageID) {
      await resolveQadOrder(revision).catch(error => writeMonitoringLog('if2_lookup_error',
        {OT:revision.OT,eventId:revision.eventId,error:error.message}));
      return;
    }
    const pendingUpdate = retryUpdates.get(entryKey);
    if (pendingUpdate) {
      const saved = await saveRetryState(revision, pendingUpdate).catch(() => null);
      if (saved === null) return;
      retryUpdates.delete(entryKey);
      if (!saved) return;
      Object.assign(revision, pendingUpdate);
    }
    if (revision.retryExhausted) return;
    if (revision.qadDelivered) {
      await deleteFromQadBuffer(revision);
      writeMonitoringLog('qad_cleanup_complete', { messageID: revision.messageID, OT: revision.OT });
      return;
    }
    if (revision.status !== 'pending') {
      await notifyAndDelete(revision, revision.status);
      return;
    }

    const isCancellation = Boolean(revision.cancellationTargets);
    const cancellationResult = isCancellation
      ? await getCancellationResult(JSON.parse(revision.cancellationTargets))
      : null;
    if (cancellationResult) {
      const { status, blockedState } = cancellationResult;
      const messageDetail = blockedState === 'S' ? `${revision.OT} No modificable en EBR (estado S)` : undefined;
      await notifyAndDelete(revision, status, messageDetail);
      return;
    }

    const createdAt = Date.parse(revision.datetime);
    if (!Number.isFinite(createdAt)) {
      throw new Error('Datetime inválido en el XML.');
    }
    const timedOut = Date.now() - createdAt >= PENDING_TIMEOUT_MS;
    if (!isCancellation && revision.xsiTransferId) {
      const xsiError = await findXsiImportError(revision.xsiTransferId, timedOut);
      if (xsiError) {
        await saveXsiImportError(revision, xsiError);
        return;
      }
    }

    const workOrder = isCancellation ? null : await findWorkOrder(revision.OT);

    if (workOrder?.etat === 'C') {
      await notifyAndDelete(revision, '2201');
      return;
    }

    if (workOrder?.etat === 'N') {
      await notifyAndDelete(revision, '5000');
      return;
    }

    if (timedOut) {
      await notifyAndDelete(revision, '3000');
      return;
    }

  } catch (error) {
    const missingMessageId = error.bufferStatus === '2507';
    const state = {
      retryCount: Math.min(revision.retryCount + 1, MAX_RETRIES),
      retryExhausted: missingMessageId || revision.retryCount >= MAX_RETRIES,
      qadDelivered: revision.qadDelivered,
      ...(missingMessageId && { status: '2507', messageDetail: error.message }),
    };
    retryUpdates.set(entryKey, state);
    const saved = await saveRetryState(revision, state).catch(() => null);
    if (saved !== null) retryUpdates.delete(entryKey);
    writeMonitoringLog('revision_result', {
      messageID: revision.messageID,
      OT: revision.OT,
      status: state.status || revision.status,
      result: missingMessageId ? 'qad_message_id_not_found' : state.retryExhausted ? 'retry_exhausted' : 'error',
      retryCount: state.retryCount,
      retryStateSaved: saved === true,
      error: error.message,
    });
    console.error(`No se pudo procesar ${revision.OT}:`, error.message);
  } finally {
    processing.delete(key);
  }
}

// Un aviso por secuencia y por ciclo. El SOAP de estados no demora el sondeo de la interfaz 1.
let stateCycleRunning = false;
async function pollStateEvents(revisions) {
  if (stateCycleRunning || process.env.QAD_IF2_ENABLED !== 'true') return;
  stateCycleRunning = true;
  const seen = new Set();
  try {
    for (const entry of revisions) {
      if (stopped) break;
      if (entry.interface !== 'INTERFAZ-2' || entry.retryExhausted || seen.has(entry.OT)) continue;
      seen.add(entry.OT);
      await processRevision(entry);
    }
  } finally {
    stateCycleRunning = false;
  }
}

async function poll() {
  try {
    const revisions = await readRevisions();
    void pollStateEvents(revisions).catch(error => writeMonitoringLog('if2_poll_error',{error:error.message}));
    await Promise.all(revisions.filter(r => r.interface !== 'INTERFAZ-2').map(processRevision));
  } catch (error) {
    if (error.code === 'ENOENT') {
      console.error(`No existe el XML configurado: ${XML_PATH}`);
    } else {
      console.error('No se pudo leer TemporaryRevision.xml:', error.message);
    }
  }

  if (!stopped) setTimeout(poll, MONITOR_INTERVAL_MS);
}

async function listenForWorkOrderStates() {
  let client;
  try {
    client = await pool.connect();
    stateListener = client;
    await new Promise((resolve, reject) => {
      client.once('end', resolve);
      client.once('error', reject);
      client.on('notification', (event) => {
        if (stopped) return;
        if (event.channel === 'qad_if2_estado') {
          if (process.env.QAD_IF2_ENABLED !== 'true') return;
        } else if (event.channel !== 'qad_ot_estado') return;
        void forwardWorkOrderState(event.payload);
      });
      client.query(process.env.QAD_IF2_ENABLED === 'true' ? 'LISTEN qad_if2_estado' : 'LISTEN qad_ot_estado').then(() => {
        writeMonitoringLog('work_order_state_listening');
      }, reject);
    });
  } catch (error) {
    if (!stopped) writeMonitoringLog('work_order_state_listener_error', { error: error.message });
  } finally {
    stateListener = null;
    if (client) client.release(true);
    if (!stopped) setTimeout(() => void listenForWorkOrderStates(), MONITOR_INTERVAL_MS);
  }
}

async function forwardWorkOrderState(payload) {
  let event;
  try {
    event = JSON.parse(payload);
    if (event.interface === 'INTERFAZ-2' && process.env.QAD_IF2_ENABLED !== 'true') return;
    const result = await fetchWithTls(new URL('work-order-state', QAD_BUFFER_URL).href, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: serviceAuthorization() },
      body: JSON.stringify(event),
      signal: AbortSignal.timeout(10_000),
    });
    const reply = await result.json();
    writeMonitoringLog('work_order_state_buffer_result', {
      eventId: event.eventId, OT: event.OT, httpStatus: result.status,
      action: reply.action, error: result.ok ? undefined : reply.message,
    });
  } catch (error) {
    writeMonitoringLog('work_order_state_buffer_error', {
      eventId: event?.eventId, OT: event?.OT, error: error.message,
    });
  }
}

async function shutdown(signal) {
  stopped = true;
  console.log(`Recibido ${signal}; cerrando PharmaMonitoring.`);
  if (stateListener) await stateListener.end().catch(() => {});
  await pool.end();
  process.exit(0);
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));

console.log(`PharmaMonitoring iniciado.`);
console.log(`XML observado: ${XML_PATH}`);
console.log(`Intervalo: ${MONITOR_INTERVAL_MS} ms; timeout pending: ${PENDING_TIMEOUT_MS} ms`);
void poll();
if (process.env.QAD_IF2_ENABLED === 'true' || process.env.QAD_OT_STATUS_LISTEN === 'true') void listenForWorkOrderStates();
