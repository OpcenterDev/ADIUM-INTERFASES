const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const path = require('node:path');

const enabled = String(process.env.ENABLE_HTTPS || 'false').toLowerCase() === 'true';

function createServer(app) {
  if (!enabled) return http.createServer(app);

  const keyPath = path.resolve(process.env.HTTPS_KEY_PATH || path.join(__dirname, 'certs', 'server.key'));
  const certPath = path.resolve(process.env.HTTPS_CERT_PATH || path.join(__dirname, 'certs', 'server.crt'));
  if (!fs.existsSync(keyPath) || !fs.existsSync(certPath)) {
    throw new Error(`HTTPS habilitado, pero faltan certificados: ${keyPath} / ${certPath}`);
  }
  return https.createServer({ key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) }, app);
}

module.exports = { enabled, createServer };
