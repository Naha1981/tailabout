// Tailabout worker — API only; static PWA + OpenGeoWorld world served from assets.
async function hmacB64(secret, msg) {
  let key;
  try { key = Uint8Array.from(atob(secret), c => c.charCodeAt(0)); } catch { key = new TextEncoder().encode(secret); }
  const ck = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', ck, new TextEncoder().encode(msg));
  return btoa(String.fromCharCode(...new Uint8Array(sig)));
}
async function setting(env, k) {
  if (!env.WALL) return '';
  try {
    const row = await env.WALL.prepare('SELECT v FROM tailabout_settings WHERE k = ?').bind(k).first();
    return row ? String(row.v || '') : '';
  } catch { return ''; }
}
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
    // Auth: passwordless email sign-in. start -> 6-digit code via Resend; verify -> session cookie.
    if (url.pathname === '/api/auth/start' && request.method === 'POST') {
      if (tooBig(request, 4096)) return json({ ok: false }, 413);
      if (limited(request, 'authstart', 30)) return json({ ok: false, throttled: true }, 429);
      let body; try { body = await request.json(); } catch { return json({ ok: false }, 400); }
      const email = String(body.email || '').trim().toLowerCase().slice(0, 200);
      if (!/^[^@\s]{1,100}@[^@\s]{1,100}\.[^@\s]{2,}$/.test(email)) return json({ ok: false, error: 'bad_email' }, 400);
      const code = String(Math.floor(100000 + Math.random() * 900000));
      const hash = await sha256(code + ':' + email);
      await env.WALL.prepare('CREATE TABLE IF NOT EXISTS tailabout_auth (email TEXT PRIMARY KEY, code_hash TEXT, expires_ts INTEGER, tries INTEGER DEFAULT 0)').run();
      await env.WALL.prepare('INSERT INTO tailabout_auth (email, code_hash, expires_ts, tries) VALUES (?,?,?,0) ON CONFLICT(email) DO UPDATE SET code_hash=excluded.code_hash, expires_ts=excluded.expires_ts, tries=0')
        .bind(email, hash, Date.now() + 10 * 60 * 1000).run();
      const rk = await setting(env, 'resend_api_key');
      if (!rk) return json({ ok: false, error: 'no_mailer' }, 503);
      const site = url.origin;
      const rs = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { 'authorization': 'Bearer ' + rk, 'content-type': 'application/json' },
        body: JSON.stringify({
          from: 'Tailabout <hello@nahalabs.co.za>',
          to: [email],
          subject: code + ' is your Tailabout sign-in code',
          text: 'Your Tailabout sign-in code is ' + code + '. It works for 10 minutes. If you did not ask for it, ignore this email. - Tailabout (' + site + ')'
        })
      });
      if (!rs.ok) return json({ ok: false, error: 'mail_' + rs.status }, 502);
      return json({ ok: true });
    }
    if (url.pathname === '/api/auth/verify' && request.method === 'POST') {
      if (tooBig(request, 4096)) return json({ ok: false }, 413);
      if (limited(request, 'authverify', 60)) return json({ ok: false, throttled: true }, 429);
      let body; try { body = await request.json(); } catch { return json({ ok: false }, 400); }
      const email = String(body.email || '').trim().toLowerCase().slice(0, 200);
      const code = String(body.code || '').trim();
      const row = await env.WALL.prepare('SELECT code_hash, expires_ts, tries FROM tailabout_auth WHERE email = ?').bind(email).first();
      if (!row || !row.code_hash || row.expires_ts < Date.now() || row.tries >= 8) return json({ ok: false, error: 'bad_code' }, 401);
      const hash = await sha256(code + ':' + email);
      if (hash !== row.code_hash) {
        await env.WALL.prepare('UPDATE tailabout_auth SET tries = tries + 1 WHERE email = ?').bind(email).run();
        return json({ ok: false, error: 'bad_code' }, 401);
      }
      await env.WALL.prepare('DELETE FROM tailabout_auth WHERE email = ?').bind(email).run();
      await env.WALL.prepare('CREATE TABLE IF NOT EXISTS tailabout_sessions (token_hash TEXT PRIMARY KEY, email TEXT, created_ts INTEGER, expires_ts INTEGER)').run();
      const token = crypto.randomUUID() + crypto.randomUUID();
      const th = await sha256(token);
      await env.WALL.prepare('INSERT INTO tailabout_sessions (token_hash, email, created_ts, expires_ts) VALUES (?,?,?,?)')
        .bind(th, email, Date.now(), Date.now() + 30 * 864e5).run();
      return json({ ok: true, email }, 200, { 'set-cookie': 'tb_session=' + token + '; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=' + 30 * 86400 });
    }
    if (url.pathname === '/api/me' && request.method === 'GET') {
      const m = /tb_session=([^;]+)/.exec(request.headers.get('cookie') || '');
      if (!m) return json({ ok: false }, 401);
      const th = await sha256(m[1]);
      const row = await env.WALL.prepare('SELECT email FROM tailabout_sessions WHERE token_hash = ? AND expires_ts > ?').bind(th, Date.now()).first();
      if (!row) return json({ ok: false }, 401);
      return json({ ok: true, email: row.email });
    }
    if (url.pathname === '/api/auth/logout' && request.method === 'POST') {
      const m = /tb_session=([^;]+)/.exec(request.headers.get('cookie') || '');
      if (m) await env.WALL.prepare('DELETE FROM tailabout_sessions WHERE token_hash = ?').bind(await sha256(m[1])).run();
      return json({ ok: true }, 200, { 'set-cookie': 'tb_session=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0' });
    }
    // Checkout: create a Yoco hosted checkout for a pack, return its redirect URL.
    if (url.pathname === '/api/checkout' && request.method === 'POST') {
      if (!env.SALES_LIVE) return json({ ok: false, error: 'sales_off' }, 403);
      if (tooBig(request, 4096)) return json({ ok: false }, 413);
      if (limited(request, 'checkout', 20)) return json({ ok: false, throttled: true }, 429);
      let body; try { body = await request.json(); } catch { return json({ ok: false }, 400); }
      const pack = body.pack === 'song' ? 'song' : 'duo';
      const yk = await setting(env, 'yoco_secret_key');
      if (!yk) return json({ ok: false, error: 'no_key' });
      const origin = url.origin;
      const orderId = crypto.randomUUID();
      const yres = await fetch('https://payments.yoco.com/api/checkouts', {
        method: 'POST',
        headers: { 'authorization': 'Bearer ' + yk, 'content-type': 'application/json' },
        body: JSON.stringify({
          amount: pack === 'song' ? 24900 : 14900,
          currency: 'ZAR',
          successUrl: origin + '/?paid=' + pack + '&order=' + orderId,
          cancelUrl: origin + '/?pack=' + pack,
          failureUrl: origin + '/?pack=' + pack,
          metadata: { pack }
        })
      });
      if (!yres.ok) return json({ ok: false, error: 'yoco_' + yres.status }, 502);
      const yd = await yres.json();
      if (!yd.redirectUrl || !yd.id) return json({ ok: false, error: 'yoco_shape' }, 502);
      await env.WALL.prepare('INSERT INTO tailabout_orders (order_id, checkout_id, pack, code, created_ts, paid_ts) VALUES (?,?,?,?,?,0)')
        .bind(orderId, yd.id, pack, '', Date.now()).run();
      return json({ ok: true, redirectUrl: yd.redirectUrl, orderId });
    }
    // Order status for the return screen; reveals the code only once paid.
    if (url.pathname === '/api/order' && request.method === 'GET') {
      const orderId = url.searchParams.get('id') || '';
      if (!orderId) return json({ ok: false }, 400);
      const row = await env.WALL.prepare('SELECT pack, code, paid_ts FROM tailabout_orders WHERE order_id = ?').bind(orderId).first();
      if (!row) return json({ ok: false }, 404);
      return json(row.code ? { ok: true, paid: true, pack: row.pack, code: row.code } : { ok: true, paid: false });
    }
    // Yoco webhook: payment.succeeded -> issue a single-use code onto the order.
    if (url.pathname === '/api/yoco-webhook' && request.method === 'POST') {
      const raw = await request.text();
      const secret = await setting(env, 'yoco_webhook_secret');
      const sig = request.headers.get('webhook-signature') || '';
      if (!secret || !raw || !sig) return json({ ok: false }, 401);
      // Standard Webhooks: signature is 'v1,<base64 HMAC-SHA256 of `${id}.${ts}.${body}`>' (may list several)
      const whId = request.headers.get('webhook-id') || '';
      const whTs = request.headers.get('webhook-timestamp') || '';
      let okSig = false;
      if (whId && whTs && Math.abs(Date.now() / 1000 - Number(whTs)) < 300) {
        const expected = await hmacB64(secret.replace(/^whsec_/, ''), whId + '.' + whTs + '.' + raw);
        for (const part of sig.split(' ')) if (part.startsWith('v1,') && part.slice(3) === expected) okSig = true;
      }
      if (!okSig) return json({ ok: false }, 401);
      let ev; try { ev = JSON.parse(raw); } catch { return json({ ok: false }, 400); }
      if (ev && ev.type === 'payment.succeeded') {
        const p = ev.payload || {};
        const meta = p.metadata || {};
        const checkoutId = meta.checkoutId || p.checkoutId || '';
        const pack = meta.pack === 'song' ? 'song' : 'duo';
        if (checkoutId) {
          const order = await env.WALL.prepare('SELECT order_id, code FROM tailabout_orders WHERE checkout_id = ?').bind(checkoutId).first();
          if (order && !order.code) {
            const c = genCode();
            await env.WALL.prepare('INSERT INTO tailabout_codes (code, pack, used, created_ts) VALUES (?,?,0,?)').bind(await sha256(pack + ':' + c), pack, Date.now()).run();
            await env.WALL.prepare('UPDATE tailabout_orders SET code = ?, paid_ts = ? WHERE order_id = ?').bind(c, Date.now(), order.order_id).run();
          }
        }
      }
      return json({ ok: true });
    }
    // Admin: register the Yoco webhook server-side with the stored secret key; stores the returned signing secret.
    if (url.pathname === '/api/admin/register-webhook' && request.method === 'POST') {
      if (!env.ADMIN_KEY || request.headers.get('x-admin-key') !== env.ADMIN_KEY) return json({ ok: false }, 401);
      const yk = await setting(env, 'yoco_secret_key');
      if (!yk) return json({ ok: false, error: 'no_key' });
      const yres = await fetch('https://payments.yoco.com/api/webhooks', {
        method: 'POST',
        headers: { 'authorization': 'Bearer ' + yk, 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'tailabout-fulfilment', url: url.origin + '/api/yoco-webhook' })
      });
      const yd = await yres.json().catch(() => ({}));
      if (!yres.ok) return json({ ok: false, error: 'yoco_' + yres.status, detail: String(yd.message || '').slice(0, 200) }, 502);
      const secret = yd.secret || (yd.data && yd.data.secret) || '';
      if (secret) await env.WALL.prepare('INSERT INTO tailabout_settings (k, v) VALUES (?,?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').bind('yoco_webhook_secret', secret).run();
      return json({ ok: true, webhookId: yd.id || (yd.data && yd.data.id) || '', secretStored: !!secret });
    }
    // Admin: store Yoco keys server-side without exposing them in chat. Values are POSTed from the admin page via vault fill.
    if (url.pathname === '/api/admin/settings' && request.method === 'POST') {
      if (!env.ADMIN_KEY || request.headers.get('x-admin-key') !== env.ADMIN_KEY) return json({ ok: false }, 401);
      let body; try { body = await request.json(); } catch { return json({ ok: false }, 400); }
      const allowed = { yoco_secret_key: 200, yoco_webhook_secret: 200 };
      let saved = 0;
      for (const k of Object.keys(allowed)) {
        const v = typeof body[k] === 'string' ? body[k].trim() : '';
        if (v && v.length <= allowed[k]) {
          await env.WALL.prepare('INSERT INTO tailabout_settings (k, v) VALUES (?,?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').bind(k, v).run();
          saved++;
        }
      }
      return json({ ok: true, saved });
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

async function sha256(s) {
  const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('');
}
function json(obj, status = 200, extraHeaders) {
  return new Response(JSON.stringify(obj), { status, headers: Object.assign({ 'content-type': 'application/json', 'cache-control': 'no-store' }, extraHeaders || {}) });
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
