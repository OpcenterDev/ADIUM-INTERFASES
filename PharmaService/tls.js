const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const path = require('node:path');
const { Agent } = require('undici');

const enabled = String(process.env.ENABLE_HTTPS || 'false').toLowerCase() === 'true';
const rejectUnauthorized = String(process.env.HTTPS_REJECT_UNAUTHORIZED || 'false').toLowerCase() === 'true';
const dispatcher = enabled && !rejectUnauthorized
  ? new Agent({ connect: { rejectUnauthorized: false } })
  : undefined;

function configuredUrl(value) {
  const url = new URL(value);
  url.protocol = enabled ? 'https:' : 'http:';
  return url.toString().replace(/\/$/, '');
}

function fetchWithTls(url, options) {
  const requestOptions = dispatcher ? { ...options, dispatcher } : options;
  return fetch(configuredUrl(url), requestOptions);
}

function createServer(app) {
  if (!enabled) return http.createServer(app);

  const keyPath = path.resolve(process.env.HTTPS_KEY_PATH || path.join(__dirname, 'certs', 'server.key'));
  const certPath = path.resolve(process.env.HTTPS_CERT_PATH || path.join(__dirname, 'certs', 'server.crt'));
  if (!fs.existsSync(keyPath) || !fs.existsSync(certPath)) {
    throw new Error(`HTTPS habilitado, pero faltan certificados: ${keyPath} / ${certPath}`);
  }
  return https.createServer({ key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) }, app);
}

module.exports = { enabled, configuredUrl, createServer, fetchWithTls };
