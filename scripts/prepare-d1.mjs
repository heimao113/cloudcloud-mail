import fs from 'node:fs';
import path from 'node:path';

const token = (process.env.CLOUDFLARE_API_TOKEN || '').trim();
const accountId = (process.env.CLOUDFLARE_ACCOUNT_ID || '').trim();
const dbName = (process.env.D1_DATABASE_NAME || 'cf-mail-db').trim();
let databaseId = (process.env.D1_DATABASE_ID || '').trim();

if (!token || !accountId) {
  console.error('缺少 CLOUDFLARE_API_TOKEN 或 CLOUDFLARE_ACCOUNT_ID（请在 GitHub 仓库 Secrets 中配置）');
  process.exit(1);
}

async function cf(url, options = {}) {
  const res = await fetch(url, {
    ...options,
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    },
  });
  const text = await res.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = null;
  }
  if (!res.ok || (data && data.success === false)) {
    const detail =
      (data && Array.isArray(data.errors) && data.errors.map((e) => `${e.code}: ${e.message}`).join('; ')) ||
      text.slice(0, 500);
    throw new Error(`Cloudflare API 请求失败（HTTP ${res.status}）：${detail}`);
  }
  return data;
}

async function listDatabases(base) {
  const all = [];
  for (let page = 1; page <= 20; page++) {
    const data = await cf(`${base}?page=${page}&per_page=100`);
    const list = Array.isArray(data?.result) ? data.result : [];
    all.push(...list);
    if (list.length < 100) break;
  }
  return all;
}

if (!databaseId) {
  const base = `https://api.cloudflare.com/client/v4/accounts/${accountId}/d1/database`;
  let databases = await listDatabases(base);
  let found = databases.find((db) => db && db.name === dbName);

  if (!found) {
    console.log(`D1 数据库 "${dbName}" 不存在，正在创建...`);
    const created = await cf(base, {
      method: 'POST',
      body: JSON.stringify({ name: dbName }),
    });
    found = created?.result && created.result.uuid ? created.result : null;
    if (!found) {
      databases = await listDatabases(base);
      found = databases.find((db) => db && db.name === dbName);
    }
    console.log(`已创建 D1 数据库 "${dbName}"`);
  } else {
    console.log(`找到已存在的 D1 数据库 "${dbName}"`);
  }

  if (!found?.uuid) {
    throw new Error(`无法获取 D1 数据库 "${dbName}" 的 uuid`);
  }
  databaseId = found.uuid;
}

console.log(`使用 D1 database_id: ${databaseId}`);

const configPath = path.resolve('wrangler.toml');
let config = fs.readFileSync(configPath, 'utf8');
if (!/database_id\s*=\s*"[^"]*"/.test(config)) {
  throw new Error('wrangler.toml 中未找到 database_id 字段');
}
config = config.replace(/database_id\s*=\s*"[^"]*"/, `database_id = "${databaseId}"`);

const mailDomain = (process.env.MAIL_DOMAIN || '').trim();
if (mailDomain && /MAIL_DOMAIN\s*=\s*"[^"]*"/.test(config)) {
  config = config.replace(
    /MAIL_DOMAIN\s*=\s*"[^"]*"/,
    `MAIL_DOMAIN = "${mailDomain.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`,
  );
}

fs.writeFileSync(configPath, config, 'utf8');
console.log('已更新 wrangler.toml');
