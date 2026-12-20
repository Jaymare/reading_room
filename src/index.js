// The Reading Room — Worker code.
// Serves a small JSON API for the app in public/, and receives screenshots shared from Android.
// Several people can use one copy: each has an account (made from an invite link) and their own books.

const USER_AGENT = 'TheReadingRoom/1.0 (personal reading list)';
// inbox: found in a screenshot, waiting to be checked. tbr: on the pile. next: chosen to read next.
// read: finished. archived: put away, off the pile but kept.
const STATUSES = ['inbox', 'tbr', 'next', 'read', 'archived'];
const MAX_IMAGE_BYTES = 15 * 1024 * 1024;
// Screenshots each person can have read per day, so one person can't use up the shared Gemini allowance.
const DEFAULT_DAILY_SCREENSHOTS = 25;

// ---------------------------------------------------------------------------
// Database
// ---------------------------------------------------------------------------

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS books (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    author TEXT,
    year INTEGER,
    pages INTEGER,
    cover_url TEXT,
    description TEXT,
    first_sentence TEXT,
    preview_url TEXT,
    ol_key TEXT,
    isbn TEXT,
    source TEXT,
    source_url TEXT,
    status TEXT NOT NULL DEFAULT 'tbr',
    added_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
    skipped_at TEXT,
    finished_at TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS books_status ON books (status)`,
  // One row per shared screenshot, so the app can open at once and show progress.
  `CREATE TABLE IF NOT EXISTS jobs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    status TEXT NOT NULL DEFAULT 'working',
    found INTEGER,
    duplicates INTEGER,
    error TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
  )`,
  `CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    name_key TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    is_admin INTEGER NOT NULL DEFAULT 0,
    session_version INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
  )`,
  // Invite links (user_id empty) and password-reset links (user_id set). Each works once.
  `CREATE TABLE IF NOT EXISTS invites (
    code TEXT PRIMARY KEY,
    user_id INTEGER,
    created_by INTEGER,
    expires_at TEXT NOT NULL,
    used_at TEXT
  )`,
  // App-wide values, such as the random secret that signs sign-in cookies.
  `CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
  // Recent wrong passwords, to stop anyone guessing for long.
  `CREATE TABLE IF NOT EXISTS login_failures (name_key TEXT NOT NULL, at TEXT NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS login_failures_at ON login_failures (at)`,
];

// Columns added after the first version. Adding one that already exists fails harmlessly.
const ADDED_COLUMNS = [
  `ALTER TABLE books ADD COLUMN cover_checked_at TEXT`,
  `ALTER TABLE books ADD COLUMN user_id INTEGER`,
  `ALTER TABLE jobs ADD COLUMN user_id INTEGER`,
  `ALTER TABLE login_failures ADD COLUMN ip TEXT`,
];
const AFTER_COLUMNS = [`CREATE INDEX IF NOT EXISTS books_user_status ON books (user_id, status)`];

let schemaReady = null;
function ensureSchema(env) {
  if (!schemaReady) {
    schemaReady = (async () => {
      await env.DB.batch(SCHEMA.map((sql) => env.DB.prepare(sql)));
      for (const sql of ADDED_COLUMNS) {
        try {
          await env.DB.prepare(sql).run();
        } catch (err) {
          if (!/duplicate column/i.test(String(err.message))) throw err;
        }
      }
      await env.DB.batch(AFTER_COLUMNS.map((sql) => env.DB.prepare(sql)));
    })().catch((err) => {
      schemaReady = null;
      throw err;
    });
  }
  return schemaReady;
}

function toBook(row) {
  if (!row) return null;
  return {
    id: row.id,
    title: row.title,
    author: row.author,
    year: row.year,
    pages: row.pages,
    coverUrl: row.cover_url,
    description: row.description,
    firstSentence: row.first_sentence,
    previewUrl: row.preview_url,
    olKey: row.ol_key,
    isbn: row.isbn,
    source: row.source,
    sourceUrl: row.source_url,
    status: row.status,
    addedAt: row.added_at,
    skippedAt: row.skipped_at,
    finishedAt: row.finished_at,
  };
}

async function insertBook(env, userId, book) {
  // Don't add a second copy of a book that's already on this person's list (unless it was finished).
  const existing = await env.DB.prepare(
    `SELECT * FROM books WHERE user_id = ? AND lower(title) = lower(?) AND status != 'read' LIMIT 1`
  )
    .bind(userId, book.title)
    .first();
  if (existing?.status === 'archived') {
    // Adding a book you'd put away brings it back rather than making a copy.
    const status = STATUSES.includes(book.status) && book.status !== 'archived' ? book.status : 'tbr';
    const row = await env.DB.prepare('UPDATE books SET status = ?, skipped_at = NULL WHERE id = ? RETURNING *')
      .bind(status, existing.id)
      .first();
    return { book: toBook(row), duplicate: false, restored: true };
  }
  if (existing) return { book: toBook(existing), duplicate: true };

  const row = await env.DB.prepare(
    `INSERT INTO books (user_id, title, author, year, pages, cover_url, description, first_sentence,
       preview_url, ol_key, isbn, source, source_url, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`
  )
    .bind(
      userId,
      book.title,
      book.author ?? null,
      book.year ?? null,
      book.pages ?? null,
      book.coverUrl ?? null,
      book.description ?? null,
      book.firstSentence ?? null,
      book.previewUrl ?? null,
      book.olKey ?? null,
      book.isbn ?? null,
      book.source ?? null,
      book.sourceUrl ?? null,
      STATUSES.includes(book.status) ? book.status : 'tbr'
    )
    .first();
  return { book: toBook(row), duplicate: false };
}

// ---------------------------------------------------------------------------
// Book data: Open Library (search, covers, first lines) and Google Books (blurbs, previews)
// ---------------------------------------------------------------------------

async function getJson(url, headers = {}) {
  const res = await fetch(url, {
    headers: { 'User-Agent': USER_AGENT, Accept: 'application/json', ...headers },
    signal: AbortSignal.timeout(6000),
  });
  if (!res.ok) throw new Error(`${new URL(url).hostname} answered ${res.status}`);
  return res.json();
}

const OL_FIELDS = 'key,title,author_name,first_publish_year,cover_i,cover_edition_key,number_of_pages_median,first_sentence';

function fromOpenLibrary(doc) {
  return {
    title: doc.title,
    author: doc.author_name?.[0] ?? null,
    year: doc.first_publish_year ?? null,
    pages: doc.number_of_pages_median ?? null,
    coverUrl: doc.cover_i
      ? `https://covers.openlibrary.org/b/id/${doc.cover_i}-L.jpg`
      : doc.cover_edition_key
        ? `https://covers.openlibrary.org/b/olid/${doc.cover_edition_key}-L.jpg`
        : null,
    olKey: doc.key ?? null,
    firstSentence: doc.first_sentence?.[0] ?? null,
  };
}

async function searchBooks(q, limit = 8) {
  const url = `https://openlibrary.org/search.json?q=${encodeURIComponent(q)}&fields=${OL_FIELDS}&limit=${limit}`;
  try {
    const data = await getJson(url);
    const results = (data.docs ?? []).filter((d) => d.title).map(fromOpenLibrary);
    if (results.length) return results;
  } catch (err) {
    console.warn('Open Library search failed', err.message);
  }
  // Fall back to Google Books if Open Library is down or has nothing.
  const g = await googleBooks(q, null, limit).catch(() => []);
  return g.map((v) => ({ ...v, description: undefined }));
}

function sameTitle(a, b) {
  const norm = (t) => String(t ?? '').toLowerCase().replace(/[^a-z0-9 ]/g, '').replace(/\s+/g, ' ').trim();
  const x = norm(a);
  const y = norm(b);
  return Boolean(x && y) && (x === y || x.startsWith(y) || y.startsWith(x));
}

// Open Library often lists one work several times; if the best match has no cover,
// borrow one from another listing of the same title.
function pickWithCover(docs) {
  const books = docs.filter((d) => d.title).map(fromOpenLibrary);
  const best = books[0];
  if (best && !best.coverUrl) {
    const other = books.find((b) => b.coverUrl && sameTitle(b.title, best.title));
    if (other) best.coverUrl = other.coverUrl;
  }
  return best ?? null;
}

// Find the best catalogue match for a title (and author, if known) read from a screenshot.
async function matchBook(title, author) {
  let url = `https://openlibrary.org/search.json?title=${encodeURIComponent(title)}&fields=${OL_FIELDS}&limit=5`;
  if (author) url += `&author=${encodeURIComponent(author)}`;
  try {
    const data = await getJson(url);
    const best = pickWithCover(data.docs ?? []);
    if (best) return best;
  } catch (err) {
    console.warn('Open Library match failed', err.message);
  }
  const found = await searchBooks(author ? `${title} ${author}` : title, 1).catch(() => []);
  return found[0] ?? { title, author: author ?? null };
}

// A second, more thorough look for a cover, for books that were saved without one.
// `complete` is false when a source couldn't be reached, so the search is tried again sooner.
async function findCover(env, book) {
  let complete = true;
  try {
    let url = `https://openlibrary.org/search.json?title=${encodeURIComponent(book.title)}&fields=${OL_FIELDS}&limit=10`;
    if (book.author) url += `&author=${encodeURIComponent(book.author)}`;
    const data = await getJson(url);
    const hit = (data.docs ?? []).map(fromOpenLibrary).find((b) => b.coverUrl && sameTitle(b.title, book.title));
    if (hit) return { url: hit.coverUrl, complete };
  } catch (err) {
    complete = false;
    console.warn('Open Library cover search failed', err.message);
  }
  try {
    const g = (await googleBooks(book.title, book.author, 3, env)).find((b) => b.coverUrl && sameTitle(b.title, book.title));
    if (g) return { url: g.coverUrl, complete };
  } catch (err) {
    complete = false;
    console.warn('Google Books cover search failed', err.message);
  }
  if (book.isbn) {
    const url = `https://covers.openlibrary.org/b/isbn/${encodeURIComponent(book.isbn)}-L.jpg?default=false`;
    const res = await fetch(url, { method: 'HEAD', headers: { 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(8000) }).catch(() => null);
    if (res?.ok) return { url, complete };
  }
  return { url: null, complete };
}

// Look again for covers of up to a few books that have none: once a day, or after about an
// hour if a source couldn't be reached (Google Books without a key is often over its limit).
async function backfillCovers(env, limit = 3) {
  const { results } = await env.DB.prepare(
    `SELECT id, title, author, isbn FROM books
     WHERE cover_url IS NULL AND (cover_checked_at IS NULL OR cover_checked_at < ?)
     ORDER BY added_at DESC LIMIT ?`
  )
    .bind(new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString(), limit)
    .all();
  for (const book of results) {
    const { url, complete } = await findCover(env, book);
    const checkedAt = new Date(Date.now() - (complete ? 0 : 23 * 60 * 60 * 1000)).toISOString();
    await env.DB.prepare('UPDATE books SET cover_url = COALESCE(?, cover_url), cover_checked_at = ? WHERE id = ?')
      .bind(url, checkedAt, book.id)
      .run();
  }
}

function stripHtml(text) {
  return text
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

async function googleBooks(title, author, limit = 1, env = {}) {
  let q = `intitle:${title}`;
  if (author) q += `+inauthor:${author}`;
  let url = `https://www.googleapis.com/books/v1/volumes?q=${encodeURIComponent(q)}&maxResults=${limit}&printType=books`;
  if (env.GOOGLE_BOOKS_KEY) url += `&key=${encodeURIComponent(env.GOOGLE_BOOKS_KEY)}`;
  const data = await getJson(url);
  return (data.items ?? []).map((item) => {
    const v = item.volumeInfo ?? {};
    const access = item.accessInfo ?? {};
    const isbn =
      v.industryIdentifiers?.find((i) => i.type === 'ISBN_13')?.identifier ??
      v.industryIdentifiers?.find((i) => i.type === 'ISBN_10')?.identifier ??
      null;
    const thumb = v.imageLinks?.thumbnail ?? v.imageLinks?.smallThumbnail ?? null;
    return {
      title: v.title,
      author: v.authors?.[0] ?? null,
      year: v.publishedDate ? parseInt(v.publishedDate, 10) || null : null,
      pages: v.pageCount || null,
      coverUrl: thumb ? thumb.replace(/^http:/, 'https:').replace('&edge=curl', '') : null,
      description: v.description ? stripHtml(v.description) : null,
      isbn,
      previewUrl:
        access.viewability && access.viewability !== 'NO_PAGES' && /^https?:\/\//.test(v.previewLink ?? '')
          ? v.previewLink.replace(/^http:/, 'https:')
          : null,
    };
  });
}

async function openLibraryDescription(olKey) {
  if (!olKey || !olKey.startsWith('/works/')) return null;
  const work = await getJson(`https://openlibrary.org${olKey}.json`);
  const d = work.description;
  const text = typeof d === 'string' ? d : d?.value;
  return text ? text.replace(/\r\n/g, '\n').trim() : null;
}

// Fill in the blurb, preview link and missing details from Google Books and Open Library.
async function enrich(env, book) {
  const [google, olDescription] = await Promise.allSettled([
    googleBooks(book.title, book.author, 1, env).then((r) => r[0]),
    book.description ? Promise.resolve(null) : openLibraryDescription(book.olKey),
  ]);
  if (google.status === 'rejected') console.warn('Google Books lookup failed', google.reason?.message);
  const g = google.status === 'fulfilled' ? google.value : null;
  const ol = olDescription.status === 'fulfilled' ? olDescription.value : null;
  return {
    ...book,
    author: book.author ?? g?.author ?? null,
    year: book.year ?? g?.year ?? null,
    pages: book.pages ?? g?.pages ?? null,
    coverUrl: book.coverUrl ?? g?.coverUrl ?? null,
    description: book.description ?? g?.description ?? ol ?? null,
    isbn: book.isbn ?? g?.isbn ?? null,
    previewUrl: book.previewUrl ?? g?.previewUrl ?? null,
  };
}

// ---------------------------------------------------------------------------
// Reading screenshots with Gemini
// ---------------------------------------------------------------------------

function toBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

const IDENTIFY_PROMPT = `This image is usually a screenshot of an Instagram post or story about books.
List every distinct book that is clearly shown or named in it: on a cover, a spine, or in the caption or overlay text.
Give each book's title and author as printed. Leave the author empty if it isn't shown and you aren't sure.
Leave out anything you can't read confidently. If there are no books, return an empty list.`;

async function identifyBooks(env, file) {
  if (!env.GEMINI_API_KEY) {
    throw new HttpError(500, 'The GEMINI_API_KEY secret is not set, so screenshots cannot be read yet. See the README.');
  }
  if (file.size > MAX_IMAGE_BYTES) throw new HttpError(413, 'That image is too large (15 MB is the limit).');
  const model = env.GEMINI_MODEL || 'gemini-3.6-flash';
  const body = {
    contents: [
      {
        parts: [
          { inline_data: { mime_type: file.type || 'image/jpeg', data: toBase64(await file.arrayBuffer()) } },
          { text: IDENTIFY_PROMPT },
        ],
      },
    ],
    generationConfig: {
      temperature: 0,
      responseMimeType: 'application/json',
      responseSchema: {
        type: 'OBJECT',
        properties: {
          books: {
            type: 'ARRAY',
            items: {
              type: 'OBJECT',
              properties: { title: { type: 'STRING' }, author: { type: 'STRING' } },
              required: ['title'],
            },
          },
        },
        required: ['books'],
      },
    },
  };
  const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': env.GEMINI_API_KEY },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(22000),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    console.error('Gemini error', res.status, detail.slice(0, 500));
    throw new HttpError(502, `Gemini couldn't read the screenshot (${res.status}).`);
  }
  const data = await res.json();
  const text = (data.candidates?.[0]?.content?.parts ?? []).map((p) => p.text ?? '').join('');
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new HttpError(502, "Gemini's answer wasn't readable. Try again.");
  }
  const seen = new Set();
  return (parsed.books ?? [])
    .map((b) => ({ title: String(b.title ?? '').trim(), author: String(b.author ?? '').trim() || null }))
    .filter((b) => b.title && !seen.has(b.title.toLowerCase()) && seen.add(b.title.toLowerCase()))
    .slice(0, 8);
}

// Read a screenshot, match each book to the catalogue, and add them to the inbox to confirm.
async function addFromScreenshot(env, userId, file, sourceUrl) {
  const found = await identifyBooks(env, file);
  // Look all the books up at once rather than one after another.
  const looked = await Promise.all(found.map(async (raw) => ({ raw, full: await enrich(env, await matchBook(raw.title, raw.author)) })));
  const added = [];
  for (const { raw, full } of looked) {
    const { book, duplicate } = await insertBook(env, userId, {
      ...full,
      source: sourceUrl && /instagram\.com/i.test(sourceUrl) ? 'instagram' : 'screenshot',
      sourceUrl: sourceUrl ?? null,
      status: 'inbox',
    });
    added.push({ ...book, duplicate, readAs: raw });
  }
  return added;
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...headers,
    },
  });
}

function nowIso(offsetMs = 0) {
  return new Date(Date.now() + offsetMs).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

// ---------------------------------------------------------------------------
// Accounts and signing in
// ---------------------------------------------------------------------------
// Each person signs in with a name and password. Passwords are stored only as PBKDF2 hashes.
// Signing in gives the browser a cookie, valid for a year, signed with a long random secret that
// the app makes for itself and keeps in the database. It is never a password anyone chose, so a
// cookie can't be used to work out a password. Resetting a person's password signs them out
// everywhere. The first person to sign in, using the APP_PASSWORD, becomes the admin and keeps
// any books saved before accounts existed; after that APP_PASSWORD isn't used for anything.

const COOKIE = 'rr_session';
// Sign-ins last 90 days, and are renewed (for another 90) once a week while the app is in use.
const SESSION_SECONDS = 90 * 24 * 60 * 60;
const RENEW_AFTER_SECONDS = 7 * 24 * 60 * 60;
const INVITE_DAYS = 7;
const PBKDF2_ITERATIONS = 100000; // the most Cloudflare Workers allow

const enc = new TextEncoder();
const toHex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
const fromHex = (hex) => new Uint8Array(hex.match(/../g).map((h) => parseInt(h, 16)));

async function hmac(secret, message) {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return toHex(await crypto.subtle.sign('HMAC', key, enc.encode(message)));
}

function sameString(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function pbkdf2(password, salt, iterations) {
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  return toHex(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, key, 256));
}

async function hashPassword(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  return `pbkdf2$${PBKDF2_ITERATIONS}$${toHex(salt)}$${await pbkdf2(password, salt, PBKDF2_ITERATIONS)}`;
}

async function checkPassword(password, stored) {
  const [kind, iterations, salt, hash] = String(stored).split('$');
  if (kind !== 'pbkdf2' || !salt || !hash) return false;
  return sameString(await pbkdf2(password, fromHex(salt), Number(iterations)), hash);
}

function randomCode() {
  const bytes = crypto.getRandomValues(new Uint8Array(18));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function readCookie(request, name) {
  const header = request.headers.get('Cookie') ?? '';
  for (const part of header.split(/;\s*/)) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i) === name) return part.slice(i + 1);
  }
  return null;
}

async function sessionCookie(env, user) {
  const expires = Math.floor(Date.now() / 1000) + SESSION_SECONDS;
  const payload = `${user.id}.${user.session_version}.${expires}`;
  const value = `${payload}.${await hmac(await getSessionSecret(env), `session:${payload}`)}`;
  // SameSite=None so the cookie also comes along when Android hands a shared screenshot to the app.
  return `${COOKIE}=${value}; Path=/; Max-Age=${SESSION_SECONDS}; HttpOnly; Secure; SameSite=None`;
}

const clearCookie = `${COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=None`;

let sessionSecret = null;
async function getSessionSecret(env) {
  if (sessionSecret) return sessionSecret;
  const fresh = toHex(crypto.getRandomValues(new Uint8Array(32)));
  await env.DB.prepare(`INSERT OR IGNORE INTO settings (key, value) VALUES ('session_secret', ?)`).bind(fresh).run();
  const row = await env.DB.prepare(`SELECT value FROM settings WHERE key = 'session_secret'`).first();
  sessionSecret = row.value;
  return sessionSecret;
}

function publicUser(u) {
  return { id: u.id, name: u.name, isAdmin: Boolean(u.is_admin) };
}

function isLocalhost(request) {
  const host = new URL(request.url).hostname;
  return host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
}

// Returns { user, renew } when signed in, or { state: 'signin' | 'unset' }.
async function currentUser(request, env) {
  // The testing shortcut works only on your own computer, never on the live app.
  if (env.ALLOW_NO_ACCESS === 'true' && isLocalhost(request)) {
    // Local testing only: act as the first admin, creating one if needed.
    let user = await env.DB.prepare('SELECT * FROM users WHERE is_admin = 1 ORDER BY id LIMIT 1').first();
    if (!user) {
      user = await env.DB.prepare(
        `INSERT INTO users (name, name_key, password_hash, is_admin) VALUES ('Tester', 'tester', 'none', 1) RETURNING *`
      ).first();
      await env.DB.prepare('UPDATE books SET user_id = ? WHERE user_id IS NULL').bind(user.id).run();
    }
    return { user };
  }
  const value = readCookie(request, COOKIE);
  const parts = value?.split('.') ?? [];
  if (parts.length !== 4) return { state: 'signin' };
  const [id, version, expires, sig] = parts;
  if (Number(expires) < Date.now() / 1000) return { state: 'signin' };
  if (!sameString(sig, await hmac(await getSessionSecret(env), `session:${id}.${version}.${expires}`))) return { state: 'signin' };
  const user = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(Number(id)).first();
  if (!user || String(user.session_version) !== version) return { state: 'signin' };
  const renew = Number(expires) - Date.now() / 1000 < SESSION_SECONDS - RENEW_AFTER_SECONDS;
  return { user, renew };
}

const slow = () => new Promise((r) => setTimeout(r, 1000)); // slows down password guessing

// Wrong passwords are counted per device's internet address, so someone guessing can't lock
// everyone else out. In any 15 minutes, one address gets 10 tries at a name and 30 tries in all.
// A very high count against one name from anywhere (200) also pauses that name.
const FAILS_PER_NAME_HERE = 10;
const FAILS_HERE = 30;
const FAILS_PER_NAME_ANYWHERE = 200;
const FAIL_WINDOW_MS = 15 * 60 * 1000;

// Internet addresses are stored scrambled (a keyed hash), never as readable addresses, and
// are deleted after a day along with the rest of the wrong-password record.
async function clientIp(request, env) {
  const ip = request.headers.get('CF-Connecting-IP') ?? 'unknown';
  return (await hmac(await getSessionSecret(env), `ip:${ip}`)).slice(0, 32);
}

async function checkNotLockedOut(env, nameKey, ip) {
  const since = nowIso(-FAIL_WINDOW_MS);
  const [nameHere, here, nameAnywhere] = await env.DB.batch([
    env.DB.prepare('SELECT COUNT(*) AS n FROM login_failures WHERE name_key = ? AND ip = ? AND at > ?').bind(nameKey, ip, since),
    env.DB.prepare('SELECT COUNT(*) AS n FROM login_failures WHERE ip = ? AND at > ?').bind(ip, since),
    env.DB.prepare('SELECT COUNT(*) AS n FROM login_failures WHERE name_key = ? AND at > ?').bind(nameKey, since),
  ]);
  if (
    nameHere.results[0].n >= FAILS_PER_NAME_HERE ||
    here.results[0].n >= FAILS_HERE ||
    nameAnywhere.results[0].n >= FAILS_PER_NAME_ANYWHERE
  ) {
    throw new HttpError(429, 'Too many wrong passwords. Wait 15 minutes and try again.');
  }
}

async function recordFailure(env, nameKey, ip) {
  await env.DB.batch([
    env.DB.prepare('INSERT INTO login_failures (name_key, ip, at) VALUES (?, ?, ?)').bind(nameKey, ip, nowIso()),
    env.DB.prepare('DELETE FROM login_failures WHERE at < ?').bind(nowIso(-24 * 60 * 60 * 1000)),
  ]);
  await slow();
}

async function handleLogin(request, env) {
  const input = await request.json().catch(() => ({}));
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  const password = typeof input.password === 'string' ? input.password : '';
  if (!name || !password) throw new HttpError(400, 'Enter your name and password.');
  if (password.length > 200) throw new HttpError(400, "That name and password don't match.");
  const nameKey = name.slice(0, 40).toLowerCase();
  await checkNotLockedOut(env, nameKey, await clientIp(request, env));

  const { count } = await env.DB.prepare('SELECT COUNT(*) AS count FROM users').first();
  if (count === 0) {
    // Nobody has an account yet: the APP_PASSWORD sets up the first one, as the admin.
    if (!env.APP_PASSWORD) {
      throw new HttpError(503, 'The app has no APP_PASSWORD secret yet, so it is switched off. See the README, step 4.');
    }
    const key = toHex(crypto.getRandomValues(new Uint8Array(16)));
    const ok = sameString(await hmac(key, password), await hmac(key, env.APP_PASSWORD));
    if (!ok) {
      await recordFailure(env, nameKey, await clientIp(request, env));
      throw new HttpError(401, 'To set up the app, sign in with your name and the app password (APP_PASSWORD).');
    }
    // Only ever succeeds once, even if two people try at the same moment.
    const user = await env.DB.prepare(
      `INSERT INTO users (name, name_key, password_hash, is_admin)
       SELECT ?, ?, ?, 1 WHERE NOT EXISTS (SELECT 1 FROM users) RETURNING *`
    )
      .bind(name.slice(0, 40), nameKey, await hashPassword(password))
      .first();
    if (!user) throw new HttpError(409, 'The app has just been set up. Sign in again.');
    // Books saved before there were accounts belong to the admin.
    await env.DB.batch([
      env.DB.prepare('UPDATE books SET user_id = ? WHERE user_id IS NULL').bind(user.id),
      env.DB.prepare('UPDATE jobs SET user_id = ? WHERE user_id IS NULL').bind(user.id),
    ]);
    return json({ user: publicUser(user), created: true }, 200, { 'Set-Cookie': await sessionCookie(env, user) });
  }

  const user = await env.DB.prepare('SELECT * FROM users WHERE name_key = ?').bind(nameKey).first();
  if (!user || !(await checkPassword(password, user.password_hash))) {
    await recordFailure(env, nameKey, await clientIp(request, env));
    throw new HttpError(401, "That name and password don't match.");
  }
  await env.DB.prepare('DELETE FROM login_failures WHERE name_key = ?').bind(nameKey).run();
  return json({ user: publicUser(user) }, 200, { 'Set-Cookie': await sessionCookie(env, user) });
}

async function findInvite(env, code) {
  if (!code || typeof code !== 'string') return null;
  const invite = await env.DB.prepare(
    `SELECT invites.*, users.name AS for_name FROM invites LEFT JOIN users ON users.id = invites.user_id WHERE code = ?`
  )
    .bind(code)
    .first();
  if (!invite || invite.used_at || invite.expires_at < nowIso()) return null;
  if (invite.user_id && !invite.for_name) return null; // reset link for someone since removed
  return invite;
}

async function handleJoin(request, env) {
  const input = await request.json().catch(() => ({}));
  const invite = await findInvite(env, input.code);
  if (!invite) throw new HttpError(410, 'This link has expired or has already been used. Ask for a new one.');
  const password = typeof input.password === 'string' ? input.password : '';
  if (password.length < 8) throw new HttpError(400, 'Choose a password of at least 8 characters.');
  if (password.length > 200) throw new HttpError(400, 'That password is too long.');
  const name = invite.user_id ? null : typeof input.name === 'string' ? input.name.trim().slice(0, 40) : '';
  if (!invite.user_id) {
    if (!name) throw new HttpError(400, 'Enter your name.');
    const taken = await env.DB.prepare('SELECT 1 FROM users WHERE name_key = ?').bind(name.toLowerCase()).first();
    if (taken) throw new HttpError(409, 'Someone already uses that name. Try another, such as adding an initial.');
  }
  // Claim the link first, so two people can't use the same one at the same moment.
  const claimed = await env.DB.prepare('UPDATE invites SET used_at = ? WHERE code = ? AND used_at IS NULL')
    .bind(nowIso(), invite.code)
    .run();
  if (!claimed.meta.changes) throw new HttpError(410, 'This link has already been used. Ask for a new one.');

  let user;
  if (invite.user_id) {
    // A password reset: new password, and every device signed in as this person is signed out.
    user = await env.DB.prepare(
      'UPDATE users SET password_hash = ?, session_version = session_version + 1 WHERE id = ? RETURNING *'
    )
      .bind(await hashPassword(password), invite.user_id)
      .first();
  } else {
    try {
      user = await env.DB.prepare('INSERT INTO users (name, name_key, password_hash) VALUES (?, ?, ?) RETURNING *')
        .bind(name, name.toLowerCase(), await hashPassword(password))
        .first();
    } catch (err) {
      // The name was taken in the meantime: give the link back so it can be used again.
      await env.DB.prepare('UPDATE invites SET used_at = NULL WHERE code = ?').bind(invite.code).run();
      if (/UNIQUE/i.test(String(err.message))) throw new HttpError(409, 'Someone already uses that name. Try another.');
      throw err;
    }
  }
  return json({ user: publicUser(user) }, 200, { 'Set-Cookie': await sessionCookie(env, user) });
}

// ---------------------------------------------------------------------------
// Screenshots
// ---------------------------------------------------------------------------

function firstUrl(text) {
  return text?.match(/https?:\/\/\S+/)?.[0] ?? null;
}

// Reading a screenshot takes a while (Gemini, then a lookup per book). Android keeps the app on
// its splash screen until the share is answered, so answer at once and do the work afterwards.
async function startScreenshotJob(env, ctx, userId, file, sourceUrl) {
  const limit = Number(env.DAILY_SCREENSHOT_LIMIT) || DEFAULT_DAILY_SCREENSHOTS;
  const { count } = await env.DB.prepare('SELECT COUNT(*) AS count FROM jobs WHERE user_id = ? AND created_at > ?')
    .bind(userId, nowIso(-24 * 60 * 60 * 1000))
    .first();
  if (count >= limit) {
    throw new HttpError(429, `That's ${limit} screenshots in the last day, the most allowed. Try again tomorrow, or add books by searching.`);
  }
  const job = await env.DB.prepare(`INSERT INTO jobs (status, user_id) VALUES ('working', ?) RETURNING id`).bind(userId).first();
  const work = (async () => {
    try {
      const added = await addFromScreenshot(env, userId, file, sourceUrl);
      await env.DB.prepare(`UPDATE jobs SET status = 'done', found = ?, duplicates = ? WHERE id = ?`)
        .bind(added.length, added.filter((b) => b.duplicate).length, job.id)
        .run();
    } catch (err) {
      console.error('Screenshot job failed', err);
      await env.DB.prepare(`UPDATE jobs SET status = 'failed', error = ? WHERE id = ?`)
        .bind(err instanceof HttpError ? err.message : 'Something went wrong reading that screenshot.', job.id)
        .run();
    }
  })();
  ctx.waitUntil(work);
  return job.id;
}

async function handleShare(request, env, ctx, user) {
  const form = await request.formData();
  const image = form.get('image');
  const text = [form.get('title'), form.get('text'), form.get('url')].filter(Boolean).join(' ');
  const link = firstUrl(text);
  const fail = (message) => Response.redirect(new URL(`/#inbox?error=${encodeURIComponent(message)}`, request.url), 303);

  if (image && typeof image !== 'string' && image.size > 0) {
    if (image.size > MAX_IMAGE_BYTES) return fail('That image is too large (15 MB is the limit).');
    try {
      const id = await startScreenshotJob(env, ctx, user.id, image, link);
      return Response.redirect(new URL(`/#inbox?job=${id}`, request.url), 303);
    } catch (err) {
      return fail(err instanceof HttpError ? err.message : 'Something went wrong reading that screenshot.');
    }
  }

  // A shared link (Instagram shares a post's link, not its caption): open the add screen,
  // remembering where it came from, with any words that came with it as the search.
  const words = text.replace(/https?:\/\/\S+/g, '').trim();
  const params = new URLSearchParams();
  if (link) params.set('src', link);
  if (words) params.set('q', words.slice(0, 120));
  return Response.redirect(new URL(`/#add?${params}`, request.url), 303);
}

// ---------------------------------------------------------------------------
// API
// ---------------------------------------------------------------------------

async function handleApi(request, env, url, ctx, user) {
  const { pathname } = url;
  const method = request.method;
  const uid = user.id;

  if (pathname === '/api/me' && method === 'GET') return json({ user: publicUser(user) });

  if (pathname === '/api/books' && method === 'GET') {
    const status = url.searchParams.get('status');
    const stmt = status
      ? env.DB.prepare('SELECT * FROM books WHERE user_id = ? AND status = ? ORDER BY added_at DESC, id DESC').bind(uid, status)
      : env.DB.prepare('SELECT * FROM books WHERE user_id = ? ORDER BY added_at DESC, id DESC').bind(uid);
    const { results } = await stmt.all();
    // Quietly look for any missing covers after answering; they show up on the next load.
    if (ctx && results.some((r) => !r.cover_url)) {
      ctx.waitUntil(backfillCovers(env).catch((err) => console.warn('Cover backfill failed', err.message)));
    }
    return json({ books: results.map(toBook) });
  }

  if (pathname === '/api/books' && method === 'POST') {
    const input = await request.json().catch(() => null);
    if (!input?.title || typeof input.title !== 'string') throw new HttpError(400, 'A title is needed.');
    const book = {
      title: input.title.trim().slice(0, 300),
      author: typeof input.author === 'string' ? input.author.trim().slice(0, 200) : null,
      year: Number.isInteger(input.year) ? input.year : null,
      pages: Number.isInteger(input.pages) ? input.pages : null,
      coverUrl: typeof input.coverUrl === 'string' && input.coverUrl.startsWith('https://') ? input.coverUrl : null,
      olKey: typeof input.olKey === 'string' ? input.olKey : null,
      firstSentence: typeof input.firstSentence === 'string' ? input.firstSentence : null,
      source: typeof input.source === 'string' ? input.source.slice(0, 40) : 'search',
      sourceUrl: typeof input.sourceUrl === 'string' && /^https?:\/\//.test(input.sourceUrl) ? input.sourceUrl : null,
      status: input.status,
    };
    const result = await insertBook(env, uid, await enrich(env, book));
    return json(result, result.duplicate ? 200 : 201);
  }

  const one = pathname.match(/^\/api\/books\/(\d+)$/);
  if (one && method === 'PATCH') {
    const id = Number(one[1]);
    const mine = await env.DB.prepare('SELECT id FROM books WHERE id = ? AND user_id = ?').bind(id, uid).first();
    if (!mine) throw new HttpError(404, 'That book is no longer on the list.');
    const input = (await request.json().catch(() => null)) ?? {};
    const now = nowIso();
    if (input.skip) {
      await env.DB.prepare('UPDATE books SET skipped_at = ? WHERE id = ?').bind(now, id).run();
    }
    // Undoing a pass puts back the time it was last passed over (or none).
    if ('skippedAt' in input && !input.skip) {
      const value = input.skippedAt === null ? null : String(input.skippedAt);
      if (value !== null && Number.isNaN(Date.parse(value))) throw new HttpError(400, 'Bad date.');
      await env.DB.prepare('UPDATE books SET skipped_at = ? WHERE id = ?').bind(value, id).run();
    }
    if (input.status) {
      if (!STATUSES.includes(input.status)) throw new HttpError(400, 'Unknown status.');
      await env.DB.prepare(
        `UPDATE books SET status = ?, finished_at = CASE WHEN ? = 'read' THEN ? ELSE NULL END WHERE id = ?`
      )
        .bind(input.status, input.status, now, id)
        .run();
    }
    const row = await env.DB.prepare('SELECT * FROM books WHERE id = ?').bind(id).first();
    return json({ book: toBook(row) });
  }

  if (one && method === 'DELETE') {
    await env.DB.prepare('DELETE FROM books WHERE id = ? AND user_id = ?').bind(Number(one[1]), uid).run();
    return json({ ok: true });
  }

  if (pathname === '/api/search' && method === 'GET') {
    const q = (url.searchParams.get('q') ?? '').trim();
    if (q.length < 2) return json({ results: [] });
    return json({ results: await searchBooks(q.slice(0, 120), 8) });
  }

  if (pathname === '/api/identify' && method === 'POST') {
    const form = await request.formData();
    const image = form.get('image');
    if (!image || typeof image === 'string') throw new HttpError(400, 'No image was sent.');
    if (image.size > MAX_IMAGE_BYTES) throw new HttpError(413, 'That image is too large (15 MB is the limit).');
    return json({ job: await startScreenshotJob(env, ctx, uid, image, null) }, 202);
  }

  const job = pathname.match(/^\/api\/jobs\/(\d+)$/);
  if (job && method === 'GET') {
    const row = await env.DB.prepare('SELECT * FROM jobs WHERE id = ? AND user_id = ?').bind(Number(job[1]), uid).first();
    if (!row) throw new HttpError(404, 'Unknown job.');
    const ageSeconds = Math.round((Date.now() - Date.parse(row.created_at)) / 1000);
    // Background work is cut off if it runs too long; report that rather than wait forever.
    const status = row.status === 'working' && ageSeconds > 90 ? 'failed' : row.status;
    const error = status === 'failed' && !row.error ? 'Reading that screenshot took too long. Try again.' : row.error;
    return json({ status, found: row.found, duplicates: row.duplicates, error, ageSeconds });
  }

  // --- Your own account ---
  if (pathname === '/api/account/password' && method === 'POST') {
    const input = (await request.json().catch(() => null)) ?? {};
    const current = typeof input.current === 'string' ? input.current : '';
    const next = typeof input.password === 'string' ? input.password : '';
    const ip = await clientIp(request, env);
    await checkNotLockedOut(env, user.name_key, ip);
    if (!(await checkPassword(current, user.password_hash))) {
      await recordFailure(env, user.name_key, ip);
      throw new HttpError(401, "Your current password isn't right.");
    }
    if (next.length < 8) throw new HttpError(400, 'Choose a new password of at least 8 characters.');
    if (next.length > 200) throw new HttpError(400, 'That password is too long.');
    // Every other device is signed out; this one gets a fresh sign-in.
    const updated = await env.DB.prepare(
      'UPDATE users SET password_hash = ?, session_version = session_version + 1 WHERE id = ? RETURNING *'
    )
      .bind(await hashPassword(next), uid)
      .first();
    return json({ ok: true }, 200, { 'Set-Cookie': await sessionCookie(env, updated) });
  }

  if (pathname === '/api/account/signout-everywhere' && method === 'POST') {
    await env.DB.prepare('UPDATE users SET session_version = session_version + 1 WHERE id = ?').bind(uid).run();
    return json({ ok: true }, 200, { 'Set-Cookie': clearCookie });
  }

  if (pathname === '/api/account' && method === 'DELETE') {
    const input = (await request.json().catch(() => null)) ?? {};
    const ip = await clientIp(request, env);
    await checkNotLockedOut(env, user.name_key, ip);
    if (!(await checkPassword(typeof input.password === 'string' ? input.password : '', user.password_hash))) {
      await recordFailure(env, user.name_key, ip);
      throw new HttpError(401, "That password isn't right.");
    }
    if (user.is_admin) {
      const others = await env.DB.prepare('SELECT COUNT(*) AS n FROM users WHERE id != ?').bind(uid).first();
      if (others.n > 0) throw new HttpError(400, 'As the admin, remove everyone else on the People page before deleting your own account.');
    }
    await env.DB.batch([
      env.DB.prepare('DELETE FROM books WHERE user_id = ?').bind(uid),
      env.DB.prepare('DELETE FROM jobs WHERE user_id = ?').bind(uid),
      env.DB.prepare('DELETE FROM invites WHERE user_id = ? OR created_by = ?').bind(uid, uid),
      env.DB.prepare('DELETE FROM users WHERE id = ?').bind(uid),
    ]);
    return json({ ok: true }, 200, { 'Set-Cookie': clearCookie });
  }

  // --- People (admin only) ---
  if (pathname.startsWith('/api/users') || pathname === '/api/invites' || pathname.startsWith('/api/admin/')) {
    if (!user.is_admin) throw new HttpError(403, 'Only the admin can manage people.');
  }

  if (pathname === '/api/users' && method === 'GET') {
    const { results } = await env.DB.prepare(
      `SELECT users.id, users.name, users.is_admin, users.created_at, COUNT(books.id) AS books
       FROM users LEFT JOIN books ON books.user_id = users.id
       GROUP BY users.id ORDER BY users.is_admin DESC, users.name COLLATE NOCASE`
    ).all();
    return json({
      users: results.map((u) => ({ id: u.id, name: u.name, isAdmin: Boolean(u.is_admin), joinedAt: u.created_at, books: u.books })),
    });
  }

  if (pathname === '/api/invites' && method === 'POST') {
    const input = (await request.json().catch(() => null)) ?? {};
    let forUser = null;
    if (input.userId) {
      forUser = await env.DB.prepare('SELECT id, name FROM users WHERE id = ?').bind(Number(input.userId)).first();
      if (!forUser) throw new HttpError(404, 'That person no longer has an account.');
    }
    const code = randomCode();
    const expiresAt = nowIso(INVITE_DAYS * 24 * 60 * 60 * 1000);
    await env.DB.prepare('INSERT INTO invites (code, user_id, created_by, expires_at) VALUES (?, ?, ?, ?)')
      .bind(code, forUser?.id ?? null, uid, expiresAt)
      .run();
    return json({ url: new URL(`/#join?code=${code}`, request.url).toString(), expiresAt, forName: forUser?.name ?? null }, 201);
  }

  // If anything ever looks wrong: every device, for every person, must sign in again,
  // and any invite or reset links not yet used stop working.
  if (pathname === '/api/admin/signout-everyone' && method === 'POST') {
    await env.DB.batch([
      env.DB.prepare('UPDATE users SET session_version = session_version + 1'),
      env.DB.prepare('UPDATE invites SET used_at = ? WHERE used_at IS NULL').bind(nowIso()),
    ]);
    return json({ ok: true }, 200, { 'Set-Cookie': clearCookie });
  }

  const someone = pathname.match(/^\/api\/users\/(\d+)$/);
  if (someone && method === 'DELETE') {
    const id = Number(someone[1]);
    if (id === uid) throw new HttpError(400, "You can't remove your own account.");
    await env.DB.batch([
      env.DB.prepare('DELETE FROM books WHERE user_id = ?').bind(id),
      env.DB.prepare('DELETE FROM jobs WHERE user_id = ?').bind(id),
      env.DB.prepare('DELETE FROM invites WHERE user_id = ?').bind(id),
      env.DB.prepare('DELETE FROM users WHERE id = ?').bind(id),
    ]);
    return json({ ok: true });
  }

  throw new HttpError(404, 'Not found.');
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const isApi = url.pathname.startsWith('/api/');
    const isShare = url.pathname === '/share-target' && request.method === 'POST';

    if (!isApi && !isShare) return env.ASSETS.fetch(request);

    // Changes made with fetch() from the app carry this header. Another website can't add it
    // to a request without the browser first asking this server, which never says yes.
    if (isApi && request.method !== 'GET' && request.headers.get('X-Requested-With') !== 'reading-room') {
      return json({ error: 'Requests must come from the app.' }, 403);
    }

    try {
      await ensureSchema(env);

      // Open to anyone: signing in, out, and joining from an invite link.
      if (url.pathname === '/api/login' && request.method === 'POST') return await handleLogin(request, env);
      if (url.pathname === '/api/logout' && request.method === 'POST') return json({ ok: true }, 200, { 'Set-Cookie': clearCookie });
      if (url.pathname === '/api/join' && request.method === 'POST') return await handleJoin(request, env);
      const inviteCheck = url.pathname.match(/^\/api\/invites\/([A-Za-z0-9_-]+)$/);
      if (inviteCheck && request.method === 'GET') {
        const invite = await findInvite(env, inviteCheck[1]);
        return json({ valid: Boolean(invite), reset: Boolean(invite?.user_id), name: invite?.for_name ?? null });
      }

      const { user, state, renew } = await currentUser(request, env);
      if (!user) {
        if (isShare) return Response.redirect(new URL('/#signin', request.url), 303);
        const error =
          state === 'unset'
            ? 'The app has no APP_PASSWORD secret yet, so it is switched off. See the README, step 4.'
            : 'Please sign in.';
        return json({ error, signIn: state === 'signin' }, state === 'unset' ? 503 : 401);
      }

      if (isShare) return await handleShare(request, env, ctx, user);
      const res = await handleApi(request, env, url, ctx, user);
      if (renew && !res.headers.has('Set-Cookie')) res.headers.append('Set-Cookie', await sessionCookie(env, user));
      return res;
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500;
      if (status === 500) console.error(err);
      return json({ error: err instanceof HttpError ? err.message : 'Something went wrong on the server.' }, status);
    }
  },
};
