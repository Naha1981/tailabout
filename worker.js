// Tailabout worker — API only; static PWA + OpenGeoWorld world served from assets.
export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === '/api/config') {
      const live = !!env.SALES_LIVE;
      return json({
        yoco: live ? (env.YOCO_DUO_LINK || '') : '',
        yocoSong: live ? (env.YOCO_SONG_LINK || '') : '',
        product: 'Christmas Duo Pack',
        price: 'R149',
        currency: 'ZAR'
      });
    }
    if (url.pathname === '/api/unlock' && request.method === 'POST') {
      if (tooBig(request, 4096)) return json({ ok: false }, 413);
      if (limited(request, 'unlock', 30)) return json({ ok: false, throttled: true }, 429);
      let body; try { body = await request.json(); } catch { return json({ ok: false }, 400); }
      const tier = body.tier === 'song' ? 'song' : 'duo';
      const code = typeof body.code === 'string' ? body.code.trim().toUpperCase() : '';
      if (!code) return json({ ok: false });
      // single-use per-order codes live in D1
      if (env.WALL) {
        const h = await sha256(tier + ':' + code);
        const row = await env.WALL.prepare('SELECT code, used FROM tailabout_codes WHERE code = ? AND pack = ?').bind(h, tier).first();
        if (row) {
          if (row.used) return json({ ok: false, used: true });
          await env.WALL.prepare('UPDATE tailabout_codes SET used = 1, used_ts = ? WHERE code = ?').bind(Date.now(), h).run();
          return json({ ok: true, tier, singleUse: true });
        }
      }
      const secret = tier === 'song' ? env.SONG_CODE : env.DUO_CODE;
      if (!secret) return json({ ok: false, pending: true });
      const ok = code === secret.trim().toUpperCase();
      return json({ ok, tier });
    }
    // Admin: issue single-use codes. Header X-Admin-Key must match the ADMIN_KEY secret.
    if (url.pathname === '/api/admin/codes' && request.method === 'POST') {
      if (!env.ADMIN_KEY || request.headers.get('x-admin-key') !== env.ADMIN_KEY) return json({ ok: false }, 401);
      if (limited(request, 'admincodes', 40)) return json({ ok: false }, 429);
      let body; try { body = await request.json(); } catch { return json({ error: 'bad request' }, 400); }
      const pack = body.pack === 'song' ? 'song' : 'duo';
      const count = Math.min(Math.max(1, body.count | 0 || 1), 20);
      const codes = [];
      for (let i = 0; i < count; i++) {
        const c = genCode();
        await env.WALL.prepare('INSERT INTO tailabout_codes (code, pack, used, created_ts) VALUES (?,?,0,?)').bind(await sha256(pack + ':' + c), pack, Date.now()).run();
        codes.push(c);
      }
      return json({ ok: true, pack, codes });
    }
    if (url.pathname === '/api/admin/codes' && request.method === 'GET') {
      if (!env.ADMIN_KEY || request.headers.get('x-admin-key') !== env.ADMIN_KEY) return json({ ok: false }, 401);
      const pack = url.searchParams.get('pack') === 'song' ? 'song' : 'duo';
      const rows = await env.WALL.prepare('SELECT used, COUNT(*) n FROM tailabout_codes WHERE pack = ? GROUP BY used').bind(pack).all();
      return json({ ok: true, pack, stats: rows.results || [] });
    }
    if (url.pathname === '/api/letter' && request.method === 'POST') {
      if (tooBig(request)) return json({ ok: false }, 413);
      if (limited(request, 'letter', 12)) return json({ ok: false, throttled: true }, 429);
      let body; try { body = await request.json(); } catch { return json({ error: 'bad request' }, 400); }
      const pet = String(body.petName || 'your pet').slice(0, 40);
      const owner = String(body.ownerName || 'their favourite human').slice(0, 40);
      const species = String(body.species || 'pet').slice(0, 20);
      const profile = String(body.profile || '').slice(0, 300);
      const prompt = `Write a short letter to Santa, written by ${pet}, a ${species}, whose favourite human is ${owner}. ${profile ? 'About the pet: ' + profile + ' ' : ''}It must sound like THIS pet actually wrote it: warm, funny, a little cheeky, full of small ${species} details (treats, walks, naps, mischief) that match the description. It mentions one kind thing ${owner} did this year and asks Santa for something for ${owner}, not just for itself. Under 130 words. Sign it from ${pet}. Plain text, no title, no markdown.`;
      const bad = t => !t || t.length < 90 || t.length > 1200 || /\[|as an ai|lorem ipsum/i.test(t) || !t.toLowerCase().includes(pet.toLowerCase().slice(0, 3));
      try {
        const r = await env.AI.run('@cf/meta/llama-3.3-70b-instruct-fp8-fast', { messages: [{ role: 'user', content: prompt }], max_tokens: 320 });
        let letter = String(r.response || '').trim();
        if (bad(letter)) {
          const r2 = await env.AI.run('@cf/meta/llama-3.3-70b-instruct-fp8-fast', { messages: [{ role: 'user', content: prompt + ' Keep it simple and heartfelt.' }], max_tokens: 320 });
          letter = String(r2.response || '').trim();
        }
        if (bad(letter)) return json({ ok: false }, 502);
        return json({ ok: true, letter });
      } catch (e) { return json({ ok: false, err: String(e && e.message ? e.message : e).slice(0,300) }, 500); }
    }

    if (url.pathname === '/api/memorial' && request.method === 'POST') {
      if (tooBig(request)) return json({ ok: false }, 413);
      if (limited(request, 'memorial', 6)) return json({ ok: false, throttled: true }, 429);
      let body; try { body = await request.json(); } catch { return json({ error: 'bad request' }, 400); }
      if (!env.WALL) return json({ ok: false }, 503);
      const name = String(body.name || '').trim().slice(0, 40);
      const years = String(body.years || '').trim().slice(0, 24);
      const line = String(body.line || '').trim().slice(0, 90);
      const species = ['dog', 'cat', 'other'].includes(String(body.species || '').toLowerCase()) ? String(body.species).toLowerCase() : 'other';
      if (name.length < 2) return json({ ok: false, error: 'name' }, 400);
      const dirty = t => /https?:|\bw{3}\.|@|\d{7,}|\bnigg|\bfuck|\bshit\b|\bcunt/i.test(t);
      if (dirty(name) || dirty(line) || dirty(years)) return json({ ok: false, error: 'moderation' }, 400);
      const id = crypto.randomUUID().replace(/-/g, '').slice(0, 10);
      await env.WALL.prepare('INSERT INTO tailabout_memorials (id,name,years,line,species,candles,ts) VALUES (?,?,?,?,?,0,?)')
        .bind(id, name, years, line, species, Date.now()).run();
      return json({ ok: true, id });
    }
    if (url.pathname === '/api/memorial/wall') {
      if (!env.WALL) return json({ ok: false, items: [] }, 503);
      const items = await env.WALL.prepare('SELECT id,name,years,line,species,candles FROM tailabout_memorials ORDER BY ts DESC LIMIT 24').all();
      const tot = await env.WALL.prepare('SELECT COUNT(*) n, COALESCE(SUM(candles),0) c FROM tailabout_memorials').first();
      return json({ ok: true, items: items.results || [], total: tot ? tot.n : 0, candlesLit: tot ? tot.c : 0 });
    }
    if (url.pathname === '/api/memorial/candle' && request.method === 'POST') {
      if (tooBig(request, 4096)) return json({ ok: false }, 413);
      let body0; try { body0 = await request.clone().json(); } catch {}
      if (limited(request, 'candle', 60) || limited(request, 'candle:' + String(body0 && body0.id || ''), 6)) return json({ ok: false, throttled: true }, 429);
      let body; body = body0; try { body = await request.json(); } catch { return json({ error: 'bad request' }, 400); }
      if (!env.WALL) return json({ ok: false }, 503);
      const id = String(body.id || '').replace(/[^a-z0-9]/gi, '').slice(0, 16);
      if (!id) return json({ ok: false }, 400);
      await env.WALL.prepare('UPDATE tailabout_memorials SET candles = candles + 1 WHERE id = ?').bind(id).run();
      const row = await env.WALL.prepare('SELECT candles FROM tailabout_memorials WHERE id = ?').bind(id).first();
      return json({ ok: true, candles: row ? row.candles : 0 });
    }

    if (url.pathname === '/api/story' && request.method === 'POST') {
      if (tooBig(request)) return json({ ok: false }, 413);
      if (limited(request, 'story', 12)) return json({ ok: false, throttled: true }, 429);
      let body; try { body = await request.json(); } catch { return json({ error: 'bad request' }, 400); }
      const pet = String(body.petName || 'your pet').slice(0, 40);
      const owner = String(body.ownerName || 'their favourite human').slice(0, 40);
      const species = String(body.species || 'pet').slice(0, 20);
      const wish = String(body.wish || 'explore a glowing forest').slice(0, 80);
      const profile = String(body.profile || '').slice(0, 300);
      const prompt = `Write a tiny adventure story (3 short paragraphs, under 150 words total) about ${owner} and their ${species} ${pet} in a dreamlike fantasy world. ${profile ? 'About the pet: ' + profile + ' ' : ''}In the story they ${wish}. Warm, vivid, a little magical, written for the owner to keep. The pet's personality must match the description. Plain text, no title, no markdown.`;
      const bad = t => !t || t.length < 140 || t.length > 1600 || /\[|as an ai|lorem ipsum/i.test(t) || !t.toLowerCase().includes(pet.toLowerCase().slice(0, 3));
      try {
        const r = await env.AI.run('@cf/meta/llama-3.3-70b-instruct-fp8-fast', { messages: [{ role: 'user', content: prompt }], max_tokens: 420 });
        let story = String(r.response || '').trim();
        if (bad(story)) {
          const r2 = await env.AI.run('@cf/meta/llama-3.3-70b-instruct-fp8-fast', { messages: [{ role: 'user', content: prompt + ' Keep it simple and warm.' }], max_tokens: 420 });
          story = String(r2.response || '').trim();
        }
        if (bad(story)) return json({ ok: false }, 502);
        return json({ ok: true, story });
      } catch (e) { return json({ ok: false }, 500); }
    }
    if (url.pathname === '/api/heroes' && request.method === 'POST') {
      if (limited(request, 'heroes', 8)) return json({ error: 'throttled' }, 429);
      return heroes(request, env);
    }
    if (url.pathname === '/admin' && env.ASSETS) {
      return env.ASSETS.fetch(new Request(new URL('/index.html', url), request));
    }
    return json({ error: 'not found' }, 404);
  }
};


// Best-effort per-IP rate limiting (per isolate; resets when the isolate recycles).
const RL = new Map();
function limited(request, key, max, windowMs = 864e5) {
  const ip = request.headers.get('cf-connecting-ip') || 'anon';
  const k = key + ':' + ip;
  const now = Date.now();
  let e = RL.get(k);
  if (!e || now - e.t > windowMs) { e = { t: now, n: 0 }; RL.set(k, e); }
  e.n++;
  if (RL.size > 5000) RL.clear();
  return e.n > max;
}
function tooBig(request, max = 32768) {
  return Number(request.headers.get('content-length') || 0) > max;
}
async function sha256(t) {
  const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(t));
  return [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('');
}
function genCode() {
  const a = crypto.getRandomValues(new Uint8Array(12));
  const cs = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let s = '';
  for (const x of a) s += cs[x % 32];
  return 'TA-' + s.slice(0, 4) + '-' + s.slice(4, 8) + '-' + s.slice(8);
}

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
}

const MAX_BODY = 8 * 1024 * 1024;
let lastDescribeError = null;

async function heroes(request, env) {
  lastDescribeError = null;
  const len = Number(request.headers.get('content-length') || 0);
  if (len > MAX_BODY) return json({ error: 'photos too large' }, 413);
  let body;
  try { body = await request.json(); } catch { return json({ error: 'bad request' }, 400); }
  const { owner, pet, petName, species, breed } = body || {};
  if (!owner || !pet || typeof owner !== 'string' || typeof pet !== 'string') return json({ error: 'two photos required' }, 400);

  const ownerBytes = dataUrlToBytes(owner);
  const petBytes = dataUrlToBytes(pet);
  if (!ownerBytes || !petBytes) return json({ error: 'unsupported photo format' }, 400);

  // Photos are described in-memory, then stylised portraits are painted.
  // Nothing is written to any store; the bytes leave with this response.
  const [ownerDesc, petDesc] = await Promise.all([
    describe(env, ownerBytes, 'person'),
    describe(env, petBytes, species === 'Cat' ? 'cat' : species === 'Dog' ? 'dog' : 'pet')
  ]);

  const ownerPrompt =
    'Flat vector adventure-game character portrait, chest-up, of a friendly explorer. ' +
    (ownerDesc || 'A cheerful person ready for adventure.') +
    ' Bold simple geometric shapes, clean silhouette, warm cream background, deep forest green outfit with a tangerine scarf accent, premium modern adventure film style, soft even light, no text, no words, no watermark, no photorealism.';
  const petPrompt =
    'Flat vector adventure-game character portrait, chest-up, of a heroic ' +
    ((breed ? breed + ' ' : '') + (species || 'dog').toLowerCase()) +
    (petName ? ' named ' + petName : '') + '. ' +
    (petDesc || 'Bright eyes, alert friendly expression.') +
    ' Bold simple geometric shapes, clean silhouette, warm cream background, a small lime-green bandana, premium modern adventure film style, soft even light, no text, no words, no watermark, no photorealism.';

  const [ownerImg, petImg] = await Promise.all([paint(env, ownerPrompt), paint(env, petPrompt)]);
  if (!ownerImg || !petImg || ownerImg.startsWith('ERR:') || ownerImg.startsWith('NOIMAGE:') || petImg.startsWith('ERR:') || petImg.startsWith('NOIMAGE:'))
    return json({ error: 'generation failed', owner: String(ownerImg).slice(0, 320), pet: String(petImg).slice(0, 320) }, 502);

  return json({
    ownerHero: 'data:image/jpeg;base64,' + ownerImg,
    petHero: 'data:image/jpeg;base64,' + petImg,
    described: { owner: !!ownerDesc, pet: !!petDesc },
    describeError: lastDescribeError || undefined
  });
}

function dataUrlToBytes(d) {
  const m = /^data:image\/(jpeg|jpg|png|webp);base64,(.+)$/.exec(d || '');
  if (!m) return null;
  try {
    const bin = atob(m[2]);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch { return null; }
}

async function describe(env, bytes, kind) {
  const prompt = kind === 'person'
    ? 'Describe this person for a character artist in 25 words or fewer. Focus on gender presentation, approximate age range, skin tone, hair colour and style, glasses or facial hair. Do not identify who they are.'
    : 'Describe this ' + kind + ' for a character artist in 25 words or fewer. Focus on breed guess, coat colour and pattern, markings, ear shape and expression.';
  const call = () => env.AI.run('@cf/meta/llama-3.2-11b-vision-instruct', {
    prompt,
    image: Array.from(bytes),
    max_tokens: 90,
    temperature: 0.2
  });
  try {
    let r = await call();
    let text = r && (r.response || r.description || '');
    if (!text && r && r.error && /agree|license/i.test(String(r.error))) {
      await env.AI.run('@cf/meta/llama-3.2-11b-vision-instruct', { prompt: 'agree' });
      r = await call();
      text = r && (r.response || r.description || '');
    }
    return (text || '').trim().slice(0, 240) || null;
  } catch (e) {
    const msg = (e && (e.message || e.toString())) || '';
    if (/agree|license/i.test(msg)) {
      try {
        await env.AI.run('@cf/meta/llama-3.2-11b-vision-instruct', { prompt: 'agree' });
        const r2 = await call();
        const t2 = r2 && (r2.response || r2.description || '');
        return (t2 || '').trim().slice(0, 240) || null;
      } catch (e2) {
        lastDescribeError = ('retry: ' + (e2 && (e2.message || e2.toString()))).slice(0, 300);
        return null;
      }
    }
    lastDescribeError = msg.slice(0, 300);
    return null; // fall back to form fields only
  }
}

async function paint(env, prompt) {
  try {
    const r = await env.AI.run('@cf/black-forest-labs/flux-1-schnell', { prompt });
    return r && r.image ? r.image : 'NOIMAGE:' + JSON.stringify(r).slice(0, 300);
  } catch (e) {
    return 'ERR:' + (e && (e.message || e.toString())).slice(0, 300);
  }
}
