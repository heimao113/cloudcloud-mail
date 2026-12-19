import UI_HTML from './ui.html';
import { HttpError, json } from './util.js';
import { ensureSchema, getSetting, setSetting } from './db.js';
import {
  clearSessionCookie,
  createSessionCookie,
  getSessionUser,
  hashPassword,
  verifyPassword,
} from './auth.js';
import { handleIncomingEmail } from './email.js';
import { getQqConfig, handleQqWebhook, maskOpenid, sendQqToUser } from './qq.js';
import { getTranslateConfig, translateLongText } from './translate.js';

const MAX_MAILBOXES_PER_USER = 20;
const USERNAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{1,31}$/;
const PREFIX_RE = /^[a-z0-9](?:[a-z0-9._-]{0,28}[a-z0-9])?$/;

export default {
  async fetch(request, env, ctx) {
    try {
      await ensureSchema(env);
      const url = new URL(request.url);
      if (url.pathname.startsWith('/api/')) {
        return await handleApi(request, env, url, ctx);
      }
      if (request.method === 'GET' || request.method === 'HEAD') {
        return new Response(request.method === 'HEAD' ? null : UI_HTML, {
          headers: {
            'content-type': 'text/html; charset=utf-8',
            'cache-control': 'no-store',
            'x-content-type-options': 'nosniff',
            'referrer-policy': 'no-referrer',
          },
        });
      }
      return new Response('Not Found', { status: 404 });
    } catch (err) {
      if (err instanceof HttpError) return json({ error: err.message }, err.status);
      console.error('[fetch]', err);
      const message = String(err?.message || err);
      return json({ error: `服务器内部错误：${message}` }, 500);
    }
  },

  async email(message, env) {
    await handleIncomingEmail(message, env);
  },
};

async function handleApi(request, env, url, ctx) {
  const method = request.method.toUpperCase();
  const path = url.pathname.replace(/\/+$/, '') || '/';

  if (method === 'GET' && path === '/api/status') return apiStatus(request, env);
  if (method === 'POST' && path === '/api/setup') return apiSetup(request, env);
  if (method === 'POST' && path === '/api/register') return apiRegister(request, env);
  if (method === 'POST' && path === '/api/login') return apiLogin(request, env);
  if (method === 'POST' && path === '/api/logout') return apiLogout(request);
  if (method === 'POST' && path === '/api/qq/webhook') return handleQqWebhook(request, env, ctx);

  const user = await getSessionUser(request, env);
  if (!user) throw new HttpError(401, '未登录或登录已过期');

  if (method === 'GET' && path === '/api/me') return json({ user: publicUser(user) });
  if (method === 'GET' && path === '/api/mailboxes') {
    return json({ mailboxes: await listMailboxes(env, user.id) });
  }
  if (method === 'POST' && path === '/api/mailboxes') return apiCreateMailbox(request, env, user);
  if (method === 'GET' && path === '/api/prefixes') return apiListPrefixes(env, user);
  if (method === 'GET' && path === '/api/emails') return apiListEmails(request, env, user, url);

  if (method === 'GET' && path === '/api/qq/status') return apiQqStatus(env, user);
  if (method === 'POST' && path === '/api/qq/bind-code') return apiQqBindCode(env, user);
  if (method === 'DELETE' && path === '/api/qq/binding') return apiQqUnbind(env, user);
  if (method === 'POST' && path === '/api/qq/test') return apiQqTest(env, user);

  if (method === 'GET' && path === '/api/admin/overview') return apiAdminOverview(request, env, user);
  if (method === 'PATCH' && path === '/api/admin/settings') {
    return apiAdminUpdateSettings(request, env, user);
  }
  if (method === 'PUT' && path === '/api/admin/qq') return apiAdminSaveQq(request, env, user);
  if (method === 'PUT' && path === '/api/admin/translation') {
    return apiAdminSaveTranslation(request, env, user);
  }

  let match;
  if ((match = path.match(/^\/api\/mailboxes\/(\d+)$/)) && method === 'DELETE') {
    return apiDeleteMailbox(env, user, Number(match[1]));
  }
  if ((match = path.match(/^\/api\/emails\/(\d+)\/translate$/)) && method === 'POST') {
    return apiTranslateEmail(env, user, Number(match[1]));
  }
  if ((match = path.match(/^\/api\/emails\/(\d+)$/))) {
    if (method === 'GET') return apiGetEmail(env, user, Number(match[1]));
    if (method === 'DELETE') return apiDeleteEmail(env, user, Number(match[1]));
  }
  if ((match = path.match(/^\/api\/admin\/users\/(\d+)$/)) && method === 'DELETE') {
    return apiAdminDeleteUser(env, user, Number(match[1]));
  }

  throw new HttpError(404, '接口不存在');
}

function publicUser(user) {
  return {
    id: user.id,
    username: user.username,
    is_admin: !!user.is_admin,
    created_at: user.created_at,
  };
}

async function readJson(request) {
  try {
    const data = await request.json();
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw new Error('invalid body');
    }
    return data;
  } catch {
    throw new HttpError(400, '请求格式错误');
  }
}

function validateCredentials(username, password) {
  const name = typeof username === 'string' ? username.trim() : '';
  const pass = typeof password === 'string' ? password : '';
  if (!USERNAME_RE.test(name)) {
    throw new HttpError(400, '用户名需为 2-32 位字母、数字、下划线、点或短横线，且以字母或数字开头');
  }
  if (pass.length < 6 || pass.length > 128) {
    throw new HttpError(400, '密码长度需在 6-128 位之间');
  }
  return { username: name, password: pass };
}

function likePattern(value) {
  return `%${value.replace(/[\\%_]/g, '\\$&')}%`;
}

function makeSnippet(value) {
  return String(value || '')
    .replace(/<(style|script|head)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 180);
}

async function apiStatus(request, env) {
  const countRow = await env.DB.prepare('SELECT COUNT(*) AS c FROM users').first();
  const registrationOpen = (await getSetting(env, 'registration_open', '1')) !== '0';
  const user = await getSessionUser(request, env);
  return json({
    initialized: (countRow?.c || 0) > 0,
    registration_open: registrationOpen,
    mail_domain: env.MAIL_DOMAIN || '',
    user: user ? publicUser(user) : null,
  });
}

async function apiSetup(request, env) {
  const body = await readJson(request);
  const { username, password } = validateCredentials(body.username, body.password);

  const countRow = await env.DB.prepare('SELECT COUNT(*) AS c FROM users').first();
  if ((countRow?.c || 0) > 0) throw new HttpError(409, '系统已经初始化过了，请直接登录');

  const { salt, hash } = await hashPassword(password);
  let result;
  try {
    result = await env.DB
      .prepare(
        'INSERT INTO users (username, password_hash, password_salt, is_admin, created_at) VALUES (?, ?, ?, 1, ?)',
      )
      .bind(username, hash, salt, new Date().toISOString())
      .run();
  } catch (err) {
    if (String(err?.message || '').includes('UNIQUE')) {
      throw new HttpError(409, '系统已经初始化过了，请直接登录');
    }
    throw err;
  }

  const user = await env.DB
    .prepare('SELECT id, username, is_admin, created_at FROM users WHERE id = ?')
    .bind(result.meta.last_row_id)
    .first();
  const response = json({ user: publicUser(user) });
  response.headers.set('Set-Cookie', await createSessionCookie(request, env, user));
  return response;
}

async function apiRegister(request, env) {
  const body = await readJson(request);
  const { username, password } = validateCredentials(body.username, body.password);

  const countRow = await env.DB.prepare('SELECT COUNT(*) AS c FROM users').first();
  if ((countRow?.c || 0) === 0) throw new HttpError(400, '请先初始化管理员账号');
  if ((await getSetting(env, 'registration_open', '1')) === '0') {
    throw new HttpError(403, '管理员已关闭新用户注册');
  }

  const { salt, hash } = await hashPassword(password);
  let result;
  try {
    result = await env.DB
      .prepare(
        'INSERT INTO users (username, password_hash, password_salt, is_admin, created_at) VALUES (?, ?, ?, 0, ?)',
      )
      .bind(username, hash, salt, new Date().toISOString())
      .run();
  } catch (err) {
    if (String(err?.message || '').includes('UNIQUE')) {
      throw new HttpError(409, '用户名已被占用');
    }
    throw err;
  }

  const user = await env.DB
    .prepare('SELECT id, username, is_admin, created_at FROM users WHERE id = ?')
    .bind(result.meta.last_row_id)
    .first();
  const response = json({ user: publicUser(user) });
  response.headers.set('Set-Cookie', await createSessionCookie(request, env, user));
  return response;
}

async function apiLogin(request, env) {
  const body = await readJson(request);
  const username = typeof body.username === 'string' ? body.username.trim() : '';
  const password = typeof body.password === 'string' ? body.password : '';
  if (!username || !password) throw new HttpError(400, '请输入用户名和密码');

  const user = await env.DB
    .prepare('SELECT * FROM users WHERE username = ? COLLATE NOCASE')
    .bind(username)
    .first();
  if (!user) throw new HttpError(401, '用户名或密码错误');

  const valid = await verifyPassword(password, user.password_salt, user.password_hash);
  if (!valid) throw new HttpError(401, '用户名或密码错误');

  const response = json({ user: publicUser(user) });
  response.headers.set('Set-Cookie', await createSessionCookie(request, env, user));
  return response;
}

function apiLogout(request) {
  const response = json({ ok: true });
  response.headers.set('Set-Cookie', clearSessionCookie(request));
  return response;
}

async function listMailboxes(env, userId) {
  const { results } = await env.DB
    .prepare(
      `SELECT m.id, m.prefix, m.created_at,
        (SELECT COUNT(*) FROM emails e WHERE e.mailbox_id = m.id) AS total,
        (SELECT COUNT(*) FROM emails e WHERE e.mailbox_id = m.id AND e.is_read = 0) AS unread
       FROM mailboxes m
       WHERE m.user_id = ?
       ORDER BY m.prefix COLLATE NOCASE`,
    )
    .bind(userId)
    .all();
  return results || [];
}

async function apiCreateMailbox(request, env, user) {
  const body = await readJson(request);
  const prefix =
    typeof body.prefix === 'string' ? body.prefix.trim().toLowerCase() : '';

  if (!PREFIX_RE.test(prefix) || prefix.includes('..')) {
    throw new HttpError(
      400,
      '前缀需为 1-30 位小写字母、数字、点、下划线或短横线，且不能以符号开头或结尾',
    );
  }

  const countRow = await env.DB
    .prepare('SELECT COUNT(*) AS c FROM mailboxes WHERE user_id = ?')
    .bind(user.id)
    .first();
  if ((countRow?.c || 0) >= MAX_MAILBOXES_PER_USER) {
    throw new HttpError(400, `每个账号最多创建 ${MAX_MAILBOXES_PER_USER} 个前缀`);
  }

  const now = new Date().toISOString();
  try {
    const result = await env.DB
      .prepare('INSERT INTO mailboxes (prefix, user_id, created_at) VALUES (?, ?, ?)')
      .bind(prefix, user.id, now)
      .run();
    return json(
      {
        mailbox: {
          id: result.meta.last_row_id,
          prefix,
          created_at: now,
          total: 0,
          unread: 0,
        },
      },
      201,
    );
  } catch (err) {
    if (String(err?.message || '').includes('UNIQUE')) {
      throw new HttpError(409, '该前缀已被占用，请换一个');
    }
    throw err;
  }
}

async function apiDeleteMailbox(env, user, mailboxId) {
  const mailbox = await env.DB
    .prepare('SELECT id, user_id, prefix FROM mailboxes WHERE id = ?')
    .bind(mailboxId)
    .first();
  if (!mailbox) throw new HttpError(404, '前缀不存在');
  if (mailbox.user_id !== user.id && !user.is_admin) {
    throw new HttpError(403, '无权删除这个前缀');
  }

  await env.DB.batch([
    env.DB.prepare(
      'DELETE FROM translations WHERE email_id IN (SELECT id FROM emails WHERE mailbox_id = ?)',
    ).bind(mailboxId),
    env.DB.prepare('DELETE FROM emails WHERE mailbox_id = ?').bind(mailboxId),
    env.DB.prepare('DELETE FROM mailboxes WHERE id = ?').bind(mailboxId),
  ]);
  return json({ ok: true });
}

async function apiListPrefixes(env, user) {
  const { results } = await env.DB
    .prepare(
      `SELECT m.prefix, m.created_at, m.user_id, u.username
       FROM mailboxes m
       JOIN users u ON u.id = m.user_id
       ORDER BY m.prefix COLLATE NOCASE`,
    )
    .all();
  return json({
    prefixes: (results || []).map((row) => ({
      prefix: row.prefix,
      username: row.username,
      created_at: row.created_at,
      is_mine: row.user_id === user.id,
    })),
  });
}

async function apiListEmails(request, env, user, url) {
  const params = url.searchParams;
  const mailboxIdParam = params.get('mailbox_id');
  const q = (params.get('q') || '').trim().slice(0, 100);
  const page = Math.max(1, Number.parseInt(params.get('page') || '1', 10) || 1);
  const limit = Math.min(
    50,
    Math.max(1, Number.parseInt(params.get('limit') || '20', 10) || 20),
  );

  const where = ['m.user_id = ?'];
  const bindings = [user.id];

  if (mailboxIdParam) {
    const mailboxId = Number.parseInt(mailboxIdParam, 10);
    if (!Number.isFinite(mailboxId)) throw new HttpError(400, '前缀参数错误');
    const mailbox = await env.DB
      .prepare('SELECT id FROM mailboxes WHERE id = ? AND user_id = ?')
      .bind(mailboxId, user.id)
      .first();
    if (!mailbox) throw new HttpError(404, '前缀不存在');
    where.push('e.mailbox_id = ?');
    bindings.push(mailboxId);
  }

  if (q) {
    const pattern = likePattern(q);
    where.push(
      "(e.subject LIKE ? ESCAPE '\\' OR e.from_addr LIKE ? ESCAPE '\\' OR e.text_body LIKE ? ESCAPE '\\')",
    );
    bindings.push(pattern, pattern, pattern);
  }

  const whereSql = where.join(' AND ');
  const fromSql = 'FROM emails e JOIN mailboxes m ON m.id = e.mailbox_id';

  const countRow = await env.DB
    .prepare(`SELECT COUNT(*) AS total ${fromSql} WHERE ${whereSql}`)
    .bind(...bindings)
    .first();
  const total = countRow?.total || 0;

  const offset = (page - 1) * limit;
  const { results } = await env.DB
    .prepare(
      `SELECT e.id, e.mailbox_id, m.prefix, e.to_addr, e.from_addr, e.subject,
              e.is_read, e.created_at,
              substr(CASE WHEN e.text_body != '' THEN e.text_body ELSE e.html_body END, 1, 400) AS snippet
       ${fromSql}
       WHERE ${whereSql}
       ORDER BY e.created_at DESC, e.id DESC
       LIMIT ? OFFSET ?`,
    )
    .bind(...bindings, limit, offset)
    .all();

  return json({
    items: (results || []).map((row) => ({
      ...row,
      is_read: !!row.is_read,
      snippet: makeSnippet(row.snippet),
    })),
    total,
    page,
    limit,
    total_pages: Math.max(1, Math.ceil(total / limit)),
  });
}

async function findUserEmail(env, user, emailId) {
  return env.DB
    .prepare(
      `SELECT e.*, m.prefix
       FROM emails e
       JOIN mailboxes m ON m.id = e.mailbox_id
       WHERE e.id = ? AND m.user_id = ?`,
    )
    .bind(emailId, user.id)
    .first();
}

async function apiGetEmail(env, user, emailId) {
  const email = await findUserEmail(env, user, emailId);
  if (!email) throw new HttpError(404, '邮件不存在');
  if (!email.is_read) {
    await env.DB.prepare('UPDATE emails SET is_read = 1 WHERE id = ?').bind(emailId).run();
    email.is_read = 1;
  }
  return json({ email });
}

async function apiTranslateEmail(env, user, emailId) {
  const email = await findUserEmail(env, user, emailId);
  if (!email) throw new HttpError(404, '邮件不存在');

  const config = await getTranslateConfig(env);
  if (!config.enabled) throw new HttpError(400, '管理员尚未开启邮件翻译');
  const targetLang = config.targetLang;

  const cached = await env.DB
    .prepare(
      'SELECT translated_subject, translated_body FROM translations WHERE email_id = ? AND target_lang = ?',
    )
    .bind(emailId, targetLang)
    .first();
  if (cached) {
    return json({
      translated: true,
      cached: true,
      target_lang: targetLang,
      translated_subject: cached.translated_subject || '',
      translated_body: cached.translated_body || '',
    });
  }

  const sourceSubject = String(email.subject || '').trim();
  const sourceBody = String(email.text_body || '').trim();

  try {
    const translatedSubject = sourceSubject
      ? await translateLongText(env, sourceSubject, config)
      : '';
    const translatedBody = sourceBody ? await translateLongText(env, sourceBody, config) : '';

    const unchangedSubject = !sourceSubject || translatedSubject === sourceSubject;
    const unchangedBody = !sourceBody || translatedBody === sourceBody;
    if (unchangedSubject && unchangedBody) {
      return json({
        translated: false,
        skipped: true,
        target_lang: targetLang,
        message: '邮件内容已经是目标语言，无需翻译',
      });
    }

    const now = new Date().toISOString();
    await env.DB
      .prepare(
        `INSERT INTO translations (email_id, target_lang, translated_subject, translated_body, created_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(email_id, target_lang) DO UPDATE SET
           translated_subject = excluded.translated_subject,
           translated_body = excluded.translated_body,
           created_at = excluded.created_at`,
      )
      .bind(emailId, targetLang, translatedSubject, translatedBody, now)
      .run();

    return json({
      translated: true,
      cached: false,
      target_lang: targetLang,
      translated_subject: translatedSubject,
      translated_body: translatedBody,
    });
  } catch (err) {
    console.error('[translate] email failed:', err);
    throw new HttpError(502, `翻译失败：${err?.message || err}`);
  }
}

async function apiDeleteEmail(env, user, emailId) {
  const email = await findUserEmail(env, user, emailId);
  if (!email) throw new HttpError(404, '邮件不存在');
  await env.DB.batch([
    env.DB.prepare('DELETE FROM translations WHERE email_id = ?').bind(emailId),
    env.DB.prepare('DELETE FROM emails WHERE id = ?').bind(emailId),
  ]);
  return json({ ok: true });
}

async function apiQqStatus(env, user) {
  const config = await getQqConfig(env);
  const binding = await env.DB
    .prepare('SELECT openid, created_at FROM qq_bindings WHERE user_id = ?')
    .bind(user.id)
    .first();
  return json({
    configured: config.configured,
    enabled: config.enabled,
    bound: !!binding?.openid,
    openid_masked: binding?.openid ? maskOpenid(binding.openid) : '',
    bound_at: binding?.created_at || '',
  });
}

async function apiQqBindCode(env, user) {
  const config = await getQqConfig(env);
  if (!config.configured) throw new HttpError(400, '管理员尚未配置 QQ 机器人');
  if (!config.enabled) throw new HttpError(400, 'QQ 通知已关闭');

  const now = Date.now();
  const expiresAt = now + 10 * 60 * 1000;
  await env.DB
    .prepare('DELETE FROM qq_bind_codes WHERE user_id = ? OR expires_at <= ?')
    .bind(user.id, now)
    .run();

  let code = '';
  for (let attempt = 0; attempt < 8; attempt++) {
    const rand = crypto.getRandomValues(new Uint32Array(1))[0] % 1000000;
    code = String(rand).padStart(6, '0');
    try {
      await env.DB
        .prepare(
          'INSERT INTO qq_bind_codes (code, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)',
        )
        .bind(code, user.id, expiresAt, new Date().toISOString())
        .run();
      break;
    } catch (err) {
      if (attempt === 7) throw err;
      code = '';
    }
  }
  return json({ code, expires_at: expiresAt });
}

async function apiQqUnbind(env, user) {
  await env.DB.batch([
    env.DB.prepare('DELETE FROM qq_bindings WHERE user_id = ?').bind(user.id),
    env.DB.prepare('DELETE FROM qq_bind_codes WHERE user_id = ?').bind(user.id),
  ]);
  return json({ ok: true });
}

async function apiQqTest(env, user) {
  try {
    await sendQqToUser(
      env,
      user.id,
      '📬 CF Mail 测试通知\n这是一条来自 CF Mail 的测试消息，QQ 通知配置成功。',
    );
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(502, `发送 QQ 通知失败：${err?.message || err}`);
  }
  return json({ ok: true });
}

async function apiAdminOverview(request, env, user) {
  if (!user.is_admin) throw new HttpError(403, '仅管理员可访问');

  const usersResult = await env.DB
    .prepare(
      `SELECT u.id, u.username, u.is_admin, u.created_at,
        (SELECT COUNT(*) FROM mailboxes m WHERE m.user_id = u.id) AS mailbox_count,
        (SELECT COUNT(*) FROM emails e JOIN mailboxes m ON m.id = e.mailbox_id WHERE m.user_id = u.id) AS email_count
       FROM users u
       ORDER BY u.id ASC`,
    )
    .all();

  const mailboxesResult = await env.DB
    .prepare(
      `SELECT m.id, m.prefix, m.created_at, u.username,
        (SELECT COUNT(*) FROM emails e WHERE e.mailbox_id = m.id) AS email_count
       FROM mailboxes m
       JOIN users u ON u.id = m.user_id
       ORDER BY m.prefix COLLATE NOCASE`,
    )
    .all();

  const registrationOpen = (await getSetting(env, 'registration_open', '1')) !== '0';
  const qqConfig = await getQqConfig(env);
  const translateConfig = await getTranslateConfig(env);
  const origin = new URL(request.url).origin;
  return json({
    users: (usersResult.results || []).map((u) => ({
      ...u,
      is_admin: !!u.is_admin,
    })),
    mailboxes: mailboxesResult.results || [],
    registration_open: registrationOpen,
    mail_domain: env.MAIL_DOMAIN || '',
    qq: {
      app_id: qqConfig.appId,
      has_secret: !!qqConfig.clientSecret,
      enabled: qqConfig.enabled,
      configured: qqConfig.configured,
      webhook_url: `${origin}/api/qq/webhook`,
    },
    translation: {
      enabled: translateConfig.enabled,
      provider: translateConfig.provider,
      target_lang: translateConfig.targetLang,
      source_lang: translateConfig.sourceLang,
      api_base: translateConfig.apiBase,
      model: translateConfig.model,
      has_api_key: !!translateConfig.apiKey,
    },
  });
}

async function apiAdminSaveTranslation(request, env, user) {
  if (!user.is_admin) throw new HttpError(403, '仅管理员可访问');
  const body = await readJson(request);
  const existing = await getTranslateConfig(env);

  const provider =
    body.provider === 'openai' ? 'openai' : body.provider === 'free' ? 'free' : existing.provider;
  const targetLang =
    typeof body.target_lang === 'string' && body.target_lang.trim()
      ? body.target_lang.trim().slice(0, 16)
      : existing.targetLang;
  const sourceLang =
    typeof body.source_lang === 'string' && body.source_lang.trim()
      ? body.source_lang.trim().slice(0, 16)
      : existing.sourceLang;
  const apiBase = typeof body.api_base === 'string' ? body.api_base.trim() : existing.apiBase;
  const model = typeof body.model === 'string' ? body.model.trim() : existing.model;
  const providedKey = typeof body.api_key === 'string' ? body.api_key.trim() : '';
  const enabled = typeof body.enabled === 'boolean' ? body.enabled : existing.enabled;

  if (provider === 'openai') {
    if (!apiBase || !model) {
      throw new HttpError(400, '使用 OpenAI 兼容接口时请填写 API Base URL 和 Model');
    }
    if (!providedKey && !existing.apiKey) {
      throw new HttpError(400, '使用 OpenAI 兼容接口时请填写 API Key');
    }
  }

  await setSetting(env, 'translate_enabled', enabled ? '1' : '0');
  await setSetting(env, 'translate_provider', provider);
  await setSetting(env, 'translate_target', targetLang);
  await setSetting(env, 'translate_source', sourceLang);
  await setSetting(env, 'translate_api_base', apiBase);
  await setSetting(env, 'translate_model', model);
  if (providedKey) await setSetting(env, 'translate_api_key', providedKey);

  const updated = await getTranslateConfig(env);
  return json({
    ok: true,
    enabled: updated.enabled,
    provider: updated.provider,
    target_lang: updated.targetLang,
    source_lang: updated.sourceLang,
    api_base: updated.apiBase,
    model: updated.model,
    has_api_key: !!updated.apiKey,
  });
}

async function apiAdminSaveQq(request, env, user) {
  if (!user.is_admin) throw new HttpError(403, '仅管理员可访问');
  const body = await readJson(request);
  const appId = typeof body.app_id === 'string' ? body.app_id.trim() : '';
  const providedSecret = typeof body.client_secret === 'string' ? body.client_secret.trim() : '';
  if (!appId) throw new HttpError(400, '请填写 QQ 机器人 AppID');

  const existing = await getQqConfig(env);
  if (!providedSecret && !existing.clientSecret) {
    throw new HttpError(400, '请填写 QQ 机器人 ClientSecret');
  }
  const enabled = body.enabled === undefined ? existing.enabled : !!body.enabled;

  await setSetting(env, 'qq_app_id', appId);
  if (providedSecret) await setSetting(env, 'qq_client_secret', providedSecret);
  await setSetting(env, 'qq_notify_enabled', enabled ? '1' : '0');

  const updated = await getQqConfig(env);
  return json({
    ok: true,
    app_id: updated.appId,
    has_secret: !!updated.clientSecret,
    enabled: updated.enabled,
    configured: updated.configured,
  });
}

async function apiAdminUpdateSettings(request, env, user) {
  if (!user.is_admin) throw new HttpError(403, '仅管理员可访问');
  const body = await readJson(request);
  if (typeof body.registration_open !== 'boolean') {
    throw new HttpError(400, 'registration_open 必须是布尔值');
  }
  await setSetting(env, 'registration_open', body.registration_open ? '1' : '0');
  return json({ registration_open: body.registration_open });
}

async function apiAdminDeleteUser(env, user, userId) {
  if (!user.is_admin) throw new HttpError(403, '仅管理员可访问');
  if (userId === user.id) throw new HttpError(400, '不能删除当前登录的管理员账号');

  const target = await env.DB.prepare('SELECT id FROM users WHERE id = ?').bind(userId).first();
  if (!target) throw new HttpError(404, '用户不存在');

  await env.DB.batch([
    env.DB.prepare(
      'DELETE FROM translations WHERE email_id IN (SELECT e.id FROM emails e JOIN mailboxes m ON m.id = e.mailbox_id WHERE m.user_id = ?)',
    ).bind(userId),
    env.DB.prepare(
      'DELETE FROM emails WHERE mailbox_id IN (SELECT id FROM mailboxes WHERE user_id = ?)',
    ).bind(userId),
    env.DB.prepare('DELETE FROM mailboxes WHERE user_id = ?').bind(userId),
    env.DB.prepare('DELETE FROM users WHERE id = ?').bind(userId),
  ]);
  return json({ ok: true });
}
