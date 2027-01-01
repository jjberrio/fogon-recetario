import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/* =====================================================================
   1. ENV LOADER (ZERO DEPENDENCIES)
===================================================================== */
function loadDotEnv(filePath) {
  if (!fs.existsSync(filePath)) return;
  const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!(key in process.env)) process.env[key] = val;
  }
}

loadDotEnv(path.join(__dirname, '.env'));

const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT || 4100);
const DATA_DIR = path.resolve(__dirname, process.env.DATA_DIR || 'data');
const UPLOADS_DIR = path.join(DATA_DIR, 'uploads');
const DB_PATH = path.join(DATA_DIR, 'fogon.db');
const INDEX_PATH = path.join(__dirname, 'index.html');
const N8N_WEBHOOK_URL = (process.env.N8N_WEBHOOK_URL || 'http://127.0.0.1:5678/webhook/extraer-receta-fogon').trim();
const N8N_AUTH_HEADER_NAME = (process.env.N8N_AUTH_HEADER_NAME || '').trim();
const N8N_AUTH_HEADER_VALUE = (process.env.N8N_AUTH_HEADER_VALUE || '').trim();
const EDIT_PIN = (process.env.FOGON_EDIT_PIN || '').trim();
const MAX_JSON_BYTES = 10 * 1024 * 1024; // 10 MB (supports mobile photo uploads)
const MAX_IMAGE_BYTES = 8 * 1024 * 1024; // 8 MB

fs.mkdirSync(UPLOADS_DIR, { recursive: true });

/* =====================================================================
   2. SQLITE DATABASE (BUILT-IN node:sqlite, WAL MODE)
===================================================================== */
const db = new DatabaseSync(DB_PATH);
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;
  PRAGMA busy_timeout = 5000;

  CREATE TABLE IF NOT EXISTS recipes (
    id TEXT PRIMARY KEY,
    data TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS import_jobs (
    id TEXT PRIMARY KEY,
    url TEXT NOT NULL,
    texto_opcional TEXT NOT NULL DEFAULT '',
    added_by TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL,
    recipe_id TEXT NOT NULL DEFAULT '',
    recipe_title TEXT NOT NULL DEFAULT '',
    error_message TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_recipes_created ON recipes(created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_jobs_created ON import_jobs(created_at DESC);
`);

// Mark any interrupted jobs from before a server restart as retryable errors
db.exec(`
  UPDATE import_jobs
  SET status = 'error',
      error_message = 'El servidor se reinició durante la importación. Pulsa Reintentar.'
  WHERE status = 'processing';
`);

const stmtList = db.prepare('SELECT data FROM recipes ORDER BY created_at DESC');
const stmtGet = db.prepare('SELECT data FROM recipes WHERE id = ?');
const stmtUpsert = db.prepare(`
  INSERT INTO recipes (id, data, created_at, updated_at)
  VALUES (?, ?, ?, ?)
  ON CONFLICT(id) DO UPDATE SET
    data = excluded.data,
    updated_at = excluded.updated_at
`);
const stmtDelete = db.prepare('DELETE FROM recipes WHERE id = ?');
const stmtDeleteAll = db.prepare('DELETE FROM recipes');
const stmtCount = db.prepare('SELECT COUNT(*) AS total FROM recipes');
const stmtGetMeta = db.prepare('SELECT value FROM meta WHERE key = ?');
const stmtSetMeta = db.prepare(`
  INSERT INTO meta (key, value) VALUES (?, ?)
  ON CONFLICT(key) DO UPDATE SET value = excluded.value
`);

const stmtListJobs = db.prepare('SELECT * FROM import_jobs ORDER BY created_at DESC LIMIT 12');
const stmtGetJob = db.prepare('SELECT * FROM import_jobs WHERE id = ?');
const stmtInsertJob = db.prepare(`
  INSERT INTO import_jobs (id, url, texto_opcional, added_by, status, recipe_id, recipe_title, error_message, created_at, updated_at)
  VALUES (?, ?, ?, ?, ?, '', '', '', ?, ?)
`);
const stmtUpdateJob = db.prepare(`
  UPDATE import_jobs
  SET status = ?, recipe_id = ?, recipe_title = ?, error_message = ?, updated_at = ?
  WHERE id = ?
`);
const stmtDeleteJob = db.prepare('DELETE FROM import_jobs WHERE id = ?');

function isSeeded() {
  return stmtGetMeta.get('seeded')?.value === '1';
}
function markSeeded() {
  stmtSetMeta.run('seeded', '1');
}

/* =====================================================================
   3. SECURITY & IMAGE CACHING (SOLVES INSTAGRAM CORP / EXPIRING URLS)
===================================================================== */
function isPrivateOrReservedIp(ip) {
  if (!ip) return true;
  const clean = ip.replace(/^::ffff:/i, '');
  if (net.isIPv4(clean)) {
    const parts = clean.split('.').map(Number);
    const [a, b] = parts;
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT / Tailscale
    return false;
  }
  if (net.isIPv6(clean)) {
    const low = clean.toLowerCase();
    return low === '::1' || low.startsWith('fc') || low.startsWith('fd') || low.startsWith('fe80');
  }
  return true;
}

async function isSafePublicUrl(urlStr) {
  try {
    const parsed = new URL(urlStr);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.ts.net')) return false;
    if (net.isIP(host)) return !isPrivateOrReservedIp(host);
    const resolved = await dns.lookup(host, { all: true });
    if (!resolved.length) return false;
    return resolved.every(entry => !isPrivateOrReservedIp(entry.address));
  } catch {
    return false;
  }
}

const MIME_TO_EXT = {
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/avif': 'avif',
  'image/gif': 'gif'
};

const EXT_TO_MIME = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.gif': 'image/gif'
};

async function cacheRemoteImage(imageUrl) {
  const url = String(imageUrl || '').trim();
  if (!url || url.startsWith('/uploads/')) return url;
  if (!/^https?:\/\//i.test(url)) return '';

  // Avoid caching already-broken data URIs or non-public hosts
  const safe = await isSafePublicUrl(url);
  if (!safe) return url;

  const hash = crypto.createHash('sha256').update(url).digest('hex').slice(0, 16);
  for (const ext of ['jpg', 'webp', 'png', 'avif', 'gif']) {
    const existing = path.join(UPLOADS_DIR, `${hash}.${ext}`);
    if (fs.existsSync(existing)) return `/uploads/${hash}.${ext}`;
  }

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12000);
    const res = await fetch(url, {
      signal: controller.signal,
      redirect: 'follow',
      headers: {
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
        'Accept': 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8'
      }
    });
    clearTimeout(timer);
    if (!res.ok) return url;

    const ct = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    const ext = MIME_TO_EXT[ct];
    if (!ext) return url;

    const arr = new Uint8Array(await res.arrayBuffer());
    if (!arr.byteLength || arr.byteLength > MAX_IMAGE_BYTES) return url;

    const filename = `${hash}.${ext}`;
    fs.writeFileSync(path.join(UPLOADS_DIR, filename), arr);
    return `/uploads/${filename}`;
  } catch {
    return url;
  }
}

function saveBase64Image(dataUrl) {
  const m = String(dataUrl || '').match(/^data:(image\/(?:jpeg|jpg|png|webp|avif|gif));base64,([A-Za-z0-9+/=]+)$/);
  if (!m) throw new Error('Formato de imagen no soportado (usa JPG, PNG o WebP).');
  const ext = MIME_TO_EXT[m[1].toLowerCase()];
  const buf = Buffer.from(m[2], 'base64');
  if (!buf.byteLength || buf.byteLength > MAX_IMAGE_BYTES) {
    throw new Error('La imagen supera el tamaño máximo permitido (8 MB).');
  }
  const hash = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 16);
  const filename = `photo-${hash}.${ext}`;
  fs.writeFileSync(path.join(UPLOADS_DIR, filename), buf);
  return `/uploads/${filename}`;
}

/* =====================================================================
   4. HTTP HELPERS
===================================================================== */
function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', chunk => {
      total += chunk.length;
      if (total > MAX_JSON_BYTES) {
        reject(Object.assign(new Error('Cuerpo demasiado grande.'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (!text) return resolve({});
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(Object.assign(new Error('JSON inválido.'), { statusCode: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function checkPin(req, res) {
  if (!EDIT_PIN) return true;
  const provided = String(req.headers['x-fogon-pin'] || '').trim();
  if (provided === EDIT_PIN) return true;
  sendJson(res, 401, { error: 'pin_required', message: 'Introduce el código familiar para guardar o editar recetas.' });
  return false;
}

function buildN8nHeaders() {
  const headers = { 'Content-Type': 'application/json' };
  if (N8N_AUTH_HEADER_NAME && N8N_AUTH_HEADER_VALUE) {
    headers[N8N_AUTH_HEADER_NAME] = N8N_AUTH_HEADER_VALUE;
  }
  return headers;
}

/* =====================================================================
   5. ROUTER
===================================================================== */
const server = http.createServer(async (req, res) => {
  try {
    const urlObj = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const pathname = urlObj.pathname;
    const method = (req.method || 'GET').toUpperCase();

    // Serve main SPA
    if (method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
      const html = fs.readFileSync(INDEX_PATH);
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Length': html.byteLength,
        'Cache-Control': 'no-cache'
      });
      res.end(html);
      return;
    }

    // Serve cached / uploaded recipe photos
    if (method === 'GET' && pathname.startsWith('/uploads/')) {
      const base = path.basename(pathname);
      if (base !== pathname.slice('/uploads/'.length) || base.includes('..')) {
        sendJson(res, 400, { error: 'invalid_path' });
        return;
      }
      const fullPath = path.join(UPLOADS_DIR, base);
      if (!fs.existsSync(fullPath)) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }
      const ext = path.extname(base).toLowerCase();
      const mime = EXT_TO_MIME[ext] || 'application/octet-stream';
      const stat = fs.statSync(fullPath);
      res.writeHead(200, {
        'Content-Type': mime,
        'Content-Length': stat.size,
        'Cache-Control': 'public, max-age=31536000, immutable'
      });
      fs.createReadStream(fullPath).pipe(res);
      return;
    }

    // Health & capabilities endpoint
    if (method === 'GET' && pathname === '/api/health') {
      const row = stmtCount.get();
      sendJson(res, 200, {
        ok: true,
        mode: 'vps-shared',
        recipesCount: Number(row?.total || 0),
        pinRequired: Boolean(EDIT_PIN),
        n8nConfigured: Boolean(N8N_WEBHOOK_URL)
      });
      return;
    }

    // Shared household config (profiles, houses, supermarkets, pantry locations)
    if (pathname === '/api/config') {
      if (method === 'GET') {
        const raw = stmtGetMeta.get('app_config')?.value;
        let config = null;
        if (raw) {
          try { config = JSON.parse(raw); } catch {}
        }
        sendJson(res, 200, { config });
        return;
      }
      if (method === 'PUT') {
        if (!checkPin(req, res)) return;
        const body = await readJsonBody(req);
        if (!body || typeof body !== 'object') {
          sendJson(res, 400, { error: 'validation_error', message: 'Configuración inválida.' });
          return;
        }
        const safeConfig = {
          profiles: Array.isArray(body.profiles) ? body.profiles.slice(0, 30) : [],
          houses: Array.isArray(body.houses) ? body.houses.slice(0, 20) : ['Casa principal'],
          supermarkets: Array.isArray(body.supermarkets) ? body.supermarkets.slice(0, 60) : [],
          pantryLocations: Array.isArray(body.pantryLocations) ? body.pantryLocations.slice(0, 80) : [],
          updated_at: new Date().toISOString()
        };
        stmtSetMeta.run('app_config', JSON.stringify(safeConfig));
        sendJson(res, 200, { ok: true, config: safeConfig });
        return;
      }
    }

    // List shared recipes
    if (method === 'GET' && pathname === '/api/recipes') {
      const rows = stmtList.all();
      const recipes = rows.map(r => JSON.parse(r.data));
      if (recipes.length > 0 && !isSeeded()) markSeeded();
      sendJson(res, 200, { recipes, seeded: isSeeded() });
      return;
    }

    // Seed initial sample recipes ONLY once (unless force=true from Settings)
    if (method === 'POST' && pathname === '/api/recipes/seed') {
      const body = await readJsonBody(req);
      const force = Boolean(body.force);
      if (force && !checkPin(req, res)) return;
      const row = stmtCount.get();
      if (!force && (isSeeded() || Number(row?.total || 0) > 0)) {
        markSeeded();
        const existing = stmtList.all().map(r => JSON.parse(r.data));
        sendJson(res, 200, { seeded: false, recipes: existing });
        return;
      }
      const list = Array.isArray(body.recipes) ? body.recipes : [];
      const now = new Date().toISOString();
      const saved = [];
      for (let i = 0; i < list.length; i++) {
        const item = { ...list[i] };
        if (!item.id || !item.titulo) continue;
        item.imagen_url = await cacheRemoteImage(item.imagen_url);
        item.created_at = item.created_at || new Date(Date.now() - i * 1000).toISOString();
        item.updated_at = now;
        stmtUpsert.run(item.id, JSON.stringify(item), item.created_at, item.updated_at);
        saved.push(item);
      }
      markSeeded();
      const all = stmtList.all().map(r => JSON.parse(r.data));
      sendJson(res, 201, { seeded: true, recipes: all.length ? all : saved });
      return;
    }

    // Bulk delete shared recipes (optional ?ids=id1,id2 or all)
    if (method === 'DELETE' && pathname === '/api/recipes') {
      if (!checkPin(req, res)) return;
      const rawIds = urlObj.searchParams.get('ids');
      let deleted = 0;
      if (rawIds) {
        const ids = rawIds.split(',').map(s => s.trim()).filter(Boolean);
        for (const id of ids) {
          const info = stmtDelete.run(id);
          deleted += Number(info?.changes || 0);
        }
      } else {
        const info = stmtDeleteAll.run();
        deleted = Number(info?.changes || 0);
      }
      markSeeded();
      sendJson(res, 200, { ok: true, deleted });
      return;
    }

    // Create shared recipe (auto-caches external Instagram/web cover image!)
    if (method === 'POST' && pathname === '/api/recipes') {
      if (!checkPin(req, res)) return;
      const body = await readJsonBody(req);
      if (!body || !body.titulo) {
        sendJson(res, 400, { error: 'validation_error', message: 'Falta el título de la receta.' });
        return;
      }
      const now = new Date().toISOString();
      const recipe = {
        ...body,
        id: String(body.id || `rec-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`),
        created_at: body.created_at || now,
        updated_at: now
      };
      if (recipe.imagen_url) {
        recipe.imagen_url = await cacheRemoteImage(recipe.imagen_url);
      }
      stmtUpsert.run(recipe.id, JSON.stringify(recipe), recipe.created_at, recipe.updated_at);
      markSeeded();
      sendJson(res, 201, { recipe });
      return;
    }

    // Update or delete a shared recipe
    const recipeMatch = pathname.match(/^\/api\/recipes\/([^/]+)$/);
    if (recipeMatch) {
      const id = decodeURIComponent(recipeMatch[1]);
      if (method === 'PUT') {
        if (!checkPin(req, res)) return;
        const body = await readJsonBody(req);
        const existingRow = stmtGet.get(id);
        const existing = existingRow ? JSON.parse(existingRow.data) : null;
        const now = new Date().toISOString();
        const recipe = {
          ...(existing || {}),
          ...body,
          id,
          created_at: existing?.created_at || body.created_at || now,
          updated_at: now
        };
        if (recipe.imagen_url) {
          recipe.imagen_url = await cacheRemoteImage(recipe.imagen_url);
        }
        stmtUpsert.run(recipe.id, JSON.stringify(recipe), recipe.created_at, recipe.updated_at);
        markSeeded();
        sendJson(res, 200, { recipe });
        return;
      }
      if (method === 'DELETE') {
        if (!checkPin(req, res)) return;
        stmtDelete.run(id);
        markSeeded();
        sendJson(res, 200, { ok: true, id });
        return;
      }
    }

    // Upload a photo directly from mobile camera / gallery
    if (method === 'POST' && pathname === '/api/upload-image') {
      if (!checkPin(req, res)) return;
      const body = await readJsonBody(req);
      const localUrl = saveBase64Image(body.dataUrl);
      sendJson(res, 201, { url: localUrl });
      return;
    }

    // Server-side proxy to n8n webhook (no CORS issues + pre-caches Instagram cover image!)
    if (method === 'POST' && pathname === '/api/extract') {
      if (!checkPin(req, res)) return;
      if (!N8N_WEBHOOK_URL) {
        sendJson(res, 503, { error: 'n8n_unconfigured', message: 'Falta N8N_WEBHOOK_URL en el servidor.' });
        return;
      }
      const body = await readJsonBody(req);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 75000);
      try {
        const upstream = await fetch(N8N_WEBHOOK_URL, {
          method: 'POST',
          headers: buildN8nHeaders(),
          body: JSON.stringify(body),
          signal: controller.signal
        });
        clearTimeout(timer);
        const text = await upstream.text();
        let data = {};
        try {
          data = JSON.parse(text);
        } catch {
          data = { message: text.slice(0, 300) || `HTTP ${upstream.status}` };
        }
        if (!upstream.ok) {
          sendJson(res, upstream.status, data);
          return;
        }
        // Cache extracted Instagram/web cover photo right away so it loads cleanly in preview
        const candidate = Array.isArray(data) ? data[0] : (data.receta || data.recipe || data.data || data);
        if (candidate && candidate.imagen_url) {
          candidate.imagen_url = await cacheRemoteImage(candidate.imagen_url);
        }
        sendJson(res, 200, candidate);
      } catch (err) {
        clearTimeout(timer);
        sendJson(res, 502, { error: 'upstream_error', message: `No se pudo contactar con n8n: ${err.message}` });
      }
      return;
    }

    // Ping n8n through server
    if (method === 'POST' && pathname === '/api/ping-n8n') {
      if (!N8N_WEBHOOK_URL) {
        sendJson(res, 503, { ok: false, message: 'N8N_WEBHOOK_URL no configurada en el servidor.' });
        return;
      }
      try {
        const upstream = await fetch(N8N_WEBHOOK_URL, {
          method: 'POST',
          headers: buildN8nHeaders(),
          body: JSON.stringify({ ping: true, app: 'fogon-vps' })
        });
        const data = await upstream.json().catch(() => ({}));
        sendJson(res, upstream.ok ? 200 : upstream.status, { ok: upstream.ok, ...data });
      } catch (err) {
        sendJson(res, 502, { ok: false, message: err.message });
      }
      return;
    }

    // Background fire-and-forget import jobs (survives closing mobile browser / iPhone lock!)
    if (pathname === '/api/import-jobs') {
      if (method === 'GET') {
        const jobs = stmtListJobs.all();
        sendJson(res, 200, { jobs });
        return;
      }
      if (method === 'POST') {
        if (!checkPin(req, res)) return;
        if (!N8N_WEBHOOK_URL) {
          sendJson(res, 503, { error: 'n8n_unconfigured', message: 'Falta N8N_WEBHOOK_URL en el servidor.' });
          return;
        }
        const body = await readJsonBody(req);
        const url = String(body.url || '').trim();
        const texto = String(body.texto_opcional || '').trim();
        const addedBy = String(body.anadida_por || '').trim();
        if (!url && texto.length < 15) {
          sendJson(res, 400, { error: 'validation_error', message: 'Indica una URL válida o pega el texto de la receta.' });
          return;
        }
        const now = new Date().toISOString();
        const job = {
          id: `job-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`,
          url,
          texto_opcional: texto,
          added_by: addedBy,
          status: 'processing',
          recipe_id: '',
          recipe_title: '',
          error_message: '',
          created_at: now,
          updated_at: now
        };
        stmtInsertJob.run(job.id, job.url, job.texto_opcional, job.added_by, job.status, job.created_at, job.updated_at);
        // Kick off asynchronously WITHOUT awaiting so mobile/iPhone gets instant 202 response!
        runBackgroundImportJob(job).catch(() => {});
        sendJson(res, 202, { job });
        return;
      }
    }

    const jobRetryMatch = pathname.match(/^\/api\/import-jobs\/([^/]+)\/retry$/);
    if (jobRetryMatch && method === 'POST') {
      if (!checkPin(req, res)) return;
      const id = decodeURIComponent(jobRetryMatch[1]);
      const job = stmtGetJob.get(id);
      if (!job) {
        sendJson(res, 404, { error: 'not_found' });
        return;
      }
      const now = new Date().toISOString();
      stmtUpdateJob.run('processing', '', '', '', now, id);
      const updated = { ...job, status: 'processing', recipe_id: '', recipe_title: '', error_message: '', updated_at: now };
      runBackgroundImportJob(updated).catch(() => {});
      sendJson(res, 202, { job: updated });
      return;
    }

    const jobMatch = pathname.match(/^\/api\/import-jobs\/([^/]+)$/);
    if (jobMatch && method === 'DELETE') {
      if (!checkPin(req, res)) return;
      const id = decodeURIComponent(jobMatch[1]);
      stmtDeleteJob.run(id);
      sendJson(res, 200, { ok: true, id });
      return;
    }

    sendJson(res, 404, { error: 'not_found' });
  } catch (err) {
    const code = err.statusCode || 500;
    sendJson(res, code, { error: 'server_error', message: err.message || 'Error interno' });
  }
});

function normalizeUnitServer(qty, rawUnit) {
  let n = Number(qty);
  if (!Number.isFinite(n) || n < 0) n = 0;
  const u = String(rawUnit || 'ud').trim().toLowerCase();
  if (u === 'kg' || u === 'kilo' || u === 'kilos' || u === 'kilogramo' || u === 'kilogramos') return { cantidad: Math.round(n * 1000 * 10) / 10, unidad: 'g' };
  if (u === 'g' || u === 'gr' || u === 'gramo' || u === 'gramos') return { cantidad: Math.round(n * 10) / 10, unidad: 'g' };
  if (u === 'l' || u === 'lt' || u === 'litro' || u === 'litros') return { cantidad: Math.round(n * 1000 * 10) / 10, unidad: 'ml' };
  if (u === 'dl') return { cantidad: Math.round(n * 100 * 10) / 10, unidad: 'ml' };
  if (u === 'cl') return { cantidad: Math.round(n * 10 * 10) / 10, unidad: 'ml' };
  if (u === 'ml' || u === 'mililitro' || u === 'mililitros') return { cantidad: Math.round(n * 10) / 10, unidad: 'ml' };
  if (u.startsWith('cucharada') || u === 'cda' || u === 'cdas' || u === 'tbsp') return { cantidad: Math.round(n * 15 * 10) / 10, unidad: 'ml' };
  if (u.startsWith('cucharadita') || u === 'cdta' || u === 'cdtas' || u === 'tsp') return { cantidad: Math.round(n * 5 * 10) / 10, unidad: 'ml' };
  if (u.startsWith('taza') || u === 'cup' || u === 'cups') return { cantidad: Math.round(n * 240 * 10) / 10, unidad: 'ml' };
  return { cantidad: Math.round(n * 100) / 100, unidad: 'ud' };
}

function normalizeStoreCategoryServer(raw) {
  const s = String(raw || '').toLowerCase();
  if (s.includes('frut') || s.includes('verdur')) return 'Frutería/Verdulería';
  if (s.includes('carn') || s.includes('charcut') || s.includes('casquer') || s.includes('poller')) return 'Carnicería';
  if (s.includes('pesc') || s.includes('marisc')) return 'Pescadería';
  if (s.includes('pan') || s.includes('boller')) return 'Panadería';
  if (s.includes('espec') || s.includes('despensa') || s.includes('condim')) return 'Especias/Despensa';
  if (s.includes('especiali') || s.includes('online') || s.includes('asiát') || s.includes('asiat')) return 'Especializada/Online';
  return 'Súper general';
}

function normalizeDifficultyServer(raw) {
  const s = String(raw || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  if (s.includes('dificil') || s.includes('alta')) return 'Difícil';
  if (s.includes('media') || s.includes('intermed')) return 'Media';
  return 'Fácil';
}

async function normalizeExtractedRecipeOnServer(raw, { url, addedBy }) {
  const now = new Date().toISOString();
  const racionesBase = Math.max(1, Math.round(Number(raw.raciones_base) || 4));
  const tiempoTotal = Math.max(1, Math.round(Number(raw.tiempo_total_min) || 30));
  const coverUrl = await cacheRemoteImage(String(raw.imagen_url || '').trim());

  const ingredientes = (Array.isArray(raw.ingredientes) ? raw.ingredientes : [])
    .map(ing => {
      if (!ing || !ing.nombre) return null;
      const norm = normalizeUnitServer(ing.cantidad, ing.unidad);
      return {
        nombre: String(ing.nombre).trim(),
        cantidad: norm.cantidad,
        unidad: norm.unidad,
        nota: String(ing.nota || '').trim(),
        tienda_categoria: normalizeStoreCategoryServer(ing.tienda_categoria)
      };
    })
    .filter(Boolean);

  const pasos = (Array.isArray(raw.pasos) ? raw.pasos : [])
    .map((p, idx) => {
      if (!p || !p.instruccion) return null;
      return {
        orden: Math.max(1, Math.round(Number(p.orden) || (idx + 1))),
        instruccion: String(p.instruccion).trim(),
        tiempo_min: Math.max(0, Math.round(Number(p.tiempo_min) || 0))
      };
    })
    .filter(Boolean)
    .sort((a, b) => a.orden - b.orden);

  let tm5 = null;
  if (raw.thermomix_tm5 && typeof raw.thermomix_tm5 === 'object') {
    const tSteps = (Array.isArray(raw.thermomix_tm5.pasos) ? raw.thermomix_tm5.pasos : [])
      .map((p, idx) => {
        if (!p || !p.instruccion) return null;
        return {
          orden: Math.max(1, Math.round(Number(p.orden) || (idx + 1))),
          instruccion: String(p.instruccion).trim(),
          tiempo: String(p.tiempo || '').trim(),
          tiempo_min: Math.max(0, Math.round(Number(p.tiempo_min) || 0)),
          temperatura: String(p.temperatura || '').trim(),
          velocidad: String(p.velocidad || '').trim(),
          giro_inverso: Boolean(p.giro_inverso),
          accesorio: String(p.accesorio || '').trim()
        };
      })
      .filter(Boolean);
    tm5 = {
      compatible: raw.thermomix_tm5.compatible !== false && tSteps.length > 0,
      notas: String(raw.thermomix_tm5.notas || '').trim(),
      capacidad_max_raciones: Math.max(1, Math.round(Number(raw.thermomix_tm5.capacidad_max_raciones) || racionesBase)),
      pasos: tSteps
    };
  }

  return {
    id: `rec-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`,
    titulo: String(raw.titulo || 'Receta importada').trim(),
    url_origen: String(raw.url_origen || url || '').trim(),
    autor: String(raw.autor || '').trim(),
    imagen_url: coverUrl,
    raciones_base: racionesBase,
    tiempo_total_min: tiempoTotal,
    dificultad: normalizeDifficultyServer(raw.dificultad),
    etiquetas: Array.isArray(raw.etiquetas) ? raw.etiquetas.map(t => String(t || '').trim()).filter(Boolean).slice(0, 10) : [],
    estado: 'por_probar',
    raciones_planificadas: racionesBase,
    fecha_planificada: '',
    mise_en_place: Array.isArray(raw.mise_en_place) ? raw.mise_en_place.map(m => String(m || '').trim()).filter(Boolean) : [],
    ingredientes,
    pasos,
    thermomix_tm5: tm5,
    anadida_por: String(addedBy || '').trim(),
    created_at: now,
    updated_at: now
  };
}

function detectPlatformServer(url) {
  const u = (url || '').toLowerCase();
  if (u.includes('instagram.com') || u.includes('instagr.am')) return 'instagram';
  if (u.includes('youtube.com') || u.includes('youtu.be')) return 'youtube';
  return 'web';
}

async function callN8nExtractWithRetry(payload) {
  let lastErr = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 110000);
    try {
      const upstream = await fetch(N8N_WEBHOOK_URL, {
        method: 'POST',
        headers: buildN8nHeaders(),
        body: JSON.stringify(payload),
        signal: controller.signal
      });
      clearTimeout(timer);
      const text = await upstream.text();
      let data = {};
      try { data = JSON.parse(text); } catch { data = { message: text.slice(0, 300) || `HTTP ${upstream.status}` }; }
      if (upstream.ok) return data;
      lastErr = new Error(data.message || data.error || `Error de n8n (HTTP ${upstream.status})`);
      // Retry once on transient 5xx schema/model hiccups, never on 400/422 validation errors
      if (upstream.status < 500 || attempt === 2) throw lastErr;
      await new Promise(r => setTimeout(r, 1500));
    } catch (err) {
      clearTimeout(timer);
      lastErr = err;
      if (attempt === 2) throw lastErr;
      await new Promise(r => setTimeout(r, 1500));
    }
  }
  throw lastErr || new Error('Error extrayendo receta.');
}

async function runBackgroundImportJob(job) {
  try {
    const data = await callN8nExtractWithRetry({
      url: job.url,
      texto_opcional: job.texto_opcional,
      plataforma: detectPlatformServer(job.url),
      idioma: 'es',
      sistema_metrico: true,
      thermomix_modelo: 'TM5'
    });
    const candidate = Array.isArray(data) ? data[0] : (data.receta || data.recipe || data.data || data);
    if (!candidate || !candidate.titulo) {
      throw new Error('n8n no devolvió una receta válida (falta el título).');
    }
    const saved = await normalizeExtractedRecipeOnServer(candidate, { url: job.url, addedBy: job.added_by });
    stmtUpsert.run(saved.id, JSON.stringify(saved), saved.created_at, saved.updated_at);
    markSeeded();
    stmtUpdateJob.run('done', saved.id, saved.titulo, '', new Date().toISOString(), job.id);
    console.log(`[import-job ${job.id}] Guardada automáticamente: "${saved.titulo}" (${saved.id})`);
  } catch (err) {
    const msg = String(err?.message || 'Error extrayendo la receta.');
    stmtUpdateJob.run('error', '', '', msg.slice(0, 400), new Date().toISOString(), job.id);
    console.error(`[import-job ${job.id}] Error: ${msg}`);
  }
}

server.listen(PORT, HOST, () => {
  console.log(`Fogón VPS escuchando en http://${HOST}:${PORT} (DB: ${DB_PATH})`);
});

function shutdown() {
  server.close(() => {
    try { db.close(); } catch {}
    process.exit(0);
  });
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
