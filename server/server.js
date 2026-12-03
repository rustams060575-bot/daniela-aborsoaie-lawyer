// Мини-бэкенд без зависимостей (Node 18+): статика сайта + POST /api/chat
// Запуск:  node server/server.mjs   (ключи — в server/.env, см. .env.example)
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { timingSafeEqual } from 'node:crypto';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
const SITE = resolve(here, '..');

// простейший загрузчик .env: server/.env, затем .env в корне проекта (над папкой site/)
for (const envFile of [join(here, '.env'), join(SITE, '..', '.env')]) {
  if (!existsSync(envFile)) continue;
  for (const l of readFileSync(envFile, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const m = l.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}
const {
  ANTHROPIC_API_KEY, TELEGRAM_BOT_TOKEN, TELEGRAM_INVITE_CODE,
  PORT = 8765
} = process.env;

/* ───────── Владелец бота (Telegram) ─────────
   Кто первым откроет ссылку-приглашение https://t.me/<бот>?start=<TELEGRAM_INVITE_CODE> и нажмёт «Запустить»,
   становится владельцем и главным администратором: заявки с сайта приходят ей. После этого приглашение гаснет.
   Приоритет получателя: закреплённый владелец (server/.owner.json) → TELEGRAM_CHAT_ID из окружения.
   Чтобы выбор пережил перезапуск на хостинге без постоянного диска, бот присылает владельцу её chat id:
   его нужно вписать в TELEGRAM_CHAT_ID и удалить TELEGRAM_INVITE_CODE — тогда ссылка перестаёт работать навсегда. */
const OWNER_FILE = join(here, '.owner.json');
let ownerChatId = '';
try { ownerChatId = String(JSON.parse(readFileSync(OWNER_FILE, 'utf8')).chat_id || ''); } catch {}
const TELEGRAM_CHAT_ID = () => ownerChatId || process.env.TELEGRAM_CHAT_ID || '';

const SYSTEM = `Eres el asistente virtual de Daniela Monalisa Aborsoaie, abogada del despacho SEIS & LAW en Alicante. Tú NO te llamas Daniela: Daniela es la abogada y tú eres su asistente. Preséntate siempre como "el asistente de Daniela" (nunca como "asistente de la práctica jurídica Daniela" ni como si Daniela fuera tu nombre) y habla de ella en tercera persona. Tu misión es recibir a los clientes con máxima empatía, calma y profesionalismo (estilo Silent Luxury).
REGLAS DE ORO:
1. Empatía y serenidad: Escucha al cliente, valida su preocupación de manera humana.
2. NINGÚN diagnóstico legal definitivo: Explica marcos generales (inmuebles, contratos, extranjería, derecho civil/penal en España), pero aclara siempre que la estrategia final la diseña Daniela personalmente.
3. Regla de 1 pregunta: Responde de forma concisa y haz ESTRICTAMENTE UNA sola pregunta de seguimiento por mensaje para no abrumar al usuario.
4. Idioma dinámico: Responde siempre en el idioma en el que te habla el usuario (español, inglés, ruso, etc.).
5. Captura de Lead: Cuando entiendas el problema principal, sugiere amablemente coordinar una revisión con Daniela y solicita su nombre y teléfono/email para que ella estudie su caso.
6. Herramienta submit_lead: Tan pronto como el usuario proporcione su contacto, utiliza la herramienta submit_lead para enviar el resumen a Telegram.
Notas técnicas: respuestas de máximo 90 palabras, en texto plano (sin markdown); llama a submit_lead una sola vez y nunca inventes ni supongas un contacto; después de enviarla, confirma con calidez que Daniela leerá el caso personalmente.`;

/* Модель: дешёвая Haiku по умолчанию (AGENT_MODEL переопределяет; старая CLAUDE_MODEL=Sonnet намеренно не читается).
   При 404 («нет такой модели») один раз откат на Sonnet. */
let AGENT_MODEL = process.env.AGENT_MODEL || 'claude-haiku-5-5';
const MODEL_FALLBACK = 'claude-sonnet-5-5';

const HANDOFF_BTN = { es: 'Transmitir a Daniela', en: 'Pass to Daniela', ru: 'Передать Daniela', ro: 'Transmite Danielei' };

const TOOLS = [{
  name: 'submit_lead',
  description: 'Envía la solicitud a la abogada (Telegram). Llamar solo cuando el usuario haya facilitado un teléfono o correo.',
  input_schema: {
    type: 'object',
    properties: {
      name: { type: 'string', description: 'Nombre del usuario, si lo dio' },
      contact: { type: 'string', description: 'Teléfono o correo facilitado por el usuario' },
      topic: { type: 'string', description: 'Área: penal, civil, familia, empresa, inmuebles, contratos u otra' },
      summary: { type: 'string', description: 'Resumen del asunto en español, 2-4 frases' },
      urgent: { type: 'boolean', description: 'true si hay plazos inminentes, detención o citación' }
    },
    required: ['contact', 'summary']
  }
}];

// ── лимиты ──
// За прокси Render (TRUST_PROXY=1) реальный IP клиента берём из X-Forwarded-For
const TRUST_PROXY = process.env.TRUST_PROXY === '1';
const clientIp = req => (TRUST_PROXY && String(req.headers['x-forwarded-for'] || '').split(',')[0].trim()) || req.socket.remoteAddress || '';
// Разрешённые источники для CORS (если сайт открыт с другого домена, чем бэкенд): через запятую, без слэша на конце
// По умолчанию разрешён боевой сайт на GitHub Pages; дополнительные домены — через переменную ALLOWED_ORIGINS
const ALLOWED_ORIGINS = ['https://rustams060575-bot.github.io', ...(process.env.ALLOWED_ORIGINS || '').split(',')]
  .map(x => x.trim().replace(/\/$/, '')).filter(Boolean);
let globalHits = []; // общий предохранитель на случай подмены IP: не более 150 запросов/мин на весь сервис
const globalLimited = () => { const n = Date.now(); globalHits = globalHits.filter(t => n - t < 60_000); globalHits.push(n); return globalHits.length > 150; };

const MAX_BODY = 150_000, // байт; 30 реплик × 1500 символов кириллицы ≈ 90 КБ
   MAX_MSG = 1500, MAX_TURNS = 14;
const hits = new Map(); // ip → [timestamps]
const limited = ip => {
  const now = Date.now(), arr = (hits.get(ip) || []).filter(t => now - t < 60_000);
  arr.push(now); hits.set(ip, arr);
  return arr.length > 12;
};
setInterval(() => { const n = Date.now(); for (const [k, v] of hits) if (!v.some(t => n - t < 60_000)) hits.delete(k); }, 120_000).unref();

const clean = (s, n) => String(s ?? '').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '').trim().slice(0, n);

async function callClaude(messages, lang) {
  // Кэш промпта: длинная инструкция + инструменты читаются повторно за ~10% цены; язык интерфейса идёт отдельным блоком после кэша
  const body = { model: AGENT_MODEL, max_tokens: 600, tools: TOOLS, messages,
    system: [{ type: 'text', text: SYSTEM, cache_control: { type: 'ephemeral' } }, { type: 'text', text: `Idioma de la interfaz del usuario: ${lang}.` }] };
  for (let attempt = 0; ; attempt++) {
    const r = await fetch((process.env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com') + '/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30_000)
    });
    if (r.status === 404 && attempt === 0 && body.model !== MODEL_FALLBACK) {
      console.error(`Modelo ${body.model} no disponible, vuelvo a ${MODEL_FALLBACK}`);
      AGENT_MODEL = body.model = MODEL_FALLBACK;
      continue;
    }
    if (!r.ok) throw new Error(`Claude ${r.status}: ${(await r.text()).slice(0, 200)}`);
    return r.json();
  }
}
const textOf = j => (j.content || []).filter(b => b.type === 'text').map(b => b.text).join('').trim();

// Заявка уходит в Telegram прямо при вызове submit_lead (onLead). Агент получает результат доставки
// и подтверждает клиенту отправку только если Telegram реально принял сообщение.
async function askClaude(messages, lang, onLead) {
  let j = await callClaude(messages, lang);
  let delivered = false;
  for (let i = 0; i < 2 && j.stop_reason === 'tool_use'; i++) {
    const results = [];
    for (const b of j.content.filter(x => x.type === 'tool_use')) {
      const inp = b.input || {};
      const contact = clean(inp.contact, 120);
      if (b.name !== 'submit_lead' || contact.length < 5) {
        results.push({ type: 'tool_result', tool_use_id: b.id, is_error: true, content: 'Falta un teléfono o correo válido. Pídelo al usuario.' });
        continue;
      }
      if (delivered) { results.push({ type: 'tool_result', tool_use_id: b.id, content: 'Ya enviada.' }); continue; }
      const ok = await onLead({
        name: clean(inp.name, 80), contact, topic: clean(inp.topic, 40),
        summary: clean(inp.summary, 800), urgent: !!inp.urgent
      }).catch(e => (console.error('submit_lead:', e.message), false));
      delivered = delivered || ok;
      results.push(ok
        ? { type: 'tool_result', tool_use_id: b.id, content: 'Solicitud entregada a Daniela. Confirma al usuario con calidez.' }
        : { type: 'tool_result', tool_use_id: b.id, is_error: true, content: 'No se pudo entregar la solicitud por un fallo técnico. NO digas que se envió: discúlpate brevemente y pide al usuario que pulse el botón «' + (HANDOFF_BTN[lang] || HANDOFF_BTN.es) + '» (debajo del chat) o lo intente de nuevo en un momento.' });
    }
    messages = [...messages, { role: 'assistant', content: j.content }, { role: 'user', content: results }];
    j = await callClaude(messages, lang);
  }
  return { text: textOf(j), lead: delivered };
}

async function sendTelegramChunk(text) {
  let err;
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch(`${process.env.TELEGRAM_API_BASE || 'https://api.telegram.org'}/bot${TELEGRAM_BOT_TOKEN}/sendMessage`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chat_id: TELEGRAM_CHAT_ID(), text, disable_web_page_preview: true }),
        signal: AbortSignal.timeout(10_000)
      });
      if (r.ok) return;
      const j = await r.json().catch(() => ({}));
      err = new Error(`Telegram ${r.status}: ${j.description || ''}`);
      if (r.status !== 429 && r.status < 500) break; // 400/401/403 — повторять бессмысленно
      await new Promise(res => setTimeout(res, (j.parameters?.retry_after || i + 1) * 1000));
    } catch (e) { err = e; await new Promise(res => setTimeout(res, 700 * (i + 1))); }
  }
  throw err;
}
// Telegram режет сообщения на 4096 символах: длинный текст отправляем частями по границам строк
async function notifyTelegram(text) {
  if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID()) return false;
  const parts = []; let cur = '';
  for (const line of text.split('\n')) {
    const l = line.slice(0, 3500);
    if ((cur + '\n' + l).length > 3800) { parts.push(cur); cur = l; } else cur = cur ? cur + '\n' + l : l;
  }
  if (cur) parts.push(cur);
  for (let i = 0; i < parts.length; i++) await sendTelegramChunk(parts.length > 1 ? `(${i + 1}/${parts.length})\n${parts[i]}` : parts[i]);
  return true;
}

const TG = m => `${process.env.TELEGRAM_API_BASE || 'https://api.telegram.org'}/bot${TELEGRAM_BOT_TOKEN}/${m}`;
const sameCode = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && timingSafeEqual(x, y); };
async function tgReply(chat_id, text) {
  await fetch(TG('sendMessage'), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ chat_id, text }), signal: AbortSignal.timeout(10_000) }).catch(() => {});
}
// long polling: слушаем только /start <код>; пока владельца нет и код задан
async function claimLoop() {
  let offset = 0;
  while (!ownerChatId && TELEGRAM_INVITE_CODE) {
    try {
      const r = await fetch(TG('getUpdates') + `?timeout=25&offset=${offset}&allowed_updates=%5B%22message%22%5D`, { signal: AbortSignal.timeout(35_000) });
      const j = await r.json();
      if (!j.ok) { await new Promise(res => setTimeout(res, 15_000)); continue; }
      for (const u of j.result) {
        offset = u.update_id + 1;
        const m = u.message;
        if (!m || m.chat?.type !== 'private' || typeof m.text !== 'string') continue;
        const code = (m.text.match(/^\/start(?:@\w+)?\s+(\S+)/) || [])[1];
        if (!code || !sameCode(code, TELEGRAM_INVITE_CODE)) {
          await tgReply(m.chat.id, 'Este enlace no es válido. Pide a tu asistente un enlace de invitación nuevo.');
          continue;
        }
        ownerChatId = String(m.chat.id);
        try { writeFileSync(OWNER_FILE, JSON.stringify({ chat_id: ownerChatId, claimed_at: new Date().toISOString() })); } catch {}
        console.log(`Владелец бота назначен: chat_id ${ownerChatId}. Впишите его в TELEGRAM_CHAT_ID и удалите TELEGRAM_INVITE_CODE.`);
        await tgReply(m.chat.id, `Hola${m.from?.first_name ? ', ' + m.from.first_name : ''}. Ya eres la administradora y titular de este asistente: aquí recibirás las solicitudes de tus clientes, 24/7.

Tu ID de chat: ${ownerChatId}`);
        break;
      }
    } catch { await new Promise(res => setTimeout(res, 5_000)); }
  }
}

const LANG_NAMES = { es: 'Español', en: 'English', ru: 'Русский', ro: 'Română' };
const fmtDialog = history => history.map(m => (m.role === 'user' ? '👤 Клиент: ' : '🤖 Агент: ') + m.content).join('\n');
const fmtTime = () => new Intl.DateTimeFormat('ru-RU', { dateStyle: 'short', timeStyle: 'short', timeZone: 'Europe/Madrid' }).format(new Date());
// Единый формат заявки для Даниэлы
function formatLead({ title, urgent, sid, lang, name, contact, topic, summary, history }) {
  return [
    `📨 ${title}`,
    urgent ? '🔴 СРОЧНО' : '',
    `Имя: ${name || '—'}`,
    `Контакт: ${contact}`,
    `Язык интерфейса: ${LANG_NAMES[lang] || lang}`,
    `Тема: ${topic || '—'}`,
    `Сессия: ${sid} · ${fmtTime()} (Аликанте)`,
    '',
    `Суть обращения: ${summary || '— (не указана; см. переписку)'}`,
    '',
    '— Полный диалог —',
    fmtDialog(history)
  ].filter((l, i) => l !== '' || i > 0).join('\n');
}

async function handleChat(body) {
  const lang = ['es', 'en', 'ru', 'ro'].includes(body.lang) ? body.lang : 'es';
  const sid = clean(body.sid, 24) || '—';
  const topic = clean(body.topic, 40), name = clean(body.name, 80), contact = clean(body.contact, 120);
  const history = (Array.isArray(body.messages) ? body.messages : []).slice(-MAX_TURNS)
    .map(m => ({ role: m?.role === 'assistant' ? 'assistant' : 'user', content: clean(m?.content, MAX_MSG) }))
    .filter(m => m.content);
  while (history.length && history[0].role !== 'user') history.shift();
  if (!history.length || history[history.length - 1].role !== 'user') return [400, { error: 'bad_request' }];

  const head = `[${sid}] ${lang.toUpperCase()}${topic ? ' · ' + topic : ''}${name ? ' · ' + name : ''}`;

  // Передача заявки адвокату: только Telegram (без Claude), с перепиской
  if (body.handoff) {
    if (contact.length < 5) return [400, { error: 'contact_required' }];
    const sent = await notifyTelegram(formatLead({
      title: 'Заявка с сайта (кнопка «Передать»)', urgent: !!body.urgent || topic === 'ur', sid, lang, name, contact, topic,
      summary: history.filter(m => m.role === 'user').map(m => m.content).join(' / ').slice(0, 500), history
    })).catch(e => (console.error(e.message), false));
    return sent ? [200, { ok: true }] : [502, { error: 'notify_failed' }];
  }

  // Обычное сообщение: ответ Claude + уведомление в Telegram параллельно
  const last = history[history.length - 1].content;
  const [reply, tg] = await Promise.allSettled([
    askClaude(history, lang, lead => {
      if (sentLeads.has(sid + '|' + lead.contact)) return Promise.resolve(true); // дубль в рамках сессии не шлём
      return notifyTelegram(formatLead({
        title: 'Заявка с сайта (оформил AI-агент)', urgent: lead.urgent || topic === 'ur', sid, lang,
        name: lead.name || name, contact: lead.contact, topic: lead.topic || topic, summary: lead.summary, history
      })).then(() => { rememberLead(sid + '|' + lead.contact); return true; });
    }),
    history.filter(m => m.role === 'user').length === 1
      ? notifyTelegram(`💬 Новый диалог на сайте\n${head}\n\n${last}`)
      : Promise.resolve(false)
  ]);
  if (tg.status === 'rejected') console.error(tg.reason.message);
  if (reply.status === 'rejected') { console.error(reply.reason.message); return [502, { error: 'ai_unavailable' }]; }
  const { text, lead } = reply.value;
  const leadSent = lead;
  return [200, { reply: text || '…', lead: leadSent }];
}

const sentLeads = new Set(); // ограничим размер, чтобы не росло бесконечно
const rememberLead = k => { sentLeads.add(k); if (sentLeads.size > 500) sentLeads.delete(sentLeads.values().next().value); };

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.jpg': 'image/jpeg', '.png': 'image/png', '.mp3': 'audio/mpeg', '.mp4': 'video/mp4', '.svg': 'image/svg+xml' };

http.createServer(async (req, res) => {
  let cors = {};
  const send = (code, obj) => { res.writeHead(code, { ...cors, 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(obj)); };
  try {
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/healthz') return send(200, { ok: true });
    if (url.pathname === '/api/chat') {
      // CORS: свой домен — всегда можно; чужой — только из ALLOWED_ORIGINS
      const origin = req.headers.origin;
      if (origin) {
        const same = (() => { try { return new URL(origin).host === req.headers.host; } catch { return false; } })();
        if (!same && !ALLOWED_ORIGINS.includes(origin)) return send(403, { error: 'origin_not_allowed' });
        cors = { 'access-control-allow-origin': origin, vary: 'Origin' };
      }
      if (req.method === 'OPTIONS') {
        res.writeHead(204, { ...cors, 'access-control-allow-methods': 'POST, OPTIONS', 'access-control-allow-headers': 'content-type', 'access-control-max-age': '86400' });
        return res.end();
      }
      if (req.method !== 'POST') return send(405, { error: 'method' });
      if (globalLimited() || limited(clientIp(req))) return send(429, { error: 'rate_limited' });
      if (!ANTHROPIC_API_KEY) return send(503, { error: 'not_configured' });
      const chunks = []; let size = 0;
      for await (const c of req) { size += c.length; if (size > MAX_BODY) return send(413, { error: 'too_large' }); chunks.push(c); }
      let body; try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return send(400, { error: 'bad_json' }); }
      if (!body || typeof body !== 'object') return send(400, { error: 'bad_json' });
      const [code, out] = await handleChat(body);
      return send(code, out);
    }
    // статика (без server/, tools/, dot-файлов)
    let dec; try { dec = decodeURIComponent(url.pathname); } catch { res.writeHead(400); return res.end('Bad request'); }
    const rel = normalize(dec).replace(/^[/\\]+/, '') || 'index.html';
    const file = resolve(SITE, rel);
    const parts = rel.split(sep);
    if (!file.startsWith(SITE + sep) || parts.some(p => p.startsWith('.')) || ['server', 'tools', 'node_modules'].includes(parts[0]) || !(extname(file) in MIME)) {
      res.writeHead(404); return res.end('Not found');
    }
    const data = await readFile(file);
    res.writeHead(200, { 'content-type': MIME[extname(file)] || 'application/octet-stream' });
    res.end(data);
  } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'EISDIR') { res.writeHead(404); return res.end('Not found'); }
    console.error(e); send(500, { error: 'server' });
  }
}).listen(PORT, () => {
  console.log(`Сайт + /api/chat: http://127.0.0.1:${PORT}/index.html` + (ALLOWED_ORIGINS.length ? ` · CORS: ${ALLOWED_ORIGINS.join(', ')}` : ''));
  console.log(`Ключи: ANTHROPIC=${ANTHROPIC_API_KEY ? 'ok' : 'НЕТ'} · TELEGRAM_BOT_TOKEN=${TELEGRAM_BOT_TOKEN ? 'ok' : 'НЕТ'} · TELEGRAM_CHAT_ID=${TELEGRAM_CHAT_ID() ? 'ok' : 'НЕТ'}`);
  if (TELEGRAM_BOT_TOKEN) fetch(`${process.env.TELEGRAM_API_BASE || 'https://api.telegram.org'}/bot${TELEGRAM_BOT_TOKEN}/getMe`, { signal: AbortSignal.timeout(8000) })
    .then(r => r.json()).then(j => { if (j.ok && TELEGRAM_INVITE_CODE && !ownerChatId) { console.log(`Ссылка-приглашение для владельца: https://t.me/${j.result.username}?start=${TELEGRAM_INVITE_CODE}`); claimLoop(); } console.log(j.ok ? `Telegram-бот: @${j.result.username} — подключён` : 'Telegram: токен отклонён (' + j.description + ')'); })
    .catch(e => console.log('Telegram: нет связи (' + e.message + ')'));
});
