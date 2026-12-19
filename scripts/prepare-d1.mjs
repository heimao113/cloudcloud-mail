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
    if (res.status === 401 || res.status === 403 || /Authentication error/i.test(detail)) {
      throw new Error(
        `Cloudflare 认证失败（HTTP ${res.status}）：${detail}\n` +
          '请检查：\n' +
          '1) GitHub Secret `CLOUDFLARE_API_TOKEN` 是否为有效的 API Token（不要用 Global API Key，不要带 Bearer 前缀/空格）；\n' +
          '2) Token 权限是否包含 Account → Cloudflare Workers Scripts → Edit 和 Account → D1 → Edit；\n' +
          '3) Token 的 Account Resources 是否包含你的账号，且 `CLOUDFLARE_ACCOUNT_ID` 是同一个账号的 ID；\n' +
          '4) Token 是否设置了 Client IP Filtering（若有请删除，GitHub Actions 出口 IP 不固定）。',
      );
    }
    throw new Error(`Cloudflare API 请求失败（HTTP ${res.status}）：${detail}`);
  }
  return data;
}

async function diagnoseToken() {
  console.log('[diag] 正在检查 Cloudflare Token 信息（不会输出 Token 值）...');
  try {
    const verifyRes = await fetch('https://api.cloudflare.com/client/v4/user/tokens/verify', {
      headers: { Authorization: `Bearer ${token}` },
    });
    const verify = await verifyRes.json().catch(() => null);
    if (!verifyRes.ok || !verify?.success) {
      console.log(
        `[diag] Token 校验失败（HTTP ${verifyRes.status}）：${JSON.stringify(verify?.errors || verify)}`,
      );
    } else {
      console.log(
        `[diag] Token 校验通过：status=${verify.result?.status}, expires_on=${verify.result?.expires_on || 'never'}`,
      );
      const tokenId = verify.result?.id;
      let details = null;
      if (tokenId) {
        for (const detailUrl of [
          `https://api.cloudflare.com/client/v4/user/tokens/${tokenId}`,
          `https://api.cloudflare.com/client/v4/accounts/${accountId}/tokens/${tokenId}`,
        ]) {
          try {
            const detailRes = await fetch(detailUrl, {
              headers: { Authorization: `Bearer ${token}` },
            });
            const detailData = await detailRes.json().catch(() => null);
            if (detailRes.ok && detailData?.success && detailData.result) {
              details = detailData.result;
              break;
            }
          } catch {
            // ignore and try next endpoint
          }
        }
      }
      if (!details) {
        console.log('[diag] Token 有效，但无法读取其权限明细（可能不是当前用户的 Token 或无读取权限）');
      } else {
        console.log(`[diag] Token 名称：${details.name || '(未命名)'}`);
        const policies = Array.isArray(details.policies) ? details.policies : [];
        for (const policy of policies) {
          const groups = (policy.permission_groups || [])
            .map((g) => g.name || g.id || 'unknown')
            .join(', ');
          console.log(
            `[diag] 权限 effect=${policy.effect || 'allow'} | groups=[${groups}] | resources=${JSON.stringify(policy.resources || {})}`,
          );
        }
      }
    }
  } catch (err) {
    console.log(`[diag] Token 校验请求异常：${err?.message || err}`);
  }

  try {
    const accRes = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${accountId}`,
      { headers: { Authorization: `Bearer ${token}` } },
    );
    const acc = await accRes.json().catch(() => null);
    if (accRes.ok && acc?.success && acc.result) {
      console.log(
        `[diag] Account 校验通过：name=${acc.result.name || ''}, id=${acc.result.id || accountId}`,
      );
    } else {
      console.log(
        `[diag] Account 校验失败（HTTP ${accRes.status}）：${JSON.stringify(acc?.errors || acc)}`,
      );
    }
  } catch (err) {
    console.log(`[diag] Account 校验请求异常：${err?.message || err}`);
  }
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

await diagnoseToken();

if (!databaseId) {
  const base = `https://api.cloudflare.com/client/v4/accounts/${accountId}/d1/database`;
  let databases = await listDatabases(base);
  let found = databases.find((db) => db && db.name === dbName);

  if (!found) {
    console.log(`D1 数据库 "${dbName}" 不存在，正在创建...`);
    let created;
    try {
      created = await cf(base, {
        method: 'POST',
        body: JSON.stringify({ name: dbName }),
      });
    } catch (err) {
      if (/HTTP 401|HTTP 403|Authentication error/i.test(String(err?.message || err))) {
        throw new Error(
          '查询 D1 列表成功，但创建 D1 数据库失败：这通常是 Token 只有 D1 的 Read 权限、没有 Edit 权限。\n' +
            '请到 Cloudflare → My Profile → API Tokens 编辑当前 Token，把权限改为：\n' +
            '  - Account → Cloudflare Workers Scripts → Edit\n' +
            '  - Account → D1 → Edit（不是 Read）\n' +
            '保存后直接重跑 workflow（若 Token 值变化请同步更新 GitHub Secret）。\n' +
            '或者手动在 Cloudflare Dashboard → Storage & Databases → D1 创建 cf-mail-db，把它的 database_id 加到 GitHub Secret `D1_DATABASE_ID` 后再重跑。\n\n' +
            `原始错误：${err.message}`,
        );
      }
      throw err;
    }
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
