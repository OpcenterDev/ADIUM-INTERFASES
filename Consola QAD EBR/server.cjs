const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const host = '127.0.0.1';
const port = Number(process.env.CONSOLE_PORT || 8317);
const origin = 'http://' + host + ':' + port;
const methods = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);
const blockedHeaders = new Set(['host', 'connection', 'content-length', 'transfer-encoding', 'upgrade', 'expect']);

function reply(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

const server = http.createServer(async (req, res) => {
  if (req.headers.host !== host + ':' + port) return reply(res, 403, { error: 'Host no válido.' });
  if (req.method === 'GET' && req.url === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY' });
    return fs.createReadStream(path.join(__dirname, 'index.html')).pipe(res);
  }
  if (req.method !== 'POST' || req.url !== '/request') return reply(res, 404, { error: 'Ruta no encontrada.' });
  if (req.headers.origin !== origin || req.headers['content-type'] !== 'application/json') {
    return reply(res, 403, { error: 'Solicitud fuera de la consola local.' });
  }

  let request;
  try {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 1024 * 1024) return reply(res, 413, { error: 'La solicitud supera 1 MB.' });
      chunks.push(chunk);
    }
    request = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const url = new URL(request.url);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.origin === origin) {
      throw new Error('Ingresá una URL HTTP o HTTPS del servicio, sin credenciales en la URL.');
    }
    if (!methods.has(request.method)) throw new Error('Método HTTP no válido.');
    const headers = new Headers();
    for (const [name, value] of Object.entries(request.headers || {})) {
      if (blockedHeaders.has(name.toLowerCase())) throw new Error('Encabezado administrado por HTTP: ' + name);
      headers.set(name, value);
    }
    const canSendBody = !['GET', 'HEAD'].includes(request.method);
    const body = canSendBody && request.body ? request.body : undefined;
    if (body) {
      JSON.parse(body);
      if (!headers.has('content-type')) headers.set('Content-Type', 'application/json');
    }
    request = { url, method: request.method, headers, body };
  } catch (error) {
    return reply(res, 400, { error: error.message });
  }

  const start = performance.now();
  try {
    const upstream = await fetch(request.url, {
      method: request.method, headers: request.headers, body: request.body,
      redirect: 'manual', signal: AbortSignal.timeout(30000)
    });
    const parts = [];
    let bytes = 0;
    let truncated = false;
    if (upstream.body) {
      for await (const part of upstream.body) {
        const remaining = 1024 * 1024 - bytes;
        parts.push(Buffer.from(part.subarray(0, remaining)));
        bytes += Math.min(remaining, part.length);
        if (part.length > remaining) { truncated = true; break; }
      }
    }
    return reply(res, 200, {
      status: upstream.status, statusText: upstream.statusText,
      headers: Object.fromEntries(upstream.headers), body: Buffer.concat(parts).toString('utf8'),
      milliseconds: Math.round(performance.now() - start), bytes, truncated
    });
  } catch (error) {
    return reply(res, 502, { error: error.name === 'TimeoutError' || error.name === 'AbortError'
      ? 'El servicio no respondió dentro de 30 segundos.'
      : 'No se pudo conectar con el servicio. ' + (error.cause?.code || error.message) });
  }
});
server.on('error', error => {
  console.error(error.code === 'EADDRINUSE' ? 'Puerto ocupado. Elegí otro con CONSOLE_PORT.' : error.message);
  process.exitCode = 1;
});
server.listen(port, host, () => {
  console.log('Consola QAD EBR: ' + origin);
  if (process.argv.includes('--open') && process.platform === 'win32') {
    require('node:child_process').execFile('explorer.exe', [origin + '/'], { windowsHide: true }, () => {});
  }
});


