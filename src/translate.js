import { getSetting } from './db.js';

const LANGUAGE_NAMES = {
  'zh-CN': 'Simplified Chinese (简体中文)',
  'zh-TW': 'Traditional Chinese (繁體中文)',
  en: 'English',
  ja: 'Japanese (日本語)',
  ko: 'Korean (한국어)',
  fr: 'French',
  de: 'German',
  es: 'Spanish',
};

export async function getTranslateConfig(env) {
  const enabled = (await getSetting(env, 'translate_enabled', '1')) !== '0';
  const provider = (await getSetting(env, 'translate_provider', 'free')).trim() || 'free';
  const targetLang = (await getSetting(env, 'translate_target', 'zh-CN')).trim() || 'zh-CN';
  const sourceLang = (await getSetting(env, 'translate_source', 'en')).trim() || 'en';
  const apiBase = (await getSetting(env, 'translate_api_base', '')).trim();
  const apiKey = (await getSetting(env, 'translate_api_key', '')).trim();
  const model = (await getSetting(env, 'translate_model', '')).trim();
  return {
    enabled,
    provider: provider === 'openai' ? 'openai' : 'free',
    targetLang,
    sourceLang,
    apiBase,
    apiKey,
    model,
  };
}

export async function translateText(env, text, config) {
  const input = String(text || '').trim();
  if (!input) return null;
  const cfg = config || (await getTranslateConfig(env));
  if (!cfg.enabled) return null;

  // 已经是目标语言（中文目标且内容主要是中文）就不用翻译
  if (isMostlyTargetLanguage(input, cfg.targetLang)) return null;

  if (cfg.provider === 'openai') {
    return await translateWithOpenAI(cfg, input);
  }
  return await translateWithFree(cfg, input);
}

export async function translateLongText(env, text, config) {
  const clean = String(text || '').trim();
  if (!clean) return '';
  const cfg = config || (await getTranslateConfig(env));
  if (!cfg.enabled) throw new Error('邮件翻译未启用');
  if (isMostlyTargetLanguage(clean, cfg.targetLang)) return clean;

  const maxTotal = cfg.provider === 'openai' ? 12000 : 3000;
  const chunkSize = cfg.provider === 'openai' ? 2000 : 300;
  const truncated = clean.length > maxTotal;
  const source = truncated ? clean.slice(0, maxTotal) : clean;
  const chunks = splitIntoChunks(source, chunkSize);
  const parts = [];

  for (const chunk of chunks) {
    const translated = await translateText(env, chunk, { ...cfg, enabled: true });
    parts.push(translated || chunk);
  }

  let result = parts.join('\n').trim();
  if (truncated) result += `\n…（内容过长，仅翻译前 ${maxTotal} 字）`;
  return result;
}

function splitIntoChunks(text, maxLen) {
  const chunks = [];
  let remaining = text;
  while (remaining.length > maxLen) {
    let cut = remaining.lastIndexOf('\n', maxLen);
    if (cut < Math.floor(maxLen * 0.4)) cut = maxLen;
    const piece = remaining.slice(0, cut).trim();
    if (piece) chunks.push(piece);
    remaining = remaining.slice(cut).trim();
  }
  if (remaining) chunks.push(remaining);
  return chunks;
}

function isMostlyTargetLanguage(text, targetLang) {
  if (!String(targetLang || '').toLowerCase().startsWith('zh')) return false;
  const compact = text.replace(/\s+/g, '');
  if (!compact) return true;
  const cjk = (compact.match(/[\u3400-\u9fff]/g) || []).length;
  return cjk / compact.length > 0.3;
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 12000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function translateWithOpenAI(config, text) {
  const base = (config.apiBase || 'https://api.openai.com/v1').replace(/\/+$/, '');
  const url = base.endsWith('/chat/completions') ? base : `${base}/chat/completions`;
  const targetName = LANGUAGE_NAMES[config.targetLang] || config.targetLang;
  const input = text.slice(0, 2000);

  const res = await fetchWithTimeout(
    url,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.apiKey}`,
      },
      body: JSON.stringify({
        model: config.model || 'gpt-4o-mini',
        temperature: 0.1,
        messages: [
          {
            role: 'system',
            content:
              `You are an email translation engine. Translate the email subject and preview provided by the user into ${targetName}. ` +
              'Keep verification codes, numbers, dates, URLs, email addresses and names unchanged. ' +
              'Keep the structure concise. Output only the translation, without explanations.',
          },
          { role: 'user', content: input },
        ],
      }),
    },
    15000,
  );

  const raw = await res.text();
  let data = null;
  try {
    data = JSON.parse(raw);
  } catch {
    data = null;
  }
  if (!res.ok) {
    const detail = data?.error?.message || data?.message || raw.slice(0, 200);
    throw new Error(`翻译接口请求失败（HTTP ${res.status}）：${detail}`);
  }
  const content = data?.choices?.[0]?.message?.content;
  if (typeof content !== 'string' || !content.trim()) {
    throw new Error('翻译接口返回内容为空');
  }
  return content.trim();
}

async function translateWithFree(config, text) {
  const input = text.slice(0, 450);
  const target = config.targetLang || 'zh-CN';
  const source = config.sourceLang || 'en';
  const errors = [];

  // 1) MyMemory 免费接口（显式源语言，避免 auto 不支持）
  try {
    const url =
      'https://api.mymemory.translated.net/get?q=' +
      encodeURIComponent(input) +
      '&langpair=' +
      encodeURIComponent(`${source}|${target}`);
    const res = await fetchWithTimeout(url, {}, 10000);
    const raw = await res.text();
    let data = null;
    try {
      data = JSON.parse(raw);
    } catch {
      data = null;
    }
    const translated = data?.responseData?.translatedText;
    if (
      res.ok &&
      typeof translated === 'string' &&
      translated.trim() &&
      !/INVALID SOURCE LANGUAGE|INVALID TARGET LANGUAGE|MYMEMORY WARNING|QUERY LENGTH LIMIT/i.test(translated)
    ) {
      return translated.trim();
    }
    errors.push(`MyMemory: ${translated || raw.slice(0, 120)}`);
  } catch (err) {
    errors.push(`MyMemory: ${err?.message || err}`);
  }

  // 2) Google 公共翻译接口兜底
  try {
    const url =
      'https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=' +
      encodeURIComponent(target) +
      '&dt=t&q=' +
      encodeURIComponent(input);
    const res = await fetchWithTimeout(url, {}, 10000);
    if (res.ok) {
      const data = await res.json();
      if (Array.isArray(data?.[0])) {
        const translated = data[0]
          .map((part) => (Array.isArray(part) ? part[0] : ''))
          .filter(Boolean)
          .join('');
        if (translated.trim()) return translated.trim();
      }
    }
    errors.push(`Google: HTTP ${res.status}`);
  } catch (err) {
    errors.push(`Google: ${err?.message || err}`);
  }

  throw new Error(`免费翻译接口失败（${errors.join('; ')}）`);
}
