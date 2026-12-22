require('dotenv').config({ path: require('node:path').join(__dirname, '.env') });

const express = require('express');
const fs = require('node:fs/promises');
const path = require('node:path');
const jwt = require('jsonwebtoken');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const { create } = require('xmlbuilder2');
const { createServer } = require('./tls');

const app = express();
const PORT = Number(process.env.PORT) || 3400;
const BIND_HOST = process.env.BIND_HOST || '127.0.0.1';
const XML_PATH = path.join(__dirname, 'TemporaryRevision.xml');
const MESSAGE_IDS_PATH = path.join(__dirname, 'WorkOrderMessageIds.json');
const SERVICE_CLIENT_ID = process.env.SERVICE_CLIENT_ID || '';
const SERVICE_CLIENT_SECRET = process.env.SERVICE_CLIENT_SECRET || '';
const SERVICE_JWT_ISSUER = process.env.SERVICE_JWT_ISSUER || 'pharma-integration';
const SERVICE_JWT_AUDIENCE = process.env.SERVICE_JWT_AUDIENCE || 'pharma-services';

if (!SERVICE_CLIENT_ID || Buffer.byteLength(SERVICE_CLIENT_SECRET) < 32) {
  throw new Error('Faltan SERVICE_CLIENT_ID o SERVICE_CLIENT_SECRET en el entorno');
}

app.disable('x-powered-by');
app.use(helmet({ contentSecurityPolicy: false }));
app.use(rateLimit({
  windowMs: 60 * 1000,
  limit: 120,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  handler: (_req, res) => res.status(429).json({ ok: false, message: 'Demasiadas solicitudes.' }),
}));
app.use(express.json({ limit: '64kb', strict: true }));

function requireServiceJwt(req, res, next) {
  const authorization = req.get('authorization') || '';
  const [scheme, token] = authorization.split(' ');

  if (scheme !== 'Bearer' || !token) {
    return res.status(401).json({ ok: false, message: 'Falta el token de servicio.' });
  }

  try {
    const payload = jwt.verify(token, SERVICE_CLIENT_SECRET, {
      algorithms: ['HS256'],
      issuer: SERVICE_JWT_ISSUER,
      audience: SERVICE_JWT_AUDIENCE,
    });

    if (payload.client_id !== SERVICE_CLIENT_ID) {
      return res.status(403).json({ ok: false, message: 'Client ID de servicio inválido.' });
    }
    return next();
  } catch (error) {
    return res.status(401).json({ ok: false, message: 'Token de servicio inválido o expirado.' });
  }
}

// Serializa las operaciones para evitar perder cambios si llegan dos requests
// al mismo tiempo.
let xmlOperation = Promise.resolve();

function withXmlLock(operation) {
  const result = xmlOperation.then(operation);
  xmlOperation = result.catch(() => undefined);
  return result;
}

function requiredString(value, field) {
  if (typeof value !== 'string' || value.trim() === '') {
    const error = new Error(`El campo '${field}' es obligatorio y debe ser texto.`);
    error.statusCode = 400;
    throw error;
  }
  return value.trim();
}

function readValue(node, name) {
  const value = node?.[name];
  return typeof value === 'string' ? value : value == null ? '' : String(value);
}

async function readTemporaryRevisions() {
  let xml;
  try {
    xml = await fs.readFile(XML_PATH, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    xml = '<?xml version="1.0" encoding="UTF-8"?><TemporaryRevisions/>';
  }

  const document = create(xml);
  const root = document.root();
  const revisionNodes = Array.from(root.node.childNodes || [])
    .filter((node) => node.nodeName === 'TemporaryRevision');

  return {
    document,
    root,
    revisions: revisionNodes.map((node) => {
      const children = {};
      for (const child of node.childNodes || []) {
        if (child.nodeType === 1) children[child.nodeName] = child.textContent || '';
      }
      return { node, data: children };
    }),
  };
}

async function writeTemporaryRevisions(document) {
  const temporaryPath = `${XML_PATH}.tmp`;
  await fs.writeFile(temporaryPath, document.end({ prettyPrint: true }), 'utf8');
  await fs.rename(temporaryPath, XML_PATH);
}

async function readWorkOrderMessageIds() {
  try {
    return new Map(Object.entries(JSON.parse(await fs.readFile(MESSAGE_IDS_PATH, 'utf8'))));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return new Map();
  }
}

async function rememberWorkOrderMessageId(body, revision) {
  if (revision.status !== 'pending' || typeof body.qadWorkOrderNumber !== 'string') return;
  const qadWorkOrderNumber = requiredString(body.qadWorkOrderNumber, 'qadWorkOrderNumber');
  if (qadWorkOrderNumber.length > 8 || !revision.OT.startsWith(qadWorkOrderNumber)) {
    const error = new Error('La OT de QAD debe tener hasta ocho caracteres y coincidir con la base de EBR.');
    error.statusCode = 400;
    throw error;
  }
  const mappings = await readWorkOrderMessageIds();
  if (mappings.has(revision.OT)) return;
  mappings.set(revision.OT, { messageID: revision.messageID, qadWorkOrderNumber });
  const temp = MESSAGE_IDS_PATH + '.tmp';
  await fs.writeFile(temp, JSON.stringify(Object.fromEntries(mappings), null, 2), 'utf8');
  await fs.rename(temp, MESSAGE_IDS_PATH);
}

function appendRevision(root, revision) {
  const element = root.ele('TemporaryRevision');
  element.ele('messageID').txt(revision.messageID).up();
  element.ele('OT').txt(revision.OT).up();
  element.ele('status').txt(revision.status).up();
  element.ele('datetime').txt(revision.datetime).up();
  element.ele('messageDetail').txt(revision.messageDetail).up();
  element.ele('retryCount').txt('0').up();
  if (revision.eventId) element.ele('eventId').txt(revision.eventId).up();
  if (revision.qadBatchCode) element.ele('qadBatchCode').txt(revision.qadBatchCode).up();
  if (revision.ebrBatchCode) element.ele('ebrBatchCode').txt(revision.ebrBatchCode).up();
  if (revision.xsiTransferId) element.ele('xsiTransferId').txt(revision.xsiTransferId).up();
  if (revision.cancellationTargets) element.ele('cancellationTargets').txt(revision.cancellationTargets).up();
  element.up();
}

function getRevisionData(body) {
  const xsiTransferId = body.xsiTransferId;
  if (xsiTransferId !== undefined && (typeof xsiTransferId !== 'string' || !/^\d{1,19}$/.test(xsiTransferId))) {
    const error = new Error('xsiTransferId inválido.');
    error.statusCode = 400;
    throw error;
  }
  const batch = body.qadBatchCode !== undefined || body.ebrBatchCode !== undefined
    ? {
        qadBatchCode: requiredString(body.qadBatchCode, 'qadBatchCode'),
        ebrBatchCode: requiredString(body.ebrBatchCode, 'ebrBatchCode'),
      }
    : {};
  let cancellationTargets;
  if (body.cancellationTargets !== undefined) {
    if (!Array.isArray(body.cancellationTargets) || body.cancellationTargets.length === 0) {
      const error = new Error('cancellationTargets debe contener al menos una revisión.');
      error.statusCode = 400;
      throw error;
    }
    cancellationTargets = JSON.stringify(body.cancellationTargets.map((target) => ({
      OT: requiredString(target?.OT, 'cancellationTargets.OT'),
      index: requiredString(target?.index, 'cancellationTargets.index'),
    })));
  }
  return {
    ...batch,
    ...(xsiTransferId && { xsiTransferId }),
    ...(cancellationTargets && { cancellationTargets }),
    messageID: requiredString(body.messageID, 'messageID'),
    OT: requiredString(body.OT, 'OT'),
    status: typeof body.status === 'string' ? body.status : '',
    messageDetail: typeof body.messageDetail === 'string' ? body.messageDetail : '',
    datetime: requiredString(String(body.datetime ?? ''), 'datetime'),
  };
}

app.post('/temporary-revision', requireServiceJwt, async (req, res, next) => {
  try {
    const revision = getRevisionData(req.body || {});

    const result = await withXmlLock(async () => {
      await rememberWorkOrderMessageId(req.body, revision);
      const { document, root, revisions } = await readTemporaryRevisions();
      const existing = revisions.find(({ data }) =>
        !data.eventId && data.messageID === revision.messageID && data.OT === revision.OT,
      );

      if (existing) {
        for (const field of ['messageID', 'OT', 'status', 'datetime', 'messageDetail', 'qadBatchCode', 'ebrBatchCode', 'cancellationTargets', 'xsiTransferId']) {
          if (revision[field] === undefined) continue;
          const fieldNode = Array.from(existing.node.childNodes || []).find(
            (child) => child.nodeType === 1 && child.nodeName === field,
          );
          if (fieldNode) fieldNode.textContent = revision[field];
          else existing.node.appendChild(create().ele(field).txt(revision[field]).node);
        }
        await writeTemporaryRevisions(document);
        return { action: 'updated', revision };
      }

      appendRevision(root, revision);
      await writeTemporaryRevisions(document);
      return { action: 'created', revision };
    });

    res.status(result.action === 'created' ? 201 : 200).json({ ok: true, ...result });
  } catch (error) {
    next(error);
  }
});

const IF2_STATES = Object.freeze({
  C: ['3201', 'Creada'],
  N: ['3202', 'Cancelada'],
  L: ['3203', 'Lanzada'],
  F: ['3204', 'En ejecución'],
  E: ['3205', 'Cerrada'],
  S: ['3205', 'Cerrada'],
});

function stateDetail(qadOT, OT, state) {
  return `La Orden ${qadOT} en la version  ${OT} pasó al estado  ${IF2_STATES[state][1]} (${state}).`;
}

app.post('/work-order-state', requireServiceJwt, async (req, res, next) => {
  try {
    const body = req.body || {};
    const OT = requiredString(body.OT, 'OT');
    const previous = typeof body.previousState === 'string' ? body.previousState.trim() : '';
    const state = requiredString(body.state, 'state');
    const eventId = requiredString(body.eventId, 'eventId');
    const datetime = requiredString(body.datetime, 'datetime');
    const transition = previous + '->' + state;
    // Los eventos anteriores sin OT de QAD se conservan sin generar SOAP.
    const outbound = body.interface === 'INTERFAZ-2';
    const qadOT = outbound && body.qadWorkOrderNumber != null ? requiredString(body.qadWorkOrderNumber, 'qadWorkOrderNumber') : '';
    const code = Object.hasOwn(IF2_STATES, state) ? IF2_STATES[state][0] : null;
    if (outbound && !/^320[1-5]$/.test(code)) {
      return res.status(400).json({ ok: false, message: 'Codigo de interfaz 2 invalido' });
    }
    if (previous === state) {
      return res.status(200).json({ ok: true, action: 'ignored', transition });
    }

    const result = await withXmlLock(async () => {
      const { document, root, revisions } = await readTemporaryRevisions();
      const existing = revisions.find(({ data }) => data.eventId === eventId);
      if (existing) {
        const {data,node} = existing;
        if (!outbound || !qadOT || data.messageID || data.interface !== 'INTERFAZ-2' ||
            data.OT !== OT || data.state !== state) return 'duplicate';
        for (const [name,value] of Object.entries({
          messageID:qadOT, messageDetail:stateDetail(qadOT,OT,state)
        })) node.appendChild(create().ele(name).txt(value).node);
        await writeTemporaryRevisions(document);
        return 'resolved';
      }
      const element = root.ele('TemporaryRevision');
      element.ele('OT').txt(OT);
      element.ele('state').txt(state);
      if (outbound) {
        element.ele('interface').txt('INTERFAZ-2');
        element.ele('status').txt(code);
        if (qadOT) {
          element.ele('messageID').txt(qadOT);
          element.ele('messageDetail').txt(stateDetail(qadOT, OT, state));
        }
        element.ele('retryCount').txt('0');
      }
      element.ele('eventId').txt(eventId);
      element.ele('datetime').txt(datetime);
      await writeTemporaryRevisions(document);
      return 'created';
    });

    return res.status(result === 'created' ? 201 : 200).json({ ok: true, action: result });
  } catch (error) {
    return next(error);
  }
});

app.patch('/temporary-revision/xsi-error', requireServiceJwt, async (req, res, next) => {
  try {
    const body = req.body || {};
    const messageID = requiredString(body.messageID, 'messageID');
    const OT = requiredString(body.OT, 'OT');
    const { xsiTransferId, messageDetail } = body;
    if (typeof xsiTransferId !== 'string' || !/^\d{1,19}$/.test(xsiTransferId) ||
        typeof messageDetail !== 'string' || !messageDetail.trim()) {
      return res.status(400).json({ ok: false, message: 'Faltan la transferencia XSI o la descripción del error.' });
    }
    const updated = await withXmlLock(async () => {
      const { document, revisions } = await readTemporaryRevisions();
      const entry = revisions.find(({ data }) =>
        !data.eventId && data.messageID === messageID && data.OT === OT &&
        data.xsiTransferId === xsiTransferId && data.status === 'pending',
      );
      if (!entry) return false;
      for (const [field, value] of Object.entries({ status: '2506', messageDetail })) {
        const child = Array.from(entry.node.childNodes).find((node) => node.nodeName === field);
        if (child) child.textContent = value;
        else entry.node.appendChild(create().ele(field).txt(value).node);
      }
      await writeTemporaryRevisions(document);
      return true;
    });
    return res.status(updated ? 200 : 404).json({ ok: updated });
  } catch (error) {
    return next(error);
  }
});

app.patch('/temporary-revision', requireServiceJwt, async (req, res, next) => {
  try {
    const body = req.body || {};
    const messageID = requiredString(body.messageID, 'messageID');
    const OT = requiredString(body.OT, 'OT');
    const eventId = body.eventId || '';
    const { retryCount, retryExhausted, qadDelivered, status, messageDetail } = body;
    if (!Number.isInteger(retryCount) || retryCount < 0 || retryCount > 5 ||
        typeof retryExhausted !== 'boolean' || typeof qadDelivered !== 'boolean') {
      return res.status(400).json({ ok: false, message: 'Datos de reintento inválidos.' });
    }
    if (status !== undefined && (status !== '2507' || !retryExhausted || qadDelivered ||
      typeof messageDetail !== 'string' || !messageDetail.trim())) {
      return res.status(400).json({ ok: false, message: 'Estado de rechazo de QAD inválido.' });
    }
    const updated = await withXmlLock(async () => {
      const { document, revisions } = await readTemporaryRevisions();
      const match = revisions.find(({ data }) =>
        data.messageID === messageID && data.OT === OT && (data.eventId || '') === eventId,
      );
      if (!match) return false;
      const fields = { retryCount, retryExhausted, qadDelivered };
      if (status === '2507') Object.assign(fields, { status, messageDetail });
      for (const [field, value] of Object.entries(fields)) {
        const child = Array.from(match.node.childNodes).find((node) => node.nodeName === field);
        if (child) child.textContent = String(value);
        else match.node.appendChild(create().ele(field).txt(String(value)).node);
      }
      await writeTemporaryRevisions(document);
      return true;
    });
    return res.status(updated ? 200 : 404).json({ ok: updated });
  } catch (error) {
    return next(error);
  }
});

app.delete('/temporary-revision', requireServiceJwt, async (req, res, next) => {
  try {
    const messageID = requiredString(req.body?.messageID, 'messageID');
    const OT = requiredString(req.body?.OT, 'OT');
    const eventId = req.body?.eventId || '';

    const result = await withXmlLock(async () => {
      const { document, revisions } = await readTemporaryRevisions();
      const matches = revisions.filter(({ data }) =>
        data.messageID === messageID && data.OT === OT && (data.eventId || '') === eventId,
      );

      if (matches.length === 0) return { deleted: false };

      for (const match of matches) match.node.parentNode.removeChild(match.node);
      await writeTemporaryRevisions(document);
      return { deleted: true };
    });

    if (!result.deleted) {
      return res.status(404).json({ ok: false, message: 'TemporaryRevision no encontrado.' });
    }
    return res.status(200).json({ ok: true, message: 'TemporaryRevision eliminado.' });
  } catch (error) {
    return next(error);
  }
});

app.get('/health', (_req, res) => res.status(200).json({ status: 'ok' }));

app.use((error, req, res, next) => {
  if (error instanceof SyntaxError && error.status === 400 && 'body' in error) {
    return res.status(400).json({ ok: false, message: 'El body debe contener JSON válido.' });
  }
  const statusCode = error.statusCode || 500;
  console.error(error);
  return res.status(statusCode).json({
    ok: false,
    message: statusCode === 500 ? 'Error interno del servidor.' : error.message,
  });
});

const server = createServer(app);
server.listen(PORT, BIND_HOST, () => {
  console.log(`Servicio escuchando en http://${BIND_HOST}:${PORT}`);
  console.log(`XML utilizado: ${XML_PATH}`);
});
server.requestTimeout = 30_000;
server.headersTimeout = 15_000;
server.keepAliveTimeout = 5_000;
