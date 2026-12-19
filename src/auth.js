import { getSessionSecret } from './db.js';
import { base64UrlDecode, base64UrlEncode, randomToken } from './util.js';

const COOKIE_NAME = 'cfmail_session';
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const PBKDF2_ITERATIONS = 100000;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

async function derivePasswordHash(password, saltBytes) {
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    encoder.encode(password),
    'PBKDF2',
    false,
    ['deriveBits'],
  );
  const bits = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt: saltBytes,
      iterations: PBKDF2_ITERATIONS,
      hash: 'SHA-256',
    },
    keyMaterial,
    256,
  );
  return base64UrlEncode(new Uint8Array(bits));
}

export async function hashPassword(password) {
  const salt = randomToken(16);
  const hash = await derivePasswordHash(password, base64UrlDecode(salt));
  return { salt, hash };
}

export async function verifyPassword(password, salt, expectedHash) {
  if (typeof password !== 'string' || !salt || !expectedHash) return false;
  try {
    const actualHash = await derivePasswordHash(password, base64UrlDecode(salt));
    return timingSafeEqual(actualHash, expectedHash);
  } catch {
    return false;
  }
}

function timingSafeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function signPayload(secret, payload) {
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(payload));
  return base64UrlEncode(new Uint8Array(signature));
}

function cookieSecuritySuffix(request) {
  try {
    return new URL(request.url).protocol === 'https:' ? '; Secure' : '';
  } catch {
    return '; Secure';
  }
}

export async function createSessionCookie(request, env, user) {
  const secret = await getSessionSecret(env);
  const payload = base64UrlEncode(
    encoder.encode(JSON.stringify({ uid: user.id, exp: Date.now() + SESSION_TTL_MS })),
  );
  const signature = await signPayload(secret, payload);
  const token = `${payload}.${signature}`;
  const maxAge = Math.floor(SESSION_TTL_MS / 1000);
  return `${COOKIE_NAME}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${cookieSecuritySuffix(request)}`;
}

export function clearSessionCookie(request) {
  return `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${cookieSecuritySuffix(request)}`;
}

function getCookieValue(request, name) {
  const header = request.headers.get('Cookie') || '';
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index === -1) continue;
    const key = part.slice(0, index).trim();
    if (key === name) return part.slice(index + 1).trim();
  }
  return '';
}

export async function getSessionUser(request, env) {
  const token = getCookieValue(request, COOKIE_NAME);
  if (!token) return null;

  const dot = token.lastIndexOf('.');
  if (dot <= 0) return null;
  const payload = token.slice(0, dot);
  const signature = token.slice(dot + 1);

  try {
    const secret = await getSessionSecret(env);
    const expected = await signPayload(secret, payload);
    if (!timingSafeEqual(signature, expected)) return null;

    const data = JSON.parse(decoder.decode(base64UrlDecode(payload)));
    if (!data || typeof data.uid !== 'number' || typeof data.exp !== 'number') return null;
    if (data.exp < Date.now()) return null;

    const user = await env.DB
      .prepare('SELECT id, username, is_admin, created_at FROM users WHERE id = ?')
      .bind(data.uid)
      .first();
    return user || null;
  } catch {
    return null;
  }
}
