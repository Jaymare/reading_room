// The Reading Room — Worker code.
// Serves a small JSON API for the app in public/, and receives screenshots shared from Android.

const USER_AGENT = 'TheReadingRoom/1.0 (personal reading list)';
const STATUSES = ['inbox', 'tbr', 'next', 'read'];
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
];

let schemaReady = null;
function ensureSchema(env) {
  if (!schemaReady) {
    schemaReady = env.DB.batch(SCHEMA.map((sql) => env.DB.prepare(sql))).catch((err) => {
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
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error(`${new URL(url).hostname} answered ${res.status}`);
  return res.json();
}

const OL_FIELDS = 'key,title,author_name,first_publish_year,cover_i,number_of_pages_median,first_sentence';

function fromOpenLibrary(doc) {
  return {
    title: doc.title,
    author: doc.author_name?.[0] ?? null,
    year: doc.first_publish_year ?? null,
    pages: doc.number_of_pages_median ?? null,
    coverUrl: doc.cover_i ? `https://covers.openlibrary.org/b/id/${doc.cover_i}-L.jpg` : null,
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

// Find the best catalogue match for a title (and author, if known) read from a screenshot.
async function matchBook(title, author) {
  let url = `https://openlibrary.org/search.json?title=${encodeURIComponent(title)}&fields=${OL_FIELDS}&limit=1`;
  if (author) url += `&author=${encodeURIComponent(author)}`;
  try {
    const data = await getJson(url);
    if (data.docs?.[0]) return fromOpenLibrary(data.docs[0]);
  } catch (err) {
    console.warn('Open Library match failed', err.message);
  }
  const found = await searchBooks(author ? `${title} ${author}` : title, 1).catch(() => []);
  return found[0] ?? { title, author: author ?? null };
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
    signal: AbortSignal.timeout(45000),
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
  const added = [];
  for (const raw of found) {
    const match = await matchBook(raw.title, raw.author);
    const full = await enrich(env, match);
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

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

// Cloudflare Access adds this header to every request it lets through. Its absence means
// Access isn't protecting this address yet, so the API refuses rather than serve the public.
function accessOk(request, env) {
  return env.ALLOW_NO_ACCESS === 'true' || request.headers.has('Cf-Access-Jwt-Assertion');
}

function firstUrl(text) {
  return text?.match(/https?:\/\/\S+/)?.[0] ?? null;
}

async function handleShare(request, env) {
  const form = await request.formData();
  const image = form.get('image');
  const text = [form.get('title'), form.get('text'), form.get('url')].filter(Boolean).join(' ');
  const link = firstUrl(text);

  if (image && typeof image !== 'string' && image.size > 0) {
    try {
      const added = await addFromScreenshot(env, image, link);
      return Response.redirect(new URL(`/#inbox?found=${added.length}`, request.url), 303);
    } catch (err) {
      const msg = encodeURIComponent(err.message || 'Something went wrong reading that screenshot.');
      return Response.redirect(new URL(`/#inbox?error=${msg}`, request.url), 303);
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

async function handleApi(request, env, url) {
  const { pathname } = url;
  const method = request.method;

  if (pathname === '/api/books' && method === 'GET') {
    const status = url.searchParams.get('status');
    const stmt = status
      ? env.DB.prepare('SELECT * FROM books WHERE status = ? ORDER BY added_at DESC, id DESC').bind(status)
      : env.DB.prepare('SELECT * FROM books ORDER BY added_at DESC, id DESC');
    const { results } = await stmt.all();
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
    const added = await addFromScreenshot(env, image, null);
    return json({ added });
  }

  throw new HttpError(404, 'Not found.');
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const isApi = url.pathname.startsWith('/api/');
    const isShare = url.pathname === '/share-target' && request.method === 'POST';

    if (!isApi && !isShare) return env.ASSETS.fetch(request);

    if (!accessOk(request, env)) {
      return json(
        { error: 'This app is not protected by Cloudflare Access yet, so it is switched off. See the README, step 5.' },
        403
      );
    }

    try {
      await ensureSchema(env);
      if (isShare) return await handleShare(request, env);
      return await handleApi(request, env, url);
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500;
      if (status === 500) console.error(err);
      return json({ error: err instanceof HttpError ? err.message : 'Something went wrong on the server.' }, status);
    }
  },
};
