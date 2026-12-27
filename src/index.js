const DAY = 86400;
const LANGS = ['ru', 'uk'];
const AUDIO_HOST = 'api.dictionaryapi.dev';

// Наружу уходят только эти заголовки: ничего из запроса пользователя не пересылается
const upstream = (url, ms = 8000) => fetch(url, {
  headers: { 'User-Agent': 'slovar-worker', Accept: '*/*' },
  signal: AbortSignal.timeout(ms)
});

async function getJSON(url, ms) {
  const r = await upstream(url, ms);
  if (!r.ok) throw Object.assign(new Error('upstream ' + r.status), { status: r.status });
  return r.json();
}

// устаревший ответ отдаётся сразу, а обновляется в фоне
const cache = ttl => ttl ? `public, max-age=${ttl}, stale-while-revalidate=${DAY}` : 'no-store';
const reply = (data, ttl = 0, status = 200) => Response.json(data, {
  status,
  headers: { 'Cache-Control': cache(ttl) }
});

async function fromMain(word) {
  const data = await getJSON('https://api.dictionaryapi.dev/api/v2/entries/en/' + encodeURIComponent(word), 3500);
  const ph = data.flatMap(e => e.phonetics || []);
  return {
    word: data[0].word,
    phonetic: data[0].phonetic || ph.find(p => p.text)?.text || '',
    audio: ph.find(p => p.audio)?.audio || '',
    meanings: data.flatMap(e => e.meanings).map(m => ({
      pos: m.partOfSpeech,
      defs: m.definitions.slice(0, 6).map(d => ({ definition: d.definition, example: d.example || '' })),
      syn: [...(m.synonyms || []), ...m.definitions.flatMap(d => d.synonyms || [])],
      ant: [...(m.antonyms || []), ...m.definitions.flatMap(d => d.antonyms || [])]
    }))
  };
}

async function fromBackup(word) {
  const [hit] = await getJSON('https://api.datamuse.com/words?md=d&max=1&sp=' + encodeURIComponent(word));
  if (!hit?.defs || hit.word.toLowerCase() !== word.toLowerCase()) return null;
  const names = { n: 'noun', v: 'verb', adj: 'adjective', adv: 'adverb' };
  const groups = {};
  for (const line of hit.defs) {
    const [p, definition] = line.split('\t');
    (groups[names[p] || 'other'] ||= []).push({ definition, example: '' });
  }
  return { word: hit.word, phonetic: '', audio: '', meanings: Object.entries(groups).map(([pos, defs]) => ({ pos, defs: defs.slice(0, 6), syn: [], ant: [] })) };
}

async function word(q) {
  const list = rel => getJSON(`https://api.datamuse.com/words?max=20&${rel}=${encodeURIComponent(q)}`)
    .then(d => d.map(x => x.word)).catch(() => null);
  let degraded = false;
  const main = fromMain(q).catch(e => {
    if (e.status !== 404) degraded = true;
    return fromBackup(q);
  });
  const [info, syn, ant] = await Promise.all([main, list('rel_syn'), list('rel_ant')]);
  if (!info) return reply({ error: 'not_found' }, degraded ? 0 : DAY, 404);
  // неполный ответ кэшируем ненадолго
  const ttl = degraded || !syn || !ant ? 60 : 7 * DAY;
  return reply({ ...info, syn: syn || [], ant: ant || [] }, ttl);
}

// MyMemory принимает до 500 байт, длинный текст режем по словам
function chunks(text, max = 450) {
  const size = s => new TextEncoder().encode(s).length;
  const out = [];
  let cur = '';
  for (let w of text.split(/\s+/).filter(Boolean)) {
    while (size(w) > max) {
      const part = Array.from(w).slice(0, 100).join('');
      if (cur) { out.push(cur); cur = ''; }
      out.push(part);
      w = w.slice(part.length);
    }
    const next = cur ? cur + ' ' + w : w;
    if (size(next) > max) { out.push(cur); cur = w; } else cur = next;
  }
  if (cur) out.push(cur);
  return out;
}

async function viaAI(env, text, from, to) {
  const r = await env.AI.run('@cf/meta/m2m100-1.2b', { text, source_lang: from, target_lang: to });
  if (!r?.translated_text) throw new Error('ai');
  return r.translated_text;
}

async function viaMyMemory(text, from, to) {
  const d = await getJSON(`https://api.mymemory.translated.net/get?q=${encodeURIComponent(text)}&langpair=${from}|${to}`);
  if (Number(d.responseStatus) !== 200) throw new Error('mymemory');
  return d.responseData.translatedText;
}

async function translate(env, params) {
  const text = (params.get('text') || '').trim();
  const from = params.get('from'), to = params.get('to');
  const ok = l => l === 'en' || LANGS.includes(l);
  if (!text || text.length > 2000 || !ok(from) || !ok(to) || from === to) return reply({ error: 'bad_request' }, 0, 400);
  // одно слово: сначала MyMemory; фразы: сначала Workers AI. Второй сервис запасной
  const mm = p => viaMyMemory(p, from, to), ai = p => viaAI(env, p, from, to);
  const [first, second] = /\s/.test(text) ? [ai, mm] : [mm, ai];
  // куски переводятся параллельно
  const parts = await Promise.all(chunks(text).map(p => first(p).catch(() => second(p))));
  return reply({ text: parts.join(' ') }, 30 * DAY);
}

async function audio(params) {
  let url;
  try { url = new URL(params.get('u')); } catch { return reply({ error: 'bad_request' }, 0, 400); }
  // только аудио словаря, чтобы воркер не стал открытым прокси
  if (url.protocol !== 'https:' || url.hostname !== AUDIO_HOST || !url.pathname.startsWith('/media/')) return reply({ error: 'bad_request' }, 0, 400);
  const r = await upstream(url);
  if (!r.ok) return reply({ error: 'upstream' }, 0, 502);
  return new Response(r.body, { headers: { 'Content-Type': 'audio/mpeg', 'Cache-Control': cache(30 * DAY) } });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method !== 'GET') return reply({ error: 'method' }, 0, 405);
    if (env.LIMIT) {
      const { success } = await env.LIMIT.limit({ key: request.headers.get('CF-Connecting-IP') || 'local' });
      if (!success) return reply({ error: 'rate_limit' }, 0, 429);
    }
    try {
      if (url.pathname === '/api/word') {
        const q = (url.searchParams.get('q') || '').trim().toLowerCase();
        if (!q || q.length > 60) return reply({ error: 'bad_request' }, 0, 400);
        return await word(q);
      }
      if (url.pathname === '/api/translate') return await translate(env, url.searchParams);
      if (url.pathname === '/api/audio') return await audio(url.searchParams);
      // проверка: что видит сторонний сервер, когда к нему обращается воркер
      if (url.pathname === '/api/check') return reply(await getJSON('https://httpbin.org/get'));
      return reply({ error: 'not_found' }, 0, 404);
    } catch {
      return reply({ error: 'upstream' }, 0, 502);
    }
  }
};
