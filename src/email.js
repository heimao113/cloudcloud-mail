import PostalMime from 'postal-mime';
import { ensureSchema, getSetting } from './db.js';
import { notifyNewEmail } from './qq.js';

const MAX_BODY_CHARS = 100000;

export async function handleIncomingEmail(message, env) {
  await ensureSchema(env);

  const toAddr = String(message.to || '').trim().toLowerCase();
  const atIndex = toAddr.lastIndexOf('@');
  const prefix = atIndex > 0 ? toAddr.slice(0, atIndex) : '';
  console.log(`[mail] received: to=${toAddr} prefix=${prefix}`);

  if (!prefix) {
    console.log(`[mail] drop: invalid recipient ${toAddr}`);
    return;
  }

  let mailbox = await env.DB
    .prepare('SELECT id, user_id FROM mailboxes WHERE prefix = ? COLLATE NOCASE')
    .bind(prefix)
    .first();

  if (!mailbox) {
    // 默认接收所有未认领前缀的邮件：自动创建前缀并归到管理员，避免丢信
    const catchAllEnabled = (await getSetting(env, 'catch_all_unclaimed', '1')) !== '0';
    if (!catchAllEnabled) {
      console.log(`[mail] drop: unclaimed prefix "${prefix}" (${toAddr})`);
      return;
    }

    const admin = await env.DB
      .prepare('SELECT id FROM users WHERE is_admin = 1 ORDER BY id ASC LIMIT 1')
      .first();
    if (!admin) {
      console.log(`[mail] drop: no admin user for unclaimed prefix "${prefix}"`);
      return;
    }

    await env.DB
      .prepare('INSERT OR IGNORE INTO mailboxes (prefix, user_id, created_at) VALUES (?, ?, ?)')
      .bind(prefix, admin.id, new Date().toISOString())
      .run();
    mailbox = await env.DB
      .prepare('SELECT id, user_id FROM mailboxes WHERE prefix = ? COLLATE NOCASE')
      .bind(prefix)
      .first();
    if (!mailbox) {
      console.log(`[mail] drop: failed to auto-create prefix "${prefix}"`);
      return;
    }
    console.log(`[mail] auto-created unclaimed prefix "${prefix}" for admin (user_id=${admin.id})`);
  }

  let parsed;
  try {
    const raw = await new Response(message.raw).arrayBuffer();
    parsed = await new PostalMime().parse(raw);
  } catch (err) {
    console.error('[mail] parse failed:', err);
    parsed = {
      subject: '（邮件解析失败）',
      from: { address: String(message.from || '') },
      text: '',
      html: '',
    };
  }

  const fromAddr = formatAddress(parsed.from) || String(message.from || '');
  const subject = limitText(parsed.subject || '（无主题）', 500);
  const htmlBody = limitText(parsed.html || '', MAX_BODY_CHARS);
  const textBody =
    limitText(parsed.text || '', MAX_BODY_CHARS) || limitText(stripHtml(htmlBody), MAX_BODY_CHARS);

  await env.DB
    .prepare(
      `INSERT INTO emails (mailbox_id, to_addr, from_addr, subject, text_body, html_body, is_read, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 0, ?)`,
    )
    .bind(mailbox.id, toAddr, fromAddr, subject, textBody, htmlBody, new Date().toISOString())
    .run();
  console.log(`[mail] stored: to=${toAddr} subject=${subject.slice(0, 80)}`);

  await notifyNewEmail(env, mailbox.user_id, {
    toAddr,
    fromAddr,
    subject,
    snippet: textBody.slice(0, 500),
  });
}

function formatAddress(value) {
  if (!value) return '';
  if (Array.isArray(value)) return value.map(formatAddress).filter(Boolean).join(', ');
  if (typeof value === 'string') return value.trim();
  const name = String(value.name || '').trim();
  const address = String(value.address || '').trim();
  if (name && address) return `${name} <${address}>`;
  return address || name;
}

function limitText(value, max) {
  const text = String(value ?? '');
  return text.length > max ? text.slice(0, max) : text;
}

function stripHtml(html) {
  return String(html || '')
    .replace(/<(style|script|head)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|tr|li|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
