import nacl from 'tweetnacl';
import { getSetting } from './db.js';
import { HttpError, json } from './util.js';
import { translateText } from './translate.js';

const encoder = new TextEncoder();
const QQ_TOKEN_URL = 'https://bots.qq.com/app/getAppAccessToken';
const QQ_API_BASES = ['https://api.bot.qq.com', 'https://api.sgroup.qq.com'];

let tokenCache = { key: '', token: '', expiresAt: 0 };

export async function getQqConfig(env) {
  const storedAppId = (await getSetting(env, 'qq_app_id', '')).trim();
  const storedSecret = (await getSetting(env, 'qq_client_secret', '')).trim();
  const appId = storedAppId || String(env.QQ_BOT_APP_ID || '').trim();
  const clientSecret = storedSecret || String(env.QQ_BOT_CLIENT_SECRET || '').trim();
  const enabled = (await getSetting(env, 'qq_notify_enabled', '1')) !== '0';
  return {
    appId,
    clientSecret,
    enabled,
    configured: !!(appId && clientSecret),
  };
}

export function maskOpenid(openid) {
  const value = String(openid || '');
  if (value.length <= 8) return value ? '****' : '';
  return `${value.slice(0, 4)}****${value.slice(-4)}`;
}

/* ---------------- Webhook Ed25519 签名 ---------------- */

function seedFromSecret(secret) {
  const bytes = encoder.encode(String(secret || ''));
  if (!bytes.length) throw new Error('QQ 机器人密钥为空');
  const seed = new Uint8Array(32);
  for (let i = 0; i < 32; i++) seed[i] = bytes[i % bytes.length];
  return seed;
}

export function getQqKeyPair(secret) {
  return nacl.sign.keyPair.fromSeed(seedFromSecret(secret));
}

export function signQqValidation(secret, eventTs, plainToken) {
  const keyPair = getQqKeyPair(secret);
  const message = encoder.encode(String(eventTs) + String(plainToken));
  return bytesToHex(nacl.sign.detached(message, keyPair.secretKey));
}

export function verifyQqSignature(secret, timestamp, rawBody, signatureHex) {
  try {
    const keyPair = getQqKeyPair(secret);
    const signature = hexToBytes(signatureHex);
    if (signature.length !== 64) return false;
    const message = encoder.encode(String(timestamp) + String(rawBody));
    return nacl.sign.detached.verify(message, signature, keyPair.publicKey);
  } catch {
    return false;
  }
}

function bytesToHex(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, '0');
  return out;
}

function hexToBytes(hex) {
  const value = String(hex || '').trim();
  if (!value || value.length % 2 !== 0 || /[^0-9a-fA-F]/.test(value)) return new Uint8Array(0);
  const bytes = new Uint8Array(value.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = Number.parseInt(value.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

/* ---------------- 发送 QQ 单聊消息（官方 API） ---------------- */

async function getAccessToken(config) {
  const cacheKey = `${config.appId}:${config.clientSecret}`;
  if (tokenCache.key === cacheKey && tokenCache.token && tokenCache.expiresAt > Date.now()) {
    return tokenCache.token;
  }

  const res = await fetch(QQ_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ appId: config.appId, clientSecret: config.clientSecret }),
  });
  const text = await res.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = null;
  }

  if (!res.ok || !data?.access_token) {
    const detail = data?.message || data?.msg || text.slice(0, 300);
    throw new Error(`获取 QQ access_token 失败（HTTP ${res.status}）：${detail}`);
  }

  const expiresIn = Number.parseInt(String(data.expires_in ?? '7200'), 10) || 7200;
  tokenCache = {
    key: cacheKey,
    token: data.access_token,
    expiresAt: Date.now() + Math.max(60, expiresIn - 120) * 1000,
  };
  return data.access_token;
}

async function postC2CMessage(config, openid, token, body) {
  const path = `/v2/users/${encodeURIComponent(openid)}/messages`;
  const payload = { msg_type: 0, ...body };
  let lastError = null;

  for (const base of QQ_API_BASES) {
    let res;
    try {
      res = await fetch(base + path, {
        method: 'POST',
        headers: {
          Authorization: `QQBot ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
      });
    } catch (err) {
      lastError = new Error(`QQ API 请求异常：${err?.message || err}`);
      continue;
    }

    const text = await res.text();
    let data = null;
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }

    if (res.ok) return data || {};

    const detail = data?.message || data?.msg || text.slice(0, 300);
    lastError = new Error(`QQ 消息发送失败（HTTP ${res.status}）：${detail}`);
    if (res.status === 404) continue;
    throw lastError;
  }

  throw lastError || new Error('QQ 消息发送失败');
}

async function sendC2CMessage(config, openid, body) {
  const token = await getAccessToken(config);
  try {
    return await postC2CMessage(config, openid, token, body);
  } catch (err) {
    // access_token 可能刚好失效，清空缓存后重试一次
    if (/HTTP 401|access_token|token/i.test(String(err?.message || ''))) {
      tokenCache = { key: '', token: '', expiresAt: 0 };
      const freshToken = await getAccessToken(config);
      return await postC2CMessage(config, openid, freshToken, body);
    }
    throw err;
  }
}

export async function sendQqToUser(env, userId, content) {
  const config = await getQqConfig(env);
  if (!config.configured) throw new HttpError(400, '尚未配置 QQ 机器人');
  if (!config.enabled) throw new HttpError(400, 'QQ 通知已关闭');

  const binding = await env.DB
    .prepare('SELECT openid FROM qq_bindings WHERE user_id = ?')
    .bind(userId)
    .first();
  if (!binding?.openid) throw new HttpError(400, '当前账号还没有绑定 QQ');

  await sendC2CMessage(config, binding.openid, {
    content: String(content || '').slice(0, 1800),
  });
}

export async function notifyNewEmail(env, userId, info) {
  try {
    const config = await getQqConfig(env);
    if (!config.configured || !config.enabled) return;

    const binding = await env.DB
      .prepare('SELECT openid FROM qq_bindings WHERE user_id = ?')
      .bind(userId)
      .first();
    if (!binding?.openid) return;

    const subject = info.subject || '(无主题)';
    const rawSnippet = String(info.snippet || '').replace(/\s+/g, ' ').trim();
    const snippet = rawSnippet.slice(0, 120);

    // 翻译主题 + 摘要（失败则保留原文，不影响通知）
    let translated = '';
    try {
      const translationInput = [subject, rawSnippet.slice(0, 300)].filter(Boolean).join('\n');
      translated = (await translateText(env, translationInput)) || '';
    } catch (err) {
      console.error('[qq] translate failed:', err?.message || err);
    }

    const lines = [
      '📬 你有新邮件',
      `收件：${info.toAddr}`,
      `发件：${info.fromAddr || '未知'}`,
      `主题：${subject}`,
    ];
    if (snippet) lines.push(`摘要：${snippet}`);
    if (translated && translated.trim()) {
      lines.push(`翻译：${translated.trim().replace(/\s+/g, ' ').slice(0, 700)}`);
    }

    await sendC2CMessage(config, binding.openid, {
      content: lines.join('\n').slice(0, 1800),
    });
  } catch (err) {
    // 通知失败不能影响收信入库
    console.error('[qq] notify failed:', err?.message || err);
  }
}

/* ---------------- Webhook 回调处理 ---------------- */

export async function handleQqWebhook(request, env, ctx) {
  const config = await getQqConfig(env);
  if (!config.configured) return json({ error: 'QQ 机器人未配置' }, 400);

  const rawBody = await request.text();
  let payload = null;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return json({ error: '请求体不是有效 JSON' }, 400);
  }

  // 回调地址验证（op = 13）：用私钥签名 event_ts + plain_token
  if (payload && payload.op === 13) {
    const plainToken = payload.d?.plain_token;
    const eventTs = payload.d?.event_ts;
    if (!plainToken || !eventTs) return json({ error: '验证请求缺少字段' }, 400);
    const signature = signQqValidation(config.clientSecret, eventTs, plainToken);
    return json({ plain_token: plainToken, signature });
  }

  // 普通事件：校验 Ed25519 签名（timestamp + rawBody）
  const signatureHex = request.headers.get('X-Signature-Ed25519') || '';
  const timestamp = request.headers.get('X-Signature-Timestamp') || '';
  if (!signatureHex || !timestamp || !verifyQqSignature(config.clientSecret, timestamp, rawBody, signatureHex)) {
    return json({ error: '签名校验失败' }, 401);
  }

  if (payload?.t === 'C2C_MESSAGE_CREATE') {
    const task = handleC2CEvent(env, config, payload.d || {}).catch((err) => {
      console.error('[qq] C2C event error:', err?.message || err);
    });
    if (ctx && typeof ctx.waitUntil === 'function') {
      ctx.waitUntil(task);
    } else {
      await task;
    }
  }

  return json({ op: 12, d: 0 });
}

async function handleC2CEvent(env, config, data) {
  const openid = data?.author?.user_openid || data?.author?.id || '';
  const content = String(data?.content || '').trim();
  const msgId = data?.id || '';
  if (!openid) return;

  const match = content.match(/^(?:绑定|bind)\s*(\d{6})$/i);
  if (!match) {
    if (/^(?:绑定|bind|帮助|help)/i.test(content)) {
      await safeReply(env, config, openid, msgId, '请发送：绑定 六位验证码\n验证码在邮箱网页侧边栏「QQ 通知」里获取。');
    }
    return;
  }

  const code = match[1];
  const row = await env.DB
    .prepare('SELECT user_id FROM qq_bind_codes WHERE code = ? AND expires_at > ?')
    .bind(code, Date.now())
    .first();
  if (!row) {
    await safeReply(env, config, openid, msgId, '❌ 验证码无效或已过期，请回到邮箱网页重新获取验证码。');
    return;
  }

  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO qq_bindings (user_id, openid, created_at) VALUES (?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET openid = excluded.openid, created_at = excluded.created_at`,
    ).bind(row.user_id, openid, new Date().toISOString()),
    env.DB.prepare('DELETE FROM qq_bind_codes WHERE code = ?').bind(code),
  ]);

  await safeReply(env, config, openid, msgId, '✅ 绑定成功！之后收到新邮件会在这里通知你。');
}

async function safeReply(env, config, openid, msgId, content) {
  try {
    const body = { content };
    if (msgId) {
      body.msg_id = msgId;
      body.msg_seq = 1;
    }
    await sendC2CMessage(config, openid, body);
  } catch (err) {
    console.error('[qq] reply failed:', err?.message || err);
  }
}
