// Norrøna ISPS – Cloudflare Worker (API) med D1-database
// Binding der skal oprettes i Cloudflare:  D1 database  ->  Variable name: DB
// Valgfri variabel: DOWNLOAD_CODE (hvis den ikke findes, bruges Welcome1)

const PORTS = ['Torshavn', 'Hirtshals', 'Seyðisfjörður'];
const TABS = {
  staff: ['name', 'signOn', 'signOff'],
  visitors: ['name', 'company', 'crew', 'department', 'card', 'signOn', 'signOff'],
  on: ['crewNo', 'name', 'rank', 'fireCard', 'signOn'],
  off: ['crewNo', 'name', 'rank', 'fireCard', 'signOff'],
};
const DAY = 86400000;
const RETENTION_MS = 7 * DAY;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Max-Age': '86400',
};
const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { ...CORS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  });
const fail = (status, error) => json({ error }, status);

let schemaReady = false;
async function ensureSchema(db) {
  if (schemaReady) return;
  await db.batch([
    db.prepare(`CREATE TABLE IF NOT EXISTS rows (
      id TEXT PRIMARY KEY, log_date TEXT NOT NULL, port TEXT NOT NULL, tab TEXT NOT NULL,
      position REAL NOT NULL, data TEXT NOT NULL DEFAULT '{}', updated_at INTEGER NOT NULL)`),
    db.prepare('CREATE INDEX IF NOT EXISTS idx_rows_log ON rows (log_date, port, tab, position)'),
    db.prepare(`CREATE TABLE IF NOT EXISTS log_meta (
      log_date TEXT NOT NULL, port TEXT NOT NULL, downloaded_at INTEGER, PRIMARY KEY (log_date, port))`),
  ]);
  schemaReady = true;
}

function validDate(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s || '')) return false;
  const t = Date.parse(s + 'T00:00:00Z');
  if (Number.isNaN(t) || new Date(t).toISOString().slice(0, 10) !== s) return false;
  return t <= Date.now() + 31 * DAY;
}
function check(date, port, tab) {
  if (!validDate(date)) return 'Invalid date (max 30 days ahead).';
  if (!PORTS.includes(port)) return 'Invalid port.';
  if (tab !== undefined && !TABS[tab]) return 'Invalid tab.';
  return null;
}
function cleanFields(tab, input) {
  const out = {};
  if (!input || typeof input !== 'object') return out;
  for (const f of TABS[tab]) {
    if (!(f in input)) continue;
    let v = String(input[f] ?? '').trim().slice(0, 200);
    if (f === 'card') v = v.replace(/\D/g, '');
    if ((f === 'signOn' || f === 'signOff') && v && !TIME_RE.test(v)) throw new Error('Invalid time');
    out[f] = v;
  }
  return out;
}

async function cleanup(db) {
  const cutoff = Date.now() - RETENTION_MS;
  await db.batch([
    db.prepare('DELETE FROM rows WHERE EXISTS (SELECT 1 FROM log_meta m WHERE m.log_date = rows.log_date AND m.port = rows.port AND m.downloaded_at IS NOT NULL AND m.downloaded_at < ?)').bind(cutoff),
    db.prepare('DELETE FROM log_meta WHERE downloaded_at IS NOT NULL AND downloaded_at < ?').bind(cutoff),
  ]);
}
async function readLog(db, date, port) {
  const { results } = await db
    .prepare('SELECT id, tab, position, data FROM rows WHERE log_date = ? AND port = ? ORDER BY position, id')
    .bind(date, port).all();
  const meta = await db.prepare('SELECT downloaded_at FROM log_meta WHERE log_date = ? AND port = ?').bind(date, port).first();
  return {
    rows: results.map(r => ({ id: r.id, tab: r.tab, position: r.position, data: JSON.parse(r.data || '{}') })),
    downloadedAt: meta?.downloaded_at ?? null,
  };
}
function safeEqual(a, b) {
  const x = new TextEncoder().encode(String(a)), y = new TextEncoder().encode(String(b));
  let d = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) d |= (x[i] || 0) ^ (y[i] || 0);
  return d === 0;
}

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });

    const url = new URL(request.url);
    const route = url.pathname.replace(/^\/(api\/)?/, '').replace(/\/$/, '');
    const method = request.method;
    const db = env.DB;

    if (route === '' && method === 'GET') {
      return json({ service: 'Norrona ISPS API', database: db ? 'connected' : 'MISSING binding DB' });
    }
    if (!db) return fail(500, 'D1 binding "DB" is missing in the Worker settings.');

    try {
      await ensureSchema(db);

      if (route === 'health' && method === 'GET') {
        await db.prepare('SELECT 1').first();
        return json({ ok: true });
      }

      if (route === 'log' && method === 'GET') {
        const date = url.searchParams.get('date'), port = url.searchParams.get('port');
        const bad = check(date, port);
        if (bad) return fail(400, bad);
        await cleanup(db);
        return json(await readLog(db, date, port));
      }

      if (route === 'row' && method === 'POST') {
        const b = await request.json();
        const bad = check(b.date, b.port, b.tab);
        if (bad) return fail(400, bad);
        if (typeof b.id !== 'string' || !/^[\w-]{8,64}$/.test(b.id)) return fail(400, 'Invalid id.');
        const position = Number.isFinite(b.position) ? b.position : Date.now();
        const fields = cleanFields(b.tab, b.fields);
        await db.prepare(
          `INSERT INTO rows (id, log_date, port, tab, position, data, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET data = json_patch(rows.data, excluded.data), updated_at = excluded.updated_at
           WHERE rows.log_date = excluded.log_date AND rows.port = excluded.port AND rows.tab = excluded.tab`
        ).bind(b.id, b.date, b.port, b.tab, position, JSON.stringify(fields), Date.now()).run();
        return json({ ok: true });
      }

      if (route === 'rows' && method === 'POST') {
        const b = await request.json();
        const bad = check(b.date, b.port, b.tab);
        if (bad) return fail(400, bad);
        if (!Array.isArray(b.rows) || !b.rows.length) return fail(400, 'No rows.');
        if (b.rows.length > 2000) return fail(400, 'Too many rows (max 2000).');
        const last = await db.prepare('SELECT MAX(position) AS p FROM rows WHERE log_date = ? AND port = ? AND tab = ?').bind(b.date, b.port, b.tab).first();
        let pos = (last?.p ?? 0) + 1;
        const now = Date.now();
        const stmts = b.rows.map(r =>
          db.prepare('INSERT INTO rows (id, log_date, port, tab, position, data, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
            .bind(crypto.randomUUID(), b.date, b.port, b.tab, pos++, JSON.stringify(cleanFields(b.tab, r)), now));
        for (let i = 0; i < stmts.length; i += 100) await db.batch(stmts.slice(i, i + 100));
        return json({ ok: true, count: stmts.length });
      }

      if (route === 'row' && method === 'DELETE') {
        const id = url.searchParams.get('id');
        if (!id) return fail(400, 'Missing id.');
        await db.prepare('DELETE FROM rows WHERE id = ?').bind(id).run();
        return json({ ok: true });
      }

      if (route === 'export' && method === 'POST') {
        const b = await request.json();
        const bad = check(b.date, b.port);
        if (bad) return fail(400, bad);
        const expected = env.DOWNLOAD_CODE || 'Welcome1';
        if (!safeEqual(b.code ?? '', expected)) return fail(403, 'Incorrect code.');
        const log = await readLog(db, b.date, b.port);
        if (!log.downloadedAt) {
          const now = Date.now();
          await db.prepare('INSERT INTO log_meta (log_date, port, downloaded_at) VALUES (?, ?, ?) ON CONFLICT(log_date, port) DO UPDATE SET downloaded_at = COALESCE(log_meta.downloaded_at, excluded.downloaded_at)')
            .bind(b.date, b.port, now).run();
          log.downloadedAt = now;
        }
        return json(log);
      }

      return fail(404, 'Not found.');
    } catch (e) {
      if (e instanceof SyntaxError) return fail(400, 'Invalid JSON.');
      if (e && e.message === 'Invalid time') return fail(400, 'Invalid time – use HH:MM.');
      return fail(500, 'Server error: ' + (e && e.message ? e.message : 'unknown'));
    }
  },
};
