// The Reading Room — Worker code.
// Serves a small JSON API for the app in public/, and receives screenshots shared from Android.

const USER_AGENT = 'TheReadingRoom/1.0 (personal reading list)';
// inbox: found in a screenshot, waiting to be checked. tbr: on the pile. next: chosen to read next.
// read: finished. archived: put away, off the pile but kept.
const STATUSES = ['inbox', 'tbr', 'next', 'read', 'archived'];
const MAX_IMAGE_BYTES = 15 * 1024 * 1024;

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
];

// Columns added after the first version. Adding one that already exists fails harmlessly.
const ADDED_COLUMNS = [`ALTER TABLE books ADD COLUMN cover_checked_at TEXT`];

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

async function insertBook(env, book) {
  // Don't add a second copy of a book that's already on the list (unless it was finished).
  const existing = await env.DB.prepare(
    `SELECT * FROM books WHERE lower(title) = lower(?) AND status != 'read' LIMIT 1`
  )
    .bind(book.title)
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
    `INSERT INTO books (title, author, year, pages, cover_url, description, first_sentence,
       preview_url, ol_key, isbn, source, source_url, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`
  )
    .bind(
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
      previewUrl: access.viewability && access.viewability !== 'NO_PAGES' ? v.previewLink ?? null : null,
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
async function addFromScreenshot(env, file, sourceUrl) {
  const found = await identifyBooks(env, file);
  // Look all the books up at once rather than one after another.
  const looked = await Promise.all(found.map(async (raw) => ({ raw, full: await enrich(env, await matchBook(raw.title, raw.author)) })));
  const added = [];
  for (const { raw, full } of looked) {
    const { book, duplicate } = await insertBook(env, {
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
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers },
  });
}

// ---------------------------------------------------------------------------
// Signing in
// ---------------------------------------------------------------------------
// The app is protected by a password you set as the APP_PASSWORD secret. Signing in gives the
// browser a cookie, valid for a year, signed with that password, so changing the password
// signs every device out. Cloudflare Access also works: requests it lets through are allowed.

const COOKIE = 'rr_session';
const SESSION_SECONDS = 365 * 24 * 60 * 60;

async function hmac(secret, message) {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function sameString(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function readCookie(request, name) {
  const header = request.headers.get('Cookie') ?? '';
  for (const part of header.split(/;\s*/)) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i) === name) return part.slice(i + 1);
  }
  return null;
}

// 'ok', 'signin' (a password is set but this browser isn't signed in) or 'unset' (nothing protects the app).
async function authorized(request, env) {
  if (env.ALLOW_NO_ACCESS === 'true') return 'ok';
  if (request.headers.has('Cf-Access-Jwt-Assertion')) return 'ok';
  if (!env.APP_PASSWORD) return 'unset';
  const value = readCookie(request, COOKIE);
  if (!value) return 'signin';
  const [expires, sig] = value.split('.');
  if (!expires || !sig || Number(expires) < Date.now() / 1000) return 'signin';
  return sameString(sig, await hmac(env.APP_PASSWORD, `session:${expires}`)) ? 'ok' : 'signin';
}

async function handleLogin(request, env) {
  if (!env.APP_PASSWORD) {
    return json({ error: 'No password is set yet. Add an APP_PASSWORD secret in Cloudflare (README, step 4).' }, 503);
  }
  const input = await request.json().catch(() => ({}));
  const given = typeof input.password === 'string' ? input.password : '';
  // Compare signatures rather than the passwords themselves, so the time taken gives nothing away.
  const ok = sameString(await hmac(env.APP_PASSWORD, `pw:${given}`), await hmac(env.APP_PASSWORD, `pw:${env.APP_PASSWORD}`));
  if (!ok) {
    await new Promise((r) => setTimeout(r, 1000)); // slows down guessing
    return json({ error: "That password isn't right." }, 401);
  }
  const expires = Math.floor(Date.now() / 1000) + SESSION_SECONDS;
  const value = `${expires}.${await hmac(env.APP_PASSWORD, `session:${expires}`)}`;
  // SameSite=None so the cookie also comes along when Android hands a shared screenshot to the app.
  return json({ ok: true }, 200, {
    'Set-Cookie': `${COOKIE}=${value}; Path=/; Max-Age=${SESSION_SECONDS}; HttpOnly; Secure; SameSite=None`,
  });
}

function firstUrl(text) {
  return text?.match(/https?:\/\/\S+/)?.[0] ?? null;
}

// Reading a screenshot takes a while (Gemini, then a lookup per book). Android keeps the app on
// its splash screen until the share is answered, so answer at once and do the work afterwards.
async function startScreenshotJob(env, ctx, file, sourceUrl) {
  const job = await env.DB.prepare(`INSERT INTO jobs (status) VALUES ('working') RETURNING id`).first();
  const work = (async () => {
    try {
      const added = await addFromScreenshot(env, file, sourceUrl);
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

async function handleShare(request, env, ctx) {
  const form = await request.formData();
  const image = form.get('image');
  const text = [form.get('title'), form.get('text'), form.get('url')].filter(Boolean).join(' ');
  const link = firstUrl(text);

  if (image && typeof image !== 'string' && image.size > 0) {
    if (image.size > MAX_IMAGE_BYTES) {
      return Response.redirect(new URL(`/#inbox?error=${encodeURIComponent('That image is too large (15 MB is the limit).')}`, request.url), 303);
    }
    const id = await startScreenshotJob(env, ctx, image, link);
    return Response.redirect(new URL(`/#inbox?job=${id}`, request.url), 303);
  }

  // A shared link (Instagram shares a post's link, not its caption): open the add screen,
  // remembering where it came from, with any words that came with it as the search.
  const words = text.replace(/https?:\/\/\S+/g, '').trim();
  const params = new URLSearchParams();
  if (link) params.set('src', link);
  if (words) params.set('q', words.slice(0, 120));
  return Response.redirect(new URL(`/#add?${params}`, request.url), 303);
}

async function handleApi(request, env, url, ctx) {
  const { pathname } = url;
  const method = request.method;

  if (pathname === '/api/books' && method === 'GET') {
    const status = url.searchParams.get('status');
    const stmt = status
      ? env.DB.prepare('SELECT * FROM books WHERE status = ? ORDER BY added_at DESC, id DESC').bind(status)
      : env.DB.prepare('SELECT * FROM books ORDER BY added_at DESC, id DESC');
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
    const result = await insertBook(env, await enrich(env, book));
    return json(result, result.duplicate ? 200 : 201);
  }

  const one = pathname.match(/^\/api\/books\/(\d+)$/);
  if (one && method === 'PATCH') {
    const id = Number(one[1]);
    const input = (await request.json().catch(() => null)) ?? {};
    const now = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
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
    if (!row) throw new HttpError(404, 'That book is no longer on the list.');
    return json({ book: toBook(row) });
  }

  if (one && method === 'DELETE') {
    await env.DB.prepare('DELETE FROM books WHERE id = ?').bind(Number(one[1])).run();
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
    return json({ job: await startScreenshotJob(env, ctx, image, null) }, 202);
  }

  const job = pathname.match(/^\/api\/jobs\/(\d+)$/);
  if (job && method === 'GET') {
    const row = await env.DB.prepare('SELECT * FROM jobs WHERE id = ?').bind(Number(job[1])).first();
    if (!row) throw new HttpError(404, 'Unknown job.');
    const ageSeconds = Math.round((Date.now() - Date.parse(row.created_at)) / 1000);
    // Background work is cut off if it runs too long; report that rather than wait forever.
    const status = row.status === 'working' && ageSeconds > 90 ? 'failed' : row.status;
    const error = status === 'failed' && !row.error ? 'Reading that screenshot took too long. Try again.' : row.error;
    return json({ status, found: row.found, duplicates: row.duplicates, error, ageSeconds });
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

    if (url.pathname === '/api/login' && request.method === 'POST') return handleLogin(request, env);
    if (url.pathname === '/api/logout' && request.method === 'POST') {
      return json({ ok: true }, 200, { 'Set-Cookie': `${COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=None` });
    }

    const auth = await authorized(request, env);
    if (auth !== 'ok') {
      if (isShare) return Response.redirect(new URL('/#signin', request.url), 303);
      const error =
        auth === 'unset'
          ? 'No password is set, so the app is switched off. Add an APP_PASSWORD secret in Cloudflare (README, step 4).'
          : 'Please sign in.';
      return json({ error, signIn: auth === 'signin' }, auth === 'unset' ? 503 : 401);
    }

    try {
      await ensureSchema(env);
      if (isShare) return await handleShare(request, env, ctx);
      return await handleApi(request, env, url, ctx);
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500;
      if (status === 500) console.error(err);
      return json({ error: err instanceof HttpError ? err.message : 'Something went wrong on the server.' }, status);
    }
  },
};
