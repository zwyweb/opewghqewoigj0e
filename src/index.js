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

const NAMES = { en: 'English', ru: 'Russian', uk: 'Ukrainian' };

async function viaLLM(env, text, from, to) {
  const single = !/\s/.test(text);
  const system = single
    ? `You are a bilingual ${NAMES[from]}-${NAMES[to]} dictionary. Give the most common standard dictionary translations of the word, most frequent meaning first, at most 5, comma separated, lowercase. Never transliterate, avoid slang. Output only the translations.`
    : `Translate from ${NAMES[from]} to ${NAMES[to]}. Keep the meaning, gender and register exact. It may be a dictionary definition. Output only the translation.`;
  const r = await env.AI.run('@cf/google/gemma-4-26b-a4b-it', {
    messages: [{ role: 'system', content: system }, { role: 'user', content: text }],
    temperature: 0,
    max_completion_tokens: 1500,
    chat_template_kwargs: { enable_thinking: false }
  });
  const out = (r?.choices?.[0]?.message?.content || r?.response || '').trim();
  if (!out) throw new Error('llm');
  return out;
}

async function translate(env, params) {
  const text = (params.get('text') || '').trim();
  const from = params.get('from'), to = params.get('to');
  const ok = l => l === 'en' || LANGS.includes(l);
  if (!text || text.length > 2000 || !ok(from) || !ok(to) || from === to) return reply({ error: 'bad_request' }, 0, 400);
  try {
    return reply({ text: await viaLLM(env, text, from, to) }, 7 * DAY);
  } catch (e) {
    console.log('llm failed', e.message);
    // запасной переводчик хуже, поэтому его ответ кэшируем ненадолго
    const r = await env.AI.run('@cf/meta/m2m100-1.2b', { text, source_lang: from, target_lang: to });
    return reply({ text: r.translated_text }, 60);
  }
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
