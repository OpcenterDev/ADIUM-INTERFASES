const crypto = require("crypto");
const jwt = require("jsonwebtoken");
const rateLimit = require("express-rate-limit");
const helmet = require("helmet");

function requireSecret(name) {
  const value = process.env[name];
  if (!value || Buffer.byteLength(value) < 32) {
    throw new Error(`${name} debe tener al menos 32 bytes aleatorios`);
  }
  return value;
}

function safeEqual(a, b) {
  const left = Buffer.from(a || "");
  const right = Buffer.from(b || "");
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function normalizeIp(ip) {
  return (ip || "").replace(/^::ffff:/, "");
}

function ipv4ToNumber(ip) {
  const parts = ip.split(".");
  if (parts.length !== 4 || parts.some((part) => !/^\d+$/.test(part) || Number(part) > 255)) return null;
  return parts.reduce((value, part) => ((value << 8) | Number(part)) >>> 0, 0);
}

function ipAllowed(ip, whitelist) {
  const normalized = normalizeIp(ip);
  if (whitelist.includes(normalized)) return true;
  const value = ipv4ToNumber(normalized);
  if (value === null) return false;
  return whitelist.some((entry) => {
    const [network, bits] = entry.split("/");
    if (bits === undefined || !/^\d{1,2}$/.test(bits)) return false;
    const prefix = Number(bits);
    const networkValue = ipv4ToNumber(network);
    if (networkValue === null || prefix > 32) return false;
    const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
    return (value & mask) === (networkValue & mask);
  });
}

class TokenService {
  constructor() {
    this.accessSecret = requireSecret("JWT_ACCESS_SECRET");
    this.refreshSecret = requireSecret("JWT_REFRESH_SECRET");
    this.clientId = process.env.OAUTH_CLIENT_ID;
    this.clientSecret = process.env.OAUTH_CLIENT_SECRET;
    if (!this.clientId || !this.clientSecret || Buffer.byteLength(this.clientSecret) < 32) {
      throw new Error("Definí OAUTH_CLIENT_ID y un OAUTH_CLIENT_SECRET de al menos 32 bytes");
    }
    this.issuer = process.env.JWT_ISSUER || "pharmatest-api";
    this.audience = process.env.JWT_AUDIENCE || "pharmatest-clients";
    this.instanceId = crypto.randomUUID();
    this.usedRefresh = new Map();
  }

  mint(clientId) {
    const subject = `client:${clientId}`;
    const accessToken = jwt.sign({ scope: "imports:write", sid: this.instanceId }, this.accessSecret, {
      algorithm: "HS512", issuer: this.issuer, audience: this.audience, subject, expiresIn: "15m", jwtid: crypto.randomUUID(),
    });
    const refreshToken = jwt.sign({ type: "refresh", sid: this.instanceId }, this.refreshSecret, {
      algorithm: "HS512", issuer: this.issuer, audience: this.audience, subject, expiresIn: "7d", jwtid: crypto.randomUUID(),
    });
    return { access_token: accessToken, token_type: "Bearer", expires_in: 900, refresh_token: refreshToken };
  }

  verifyClient(clientId, clientSecret) {
    return safeEqual(clientId, this.clientId) && safeEqual(clientSecret, this.clientSecret);
  }

  refresh(token) {
    const decoded = jwt.verify(token, this.refreshSecret, { algorithms: ["HS512"], issuer: this.issuer, audience: this.audience });
    if (decoded.type !== "refresh" || decoded.sid !== this.instanceId || this.usedRefresh.has(decoded.jti)) throw new Error("Refresh token inválido o ya utilizado");
    this.usedRefresh.set(decoded.jti, decoded.exp * 1000);
    this.prune();
    return this.mint(decoded.sub.replace(/^client:/, ""));
  }

  authenticate(req, res, next) {
    const match = /^Bearer ([A-Za-z0-9._-]+)$/.exec(req.get("authorization") || "");
    if (!match) return res.status(401).json({ error: "Bearer token requerido" });
    try {
      const claims = jwt.verify(match[1], this.accessSecret, { algorithms: ["HS512"], issuer: this.issuer, audience: this.audience });
      if (claims.sid !== this.instanceId || claims.scope !== "imports:write") throw new Error("invalid claims");
      req.auth = claims;
      return next();
    } catch {
      return res.status(401).json({ error: "Access token inválido o vencido" });
    }
  }

  prune() {
    const now = Date.now();
    for (const [id, expiry] of this.usedRefresh) if (expiry <= now) this.usedRefresh.delete(id);
  }
}

function standardLimiter(limit) {
  return rateLimit({ windowMs: 15 * 60 * 1000, limit, standardHeaders: "draft-8", legacyHeaders: false, handler: (_req, res) => res.status(429).json({ error: "Demasiadas solicitudes; reintentá más tarde" }) });
}

function configureSecurity(app) {
  const whitelist = (process.env.IP_WHITELIST || "127.0.0.1,::1").split(",").map((ip) => ip.trim()).filter(Boolean);
  app.disable("x-powered-by");
  app.set("trust proxy", process.env.TRUST_PROXY === "true" ? 1 : false);
  app.use(helmet({ contentSecurityPolicy: false, crossOriginResourcePolicy: { policy: "same-site" } }));
  app.use((req, res, next) => {
    if (!ipAllowed(req.ip, whitelist)) return res.status(403).json({ error: "IP no autorizada" });
    if (process.env.REQUIRE_HTTPS === "true" && req.protocol !== "https") {
      return res.status(400).json({ error: "HTTPS es obligatorio" });
    }
    res.set("Cache-Control", "no-store");
    return next();
  });
  // Límite temporal global para la prueba rápida de carga.
  app.use(standardLimiter(500));
  // Límite temporal para la prueba de saturación de 200 requests.
  return { authLimiter: standardLimiter(10), importLimiter: standardLimiter(250) };
}

module.exports = { TokenService, configureSecurity };
