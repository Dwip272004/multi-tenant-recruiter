'use strict';
const crypto = require('node:crypto');

const SESSION_DAYS = 14;
const COOKIE = 'mtr_session';

function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const key = crypto.scryptSync(password, salt, 64);
  return `scrypt$${salt.toString('hex')}$${key.toString('hex')}`;
}

function verifyPassword(password, stored) {
  const [alg, saltHex, keyHex] = String(stored).split('$');
  if (alg !== 'scrypt' || !saltHex || !keyHex) return false;
  const key = crypto.scryptSync(password, Buffer.from(saltHex, 'hex'), 64);
  const expected = Buffer.from(keyHex, 'hex');
  return expected.length === key.length && crypto.timingSafeEqual(expected, key);
}

const randomToken = () => crypto.randomBytes(32).toString('base64url');
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function createSession(db, userId) {
  const token = randomToken();
  const expires = new Date(Date.now() + SESSION_DAYS * 864e5).toISOString();
  db.prepare('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)').run(sha256(token), userId, expires);
  return { token, expires };
}

function sessionCookie(token, { secure, clear = false } = {}) {
  const parts = [`${COOKIE}=${clear ? '' : token}`, 'Path=/', 'HttpOnly', 'SameSite=Strict'];
  parts.push(clear ? 'Max-Age=0' : `Max-Age=${SESSION_DAYS * 86400}`);
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

/** Express middleware: attaches req.user (with workspace) when the session cookie is valid. */
function loadUser(db) {
  const q = db.prepare(`
    SELECT u.id, u.workspace_id, u.email, u.name, u.role, u.is_platform_admin, u.active
    FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.token_hash = ? AND s.expires_at > ? AND u.active = 1`);
  return (req, _res, next) => {
    const token = parseCookies(req.headers.cookie)[COOKIE];
    if (token) {
      const user = q.get(sha256(token), new Date().toISOString());
      if (user) {
        req.user = user;
        req.sessionTokenHash = sha256(token);
      }
    }
    next();
  };
}

const ROLE_RANK = { viewer: 0, recruiter: 1, admin: 2, owner: 3 };

function requireRole(minRole) {
  return (req, res, next) => {
    if (!req.user) return res.status(401).json({ error: 'Not signed in' });
    if (ROLE_RANK[req.user.role] < ROLE_RANK[minRole]) return res.status(403).json({ error: 'Insufficient role' });
    next();
  };
}

function requirePlatformAdmin(req, res, next) {
  if (!req.user) return res.status(401).json({ error: 'Not signed in' });
  if (!req.user.is_platform_admin) return res.status(403).json({ error: 'Platform admin only' });
  next();
}

module.exports = {
  COOKIE, ROLE_RANK, hashPassword, verifyPassword, randomToken, sha256,
  createSession, sessionCookie, loadUser, requireRole, requirePlatformAdmin,
};
