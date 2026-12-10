import crypto from 'node:crypto';
import { db, cleanExpiredSessions } from './db.js';

export const SESSION_COOKIE_NAME = 'sara_admin_session';
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

const loginAttempts = new Map();
const RATE_WINDOW_MS = 15 * 60 * 1000;
const MAX_FAILED_ATTEMPTS = 15;

export function getEnvAdminConfig() {
  const email = (process.env.ADMIN_EMAIL || '').trim().toLowerCase();
  const password = process.env.ADMIN_PASSWORD || '';
  const configured = Boolean(email && password);
  return { configured, email, password };
}

export function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

export function verifyPasswordHash(password, stored) {
  if (!stored || !stored.includes(':')) return false;
  const [salt, hexHash] = stored.split(':');
  if (!salt || !hexHash) return false;
  const derived = crypto.scryptSync(password, salt, 64);
  const expected = Buffer.from(hexHash, 'hex');
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

function timingSafeStringEqual(a, b) {
  const hashA = crypto.createHash('sha256').update(String(a)).digest();
  const hashB = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

export function hashSessionToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

export function parseCookies(cookieHeader) {
  const result = {};
  if (!cookieHeader || typeof cookieHeader !== 'string') return result;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    try {
      result[key] = decodeURIComponent(val);
    } catch {
      result[key] = val;
    }
  }
  return result;
}

export function getAdminAuthStatus() {
  const envCfg = getEnvAdminConfig();
  if (envCfg.configured) {
    return { mode: 'env', needsSetup: false };
  }
  const existing = db.prepare('SELECT email FROM admin_credentials WHERE id = 1').get();
  if (existing) {
    return { mode: 'local_account', needsSetup: false };
  }
  return { mode: 'needs_setup', needsSetup: true };
}

export function getClientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.trim()) {
    return fwd.split(',')[0].trim();
  }
  return req.ip || req.socket?.remoteAddress || 'unknown';
}

export function checkRateLimit(req) {
  const ip = getClientIp(req);
  const now = Date.now();
  const entry = loginAttempts.get(ip);
  if (!entry || now > entry.resetAt) {
    return { allowed: true };
  }
  if (entry.count >= MAX_FAILED_ATTEMPTS) {
    return { allowed: false, retryAfterSec: Math.ceil((entry.resetAt - now) / 1000) };
  }
  return { allowed: true };
}

export function recordFailedAttempt(req) {
  const ip = getClientIp(req);
  const now = Date.now();
  const entry = loginAttempts.get(ip);
  if (!entry || now > entry.resetAt) {
    loginAttempts.set(ip, { count: 1, resetAt: now + RATE_WINDOW_MS });
  } else {
    entry.count += 1;
  }
}

export function clearFailedAttempts(req) {
  const ip = getClientIp(req);
  loginAttempts.delete(ip);
}

export function verifyAdminCredentials(emailInput, passwordInput) {
  const email = String(emailInput || '').trim().toLowerCase();
  const password = String(passwordInput || '');
  if (!email || !password) return null;

  const envCfg = getEnvAdminConfig();
  if (envCfg.configured) {
    const emailMatch = timingSafeStringEqual(email, envCfg.email);
    const passMatch = timingSafeStringEqual(password, envCfg.password);
    return emailMatch && passMatch ? envCfg.email : null;
  }

  const row = db.prepare('SELECT email, password_hash FROM admin_credentials WHERE id = 1').get();
  if (!row) return null;
  const emailMatch = timingSafeStringEqual(email, row.email.toLowerCase());
  const passMatch = verifyPasswordHash(password, row.password_hash);
  return emailMatch && passMatch ? row.email : null;
}

export function setupFirstAdminAccount(emailInput, passwordInput) {
  const envCfg = getEnvAdminConfig();
  if (envCfg.configured) {
    return { ok: false, status: 409, error: 'احراز هویت مدیر از طریق تنظیمات سرور فعال است.' };
  }

  const email = String(emailInput || '').trim().toLowerCase();
  const password = String(passwordInput || '');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 160) {
    return { ok: false, status: 400, error: 'لطفاً یک ایمیل معتبر وارد کن.' };
  }
  if (password.length < 8 || password.length > 128) {
    return { ok: false, status: 400, error: 'رمز عبور باید حداقل ۸ کاراکتر باشد.' };
  }

  const passwordHash = hashPassword(password);
  try {
    db.exec('BEGIN IMMEDIATE');
    const existing = db.prepare('SELECT id FROM admin_credentials WHERE id = 1').get();
    if (existing) {
      db.exec('ROLLBACK');
      return { ok: false, status: 409, error: 'حساب مدیر قبلاً ایجاد شده است.' };
    }
    db.prepare('INSERT INTO admin_credentials (id, email, password_hash) VALUES (1, ?, ?)').run(email, passwordHash);
    db.exec('COMMIT');
    return { ok: true, email };
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch {}
    return { ok: false, status: 500, error: 'خطا در ذخیره حساب مدیر.' };
  }
}

export function createAdminSession(email) {
  cleanExpiredSessions();
  const token = crypto.randomBytes(32).toString('hex');
  const tokenHash = hashSessionToken(token);
  const expiresAt = Date.now() + SESSION_TTL_MS;
  db.prepare('INSERT INTO admin_sessions (token_hash, email, expires_at) VALUES (?, ?, ?)').run(
    tokenHash,
    email,
    expiresAt
  );
  return { token, expiresAt };
}

export function getSessionFromRequest(req) {
  const cookies = parseCookies(req.headers.cookie);
  let rawToken = cookies[SESSION_COOKIE_NAME] || '';
  if (!rawToken) {
    const authHeader = req.headers.authorization || '';
    if (authHeader.startsWith('Bearer ')) {
      rawToken = authHeader.slice(7).trim();
    }
  }
  if (!rawToken || rawToken.length < 32) return null;

  const tokenHash = hashSessionToken(rawToken);
  const row = db
    .prepare('SELECT token_hash, email, expires_at FROM admin_sessions WHERE token_hash = ?')
    .get(tokenHash);
  if (!row) return null;

  if (row.expires_at <= Date.now()) {
    db.prepare('DELETE FROM admin_sessions WHERE token_hash = ?').run(tokenHash);
    return null;
  }

  return { tokenHash, email: row.email, expiresAt: row.expires_at };
}

export function invalidateSessionFromRequest(req) {
  const cookies = parseCookies(req.headers.cookie);
  let rawToken = cookies[SESSION_COOKIE_NAME] || '';
  if (!rawToken) {
    const authHeader = req.headers.authorization || '';
    if (authHeader.startsWith('Bearer ')) {
      rawToken = authHeader.slice(7).trim();
    }
  }
  if (rawToken) {
    db.prepare('DELETE FROM admin_sessions WHERE token_hash = ?').run(hashSessionToken(rawToken));
  }
}

function isHttpsRequest(req) {
  if (req.secure) return true;
  const proto = req.headers['x-forwarded-proto'];
  if (typeof proto === 'string' && proto.split(',')[0].trim().toLowerCase() === 'https') {
    return true;
  }
  return false;
}

export function setSessionCookie(req, res, token) {
  const maxAge = Math.floor(SESSION_TTL_MS / 1000);
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    `Max-Age=${maxAge}`,
  ];
  if (isHttpsRequest(req)) {
    parts.push('Secure', 'SameSite=None', 'Partitioned');
  } else {
    parts.push('SameSite=Lax');
  }
  res.setHeader('Set-Cookie', parts.join('; '));
}

export function clearSessionCookie(req, res) {
  const parts = [
    `${SESSION_COOKIE_NAME}=`,
    'Path=/',
    'HttpOnly',
    'Max-Age=0',
  ];
  if (isHttpsRequest(req)) {
    parts.push('Secure', 'SameSite=None', 'Partitioned');
  } else {
    parts.push('SameSite=Lax');
  }
  res.setHeader('Set-Cookie', parts.join('; '));
}

export function verifyCsrfProtection(req) {
  const requestedWith = req.headers['x-requested-with'];
  if (requestedWith === 'SaraGallery') return true;

  const origin = req.headers.origin;
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  if (origin && host) {
    try {
      const parsedOrigin = new URL(origin);
      if (parsedOrigin.host === host) return true;
    } catch {
      return false;
    }
  }
  return false;
}

export function requireAdmin(req, res, next) {
  const mutating = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method);
  if (mutating && !verifyCsrfProtection(req)) {
    return res.status(403).json({ error: 'درخواست نامعتبر (بررسی امنیتی Origin).' });
  }
  const session = getSessionFromRequest(req);
  if (!session) {
    return res.status(401).json({ error: 'دسترسی غیرمجاز. لطفاً ابتدا به عنوان مدیر وارد شوید.' });
  }
  req.adminSession = session;
  next();
}
