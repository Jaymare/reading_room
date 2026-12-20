// The Reading Room — the app in the browser. No build step: plain JavaScript modules.

const app = document.getElementById('app');
const toastEl = document.getElementById('toast');
const CLOTHS = ['#6E2A2A', '#2C3A52', '#2F4A3A', '#5A4632', '#4A3350', '#3D4F4F'];
const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

const state = {
  books: [],
  loaded: false,
  loadError: null,
  view: 'choose',
  params: new URLSearchParams(),
  open: false,
  expanded: false,
  busy: false,
  query: '',
  results: [],
  searching: false,
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function clothColor(title) {
  let h = 0;
  for (const ch of String(title)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return CLOTHS[h % CLOTHS.length];
}

function hoursFor(pages) {
  if (!pages) return null;
  const h = Math.max(1, Math.round(pages / 40));
  return `about ${h} hour${h === 1 ? '' : 's'}`;
}

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

function ordinal(n) {
  const tens = n % 100;
  if (tens >= 11 && tens <= 13) return `${n}th`;
  return `${n}${{ 1: 'st', 2: 'nd', 3: 'rd' }[n % 10] ?? 'th'}`;
}

// "20th December, 2026"
function shortDate(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return `${ordinal(d.getDate())} ${MONTHS[d.getMonth()]}, ${d.getFullYear()}`;
}

function joinDots(parts) {
  return parts.filter(Boolean).join('  ·  ');
}

async function api(path, { method = 'GET', body } = {}) {
  const opts = { method, credentials: 'same-origin', headers: { 'X-Requested-With': 'reading-room' } };
  if (body instanceof FormData) opts.body = body;
  else if (body !== undefined) {
    opts.body = JSON.stringify(body);
    opts.headers['Content-Type'] = 'application/json';
  }
  const res = await fetch(path, opts);
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && data.signIn) {
    state.needSignIn = true;
    render();
  }
  if (!res.ok) throw new Error(data.error || `Something went wrong (${res.status}).`);
  return data;
}

let toastTimer;
let toastAction = null;
// A short message at the bottom of the screen, optionally with one button (such as Undo).
function toast(message, action = null) {
  toastAction = action;
  toastEl.innerHTML = `<span>${esc(message)}</span>${action ? `<button type="button">${esc(action.label)}</button>` : ''}`;
  toastEl.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastEl.hidden = true;
    toastAction = null;
  }, action ? 6000 : 3200);
}

toastEl.addEventListener('click', async (e) => {
  if (!e.target.closest('button') || !toastAction) return;
  const { fn } = toastAction;
  toastAction = null;
  toastEl.hidden = true;
  try {
    await fn();
  } catch (err) {
    toast(err.message);
  }
});

function byStatus(status) {
  return state.books.filter((b) => b.status === status);
}

// The pile to choose from: books never passed over come first (newest first),
// then the ones you said "not now" to, longest ago first.
function pile() {
  return byStatus('tbr').sort((a, b) => {
    if (!a.skippedAt !== !b.skippedAt) return a.skippedAt ? 1 : -1;
    if (a.skippedAt) return a.skippedAt.localeCompare(b.skippedAt);
    return b.addedAt.localeCompare(a.addedAt) || b.id - a.id;
  });
}

function updateBook(updated) {
  const i = state.books.findIndex((b) => b.id === updated.id);
  if (i >= 0) state.books[i] = updated;
  else state.books.unshift(updated);
}

// ---------------------------------------------------------------------------
// Pieces
// ---------------------------------------------------------------------------

function cover(b, cls = '') {
  const img = b.coverUrl ? `<img src="${esc(b.coverUrl)}" alt="" loading="lazy" decoding="async">` : '';
  return `<div class="cover ${cls}" style="--cloth:${clothColor(b.title)}">
    <div class="cloth">
      <div class="top"><span class="rule"></span><span class="ctitle">${esc(b.title)}</span><span class="rule"></span></div>
      <span class="cauthor">${esc(b.author ?? '')}</span>
    </div>${img}
  </div>`;
}

function masthead(title, kicker = 'The Reading Room') {
  return `<header class="masthead">
    <div class="kicker">${esc(kicker)}</div>
    <h1>${esc(title)}</h1>
    <div class="double-rule" aria-hidden="true"></div>
  </header>`;
}

function row(b, actions = '', note = '') {
  return `<li class="row">
    ${cover(b, 'thumb')}
    <div class="row-text">
      <div class="row-title">${esc(b.title)}</div>
      ${b.author ? `<div class="row-author">${esc(b.author)}</div>` : ''}
      ${note ? `<div class="row-note">${note}</div>` : ''}
    </div>
    <div class="row-actions">${actions}</div>
  </li>`;
}

function screenshotButton(label = 'Add from a screenshot') {
  if (state.busy) {
    return `<button class="btn wide" disabled><span class="spinner" aria-hidden="true"></span> Reading your screenshot…</button>`;
  }
  return `<label class="btn wide file-btn">
    <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="2"/><circle cx="9" cy="10" r="2"/><path d="M21 16l-5-5-8 8"/></svg>
    ${esc(label)}<input type="file" accept="image/*" data-action="upload">
  </label>`;
}

// ---------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------

function viewChoose() {
  const books = pile();
  if (!books.length) {
    return `${masthead('What to read next')}
      <div class="empty">
        <p>Your pile is empty. Add a book, or share a screenshot from Instagram to this app.</p>
        <a class="btn primary" href="#add">Add a book</a>
      </div>`;
  }
  const b = books[0];
  const next = books[1];
  const upNext = byStatus('next')[0];

  const body = state.open
    ? jacket(b)
    : `<div class="deck">
        ${next ? cover(next, 'behind') : ''}
        <button type="button" class="top-card cover-btn" id="top-card" aria-label="Open ${esc(b.title)} to read the jacket">
          ${cover(b, 'top-card-cover')}
          <span class="swipe-hint left" aria-hidden="true">Not now</span>
          <span class="swipe-hint right" aria-hidden="true">Back</span>
        </button>
      </div>
      <div class="details">
        <div class="title">${esc(b.title)}</div>
        ${b.author ? `<div class="author">${esc(b.author)}</div>` : ''}
        <div class="meta">${esc(joinDots([`Added ${shortDate(b.addedAt)}`, b.pages && `${b.pages} pp`]))}</div>
      </div>`;

  return `${masthead('What to read next')}
    ${body}
    <div class="actions">
      <button type="button" class="btn primary" data-action="choose">Read next</button>
    </div>
    <p class="footnote">${upNext ? `Up next: <em>${esc(upNext.title)}</em>  ·  ` : ''}${books.length} on your pile</p>
    <div class="fleuron" aria-hidden="true">❦</div>`;
}

function jacket(b) {
  const long = (b.description ?? '').length > 520;
  return `<article class="jacket">
    <div class="jacket-head">
      <button type="button" class="mini" data-action="close" aria-label="Close the jacket and show the cover">${cover(b, 'mini-cover')}</button>
      <div>
        <div class="title">${esc(b.title)}</div>
        ${b.author ? `<div class="author">${esc(b.author)}</div>` : ''}
        <div class="meta">${esc(joinDots([b.year, b.pages && `${b.pages} pp`, hoursFor(b.pages)]))}</div>
      </div>
    </div>
    <div class="thin-double" aria-hidden="true"></div>
    ${b.description ? `<section>
      <div class="label">From the jacket</div>
      <p class="blurb ${long && !state.expanded ? 'clamped' : ''}">${esc(b.description)}</p>
      ${long ? `<button type="button" class="more" data-action="expand">${state.expanded ? 'Show less' : 'Read more'}</button>` : ''}
    </section>` : ''}
    ${b.firstSentence ? `<section>
      <div class="label">It begins</div>
      <p class="opening">“${esc(b.firstSentence.replace(/^["“]|["”]$/g, ''))}”</p>
    </section>` : ''}
    ${!b.description && !b.firstSentence ? `<p class="meta">No blurb found for this one yet.</p>` : ''}
    <div class="jacket-links">
      <span>
        ${b.previewUrl ? `<a href="${esc(b.previewUrl)}" target="_blank" rel="noopener">Read a preview</a>` : ''}
        ${b.previewUrl && b.sourceUrl ? '  ·  ' : ''}
        ${b.sourceUrl ? `<a href="${esc(b.sourceUrl)}" target="_blank" rel="noopener">See the post</a>` : ''}
      </span>
      <button type="button" class="link-btn" data-action="close">Back to cover</button>
    </div>
    <div class="jacket-tools">
      <button type="button" class="link-btn" data-action="skip">Pass for now</button>
      <span aria-hidden="true">·</span>
      <button type="button" class="link-btn" data-action="archive" data-id="${b.id}">Put away</button>
      <span aria-hidden="true">·</span>
      <button type="button" class="link-btn" data-action="remove" data-id="${b.id}">Delete</button>
    </div>
  </article>`;
}

function viewInbox() {
  const items = byStatus('inbox');
  const found = state.params.get('found');
  const error = state.params.get('error');
  let note = '';
  if (error) note = `<div class="note error" role="alert">${esc(error)}</div>`;
  else if (found === '0') note = `<div class="note">No books could be read from that screenshot. Try one where the cover or title is clearer, or add it by searching.</div>`;

  const list = items.length
    ? `<div class="section"><h2>Check these</h2><ul class="rows">
        ${items.map((b) => row(
          b,
          `<button class="btn small primary" data-action="keep" data-id="${b.id}">Keep</button>
           <button class="btn small" data-action="discard" data-id="${b.id}">Discard</button>`,
          esc(joinDots([b.year, `Added ${shortDate(b.addedAt)}`]))
        )).join('')}
      </ul></div>`
    : state.busy
      ? `<div class="empty"><p>The books in your screenshot will appear here in a moment.</p></div>`
      : `<div class="empty"><p>Nothing waiting. Share a screenshot from Instagram to The Reading Room, and the books in it will appear here for you to check.</p></div>`;

  return `${masthead('Just shared')}${note}${screenshotButton()}${list}`;
}

function viewAdd() {
  const src = state.params.get('src');
  const fromInstagram = src && /instagram\.com/i.test(src);
  const note = src
    ? `<div class="note">${fromInstagram ? 'Shared from Instagram.' : 'Shared link.'} Instagram doesn't pass on the caption, so type the book's title below. The post will be saved with it. <a href="${esc(src)}" target="_blank" rel="noopener">Open the post</a></div>`
    : '';
  return `${masthead('Add a book')}
    ${note}
    <div class="search" role="search">
      <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="6"/><path d="M20 20l-4.5-4.5"/></svg>
      <input id="q" type="search" placeholder="Title or author" autocomplete="off" enterkeyhint="search" aria-label="Search for a book by title or author" value="${esc(state.query)}">
    </div>
    <div class="section" id="results">${resultsHtml()}</div>
    ${src ? '' : `<div class="or">or</div>${screenshotButton()}`}`;
}

function resultsHtml() {
  if (state.searching && !state.results.length) return `<p class="footnote">Searching…</p>`;
  if (!state.query || state.query.length < 2) return '';
  if (!state.results.length) return `<p class="footnote">Nothing found for “${esc(state.query)}”.</p>`;
  return `<ul class="rows">${state.results.map((r, i) => {
    const onList = state.books.some((b) => b.title.toLowerCase() === r.title.toLowerCase() && !['read', 'archived'].includes(b.status));
    return row(
      r,
      onList
        ? `<button class="btn small" disabled>On your list</button>`
        : `<button class="btn small primary" data-action="add" data-i="${i}">Add to pile</button>`,
      esc(joinDots([r.year, r.pages && `${r.pages} pp`]))
    );
  }).join('')}</ul>`;
}

function viewShelf() {
  const next = byStatus('next');
  const tbr = pile();
  const read = byStatus('read').sort((a, b) => (b.finishedAt ?? '').localeCompare(a.finishedAt ?? ''));
  const away = byStatus('archived');
  if (!next.length && !tbr.length && !read.length && !away.length) {
    return `${masthead('Your shelf')}<div class="empty"><p>No books yet.</p><a class="btn primary" href="#add">Add a book</a></div>${accountFooter()}`;
  }
  const section = (title, books, actions, note) =>
    books.length
      ? `<div class="section"><h2>${title}</h2><ul class="rows">${books.map((b) => row(b, actions(b), note(b))).join('')}</ul></div>`
      : '';
  return `${masthead('Your shelf')}
    ${section('Up next', next,
      (b) => `<button class="btn small primary" data-action="finish" data-id="${b.id}">Finished it</button>
              <button class="btn small" data-action="unpick" data-id="${b.id}">Back to pile</button>`,
      (b) => esc(joinDots([b.pages && `${b.pages} pp`, hoursFor(b.pages)])))}
    ${section('On the pile', tbr,
      (b) => `<button class="btn small" data-action="archive" data-id="${b.id}">Put away</button>
              <button class="btn small" data-action="remove" data-id="${b.id}">Delete</button>`,
      (b) => esc(joinDots([`Added ${shortDate(b.addedAt)}`])))}
    ${section('Read', read,
      (b) => `<button class="btn small" data-action="remove" data-id="${b.id}">Delete</button>`,
      (b) => esc(b.finishedAt ? `Finished ${shortDate(b.finishedAt)}` : ''))}
    ${section('Put away', away,
      (b) => `<button class="btn small" data-action="unpick" data-id="${b.id}">Back to pile</button>
              <button class="btn small" data-action="remove" data-id="${b.id}">Delete</button>`,
      () => 'Kept, but off your pile')}
    ${accountFooter()}`;
}

function accountFooter() {
  if (!state.me) return '';
  return `<div class="account">
    <div class="double-rule" aria-hidden="true"></div>
    <p class="footnote">Signed in as <strong>${esc(state.me.name)}</strong></p>
    <div class="account-links">
      <a href="#account">Account</a><span aria-hidden="true">·</span>
      ${state.me.isAdmin ? `<a href="#people">People</a><span aria-hidden="true">·</span>` : ''}
      <button type="button" class="link-btn" data-action="signout">Sign out</button>
    </div>
  </div>`;
}

function viewSignIn() {
  return `${masthead('Welcome back')}
    <form class="signin" data-form="signin">
      <label for="name" class="label">Your name</label>
      <input id="name" name="name" type="text" autocomplete="username" autocapitalize="words" required>
      <label for="pw" class="label">Password</label>
      <input id="pw" name="password" type="password" autocomplete="current-password" required>
      ${state.signInError ? `<div class="note error" role="alert">${esc(state.signInError)}</div>` : ''}
      <button class="btn primary wide" type="submit" ${state.signingIn ? 'disabled' : ''}>${state.signingIn ? 'Signing in…' : 'Sign in'}</button>
      <p class="footnote">You'll stay signed in on this device for a year.<br>New here? Ask whoever runs the app for an invite link.</p>
    </form>`;
}

async function signIn(name, password) {
  state.signingIn = true;
  state.signInError = null;
  render();
  try {
    const { user } = await api('/api/login', { method: 'POST', body: { name, password } });
    signedIn(user);
  } catch (err) {
    state.signingIn = false;
    state.signInError = err.message;
    render();
  }
}

function signedIn(user) {
  state.me = user;
  state.needSignIn = false;
  state.signingIn = false;
  state.join = null;
  if (['#signin', ''].includes(location.hash) || location.hash.startsWith('#join')) location.hash = '#choose';
  else route();
  load();
}

// Joining from an invite link, or choosing a new password from a reset link.
async function loadInvite(code) {
  state.join = { code, loading: true };
  render();
  try {
    const info = await api(`/api/invites/${encodeURIComponent(code)}`);
    state.join = { code, ...info, loading: false };
  } catch (err) {
    state.join = { code, loading: false, valid: false, error: err.message };
  }
  render();
}

function viewJoin() {
  const j = state.join;
  if (!j || j.loading) return `${masthead('One moment')}<p class="loading">Checking your link…</p>`;
  if (!j.valid) {
    return `${masthead('Link expired')}
      <div class="note">This link has expired or has already been used. Ask whoever sent it for a new one.</div>
      <a class="btn wide" href="#signin">I already have an account</a>`;
  }
  const title = j.reset ? 'New password' : 'Join the Reading Room';
  const intro = j.reset
    ? `<p class="footnote">Choose a new password for <strong>${esc(j.name)}</strong>.</p>`
    : `<p class="footnote">You've been invited. Your books are private to you.</p>`;
  return `${masthead(title, j.reset ? 'The Reading Room' : "You're invited")}
    ${intro}
    <form class="signin" data-form="join">
      ${j.reset ? '' : `<label for="jname" class="label">Your name</label>
      <input id="jname" name="name" type="text" autocomplete="username" autocapitalize="words" maxlength="40" required>`}
      <label for="jpw" class="label">Password (at least 8 characters)</label>
      <input id="jpw" name="password" type="password" autocomplete="new-password" minlength="8" required>
      <label for="jpw2" class="label">Password again</label>
      <input id="jpw2" name="password2" type="password" autocomplete="new-password" minlength="8" required>
      ${j.error ? `<div class="note error" role="alert">${esc(j.error)}</div>` : ''}
      <button class="btn primary wide" type="submit" ${j.busy ? 'disabled' : ''}>${j.busy ? 'One moment…' : j.reset ? 'Save password' : 'Join'}</button>
    </form>`;
}

async function join(form) {
  const data = new FormData(form);
  const j = state.join;
  if (data.get('password') !== data.get('password2')) {
    j.error = "The two passwords don't match.";
    render();
    return;
  }
  j.busy = true;
  j.error = null;
  render();
  try {
    const { user } = await api('/api/join', { method: 'POST', body: { code: j.code, name: data.get('name'), password: data.get('password') } });
    toast(j.reset ? 'Password changed' : `Welcome, ${user.name}`);
    signedIn(user);
  } catch (err) {
    j.busy = false;
    j.error = err.message;
    render();
  }
}

function viewAccount() {
  const a = state.account ?? {};
  return `${masthead('Your account')}
    <p class="footnote">Signed in as <strong>${esc(state.me?.name ?? '')}</strong></p>

    <div class="section"><h2>Change password</h2>
      <form class="signin" data-form="password">
        <label for="cur" class="label">Current password</label>
        <input id="cur" name="current" type="password" autocomplete="current-password" required>
        <label for="npw" class="label">New password (at least 8 characters)</label>
        <input id="npw" name="password" type="password" autocomplete="new-password" minlength="8" required>
        <label for="npw2" class="label">New password again</label>
        <input id="npw2" name="password2" type="password" autocomplete="new-password" minlength="8" required>
        ${a.pwError ? `<div class="note error" role="alert">${esc(a.pwError)}</div>` : ''}
        <button class="btn primary wide" type="submit" ${a.busy ? 'disabled' : ''}>Change password</button>
        <p class="footnote">Your other devices will be signed out.</p>
      </form>
    </div>

    <div class="section"><h2>Devices</h2>
      <p class="footnote left">Signed in somewhere you shouldn't be, or lost a phone? This signs you out on every device, this one included.</p>
      <button class="btn wide" data-action="signouteverywhere">Sign out on all devices</button>
    </div>

    <div class="section"><h2>Delete account</h2>
      <form class="signin" data-form="deleteaccount">
        <p class="footnote left">Deletes your account and every book on it, for good.${state.me?.isAdmin ? ' As the admin, remove everyone else on the People page first.' : ''}</p>
        <label for="dpw" class="label">Your password, to confirm</label>
        <input id="dpw" name="password" type="password" autocomplete="current-password" required>
        ${a.delError ? `<div class="note error" role="alert">${esc(a.delError)}</div>` : ''}
        <button class="btn wide danger" type="submit">Delete my account</button>
      </form>
    </div>
    <a class="link-btn" href="#shelf">Back to your shelf</a>`;
}

function signedOutHere(message) {
  state.me = null;
  state.books = [];
  state.loaded = false;
  state.people = null;
  state.account = null;
  passed.length = 0;
  state.needSignIn = true;
  location.hash = '#signin';
  render();
  if (message) toast(message);
}

async function changePassword(form) {
  const data = new FormData(form);
  state.account = { busy: false };
  if (data.get('password') !== data.get('password2')) {
    state.account.pwError = "The two new passwords don't match.";
    return render();
  }
  state.account.busy = true;
  render();
  try {
    await api('/api/account/password', { method: 'POST', body: { current: data.get('current'), password: data.get('password') } });
    state.account = {};
    render();
    toast('Password changed. Your other devices are signed out.');
  } catch (err) {
    state.account = { pwError: err.message };
    render();
  }
}

async function deleteAccount(form) {
  const password = new FormData(form).get('password');
  if (!confirm("Delete your account and all your books for good? This can't be undone.")) return;
  try {
    await api('/api/account', { method: 'DELETE', body: { password } });
    signedOutHere('Your account has been deleted');
  } catch (err) {
    state.account = { delError: err.message };
    render();
  }
}

async function loadPeople() {
  try {
    const { users } = await api('/api/users');
    state.people = users;
  } catch (err) {
    state.people = [];
    toast(err.message);
  }
  if (state.view === 'people') render();
}

function viewPeople() {
  if (!state.me?.isAdmin) return `${masthead('People')}<div class="note">Only the admin can manage people.</div>`;
  const link = state.inviteLink;
  const linkBox = link
    ? `<div class="note invite">
        <p>${link.forName ? `Send this to <strong>${esc(link.forName)}</strong> so they can choose a new password.` : 'Send this link to your friend.'}
        It works once, until ${esc(shortDate(link.expiresAt))}.</p>
        <input class="link-field" type="text" readonly value="${esc(link.url)}" aria-label="Link to send">
        <div class="row-actions-inline">
          ${navigator.share ? `<button class="btn small primary" data-action="sharelink">Share…</button>` : ''}
          <button class="btn small" data-action="copylink">Copy link</button>
        </div>
      </div>`
    : '';
  const people = state.people;
  const list = !people
    ? `<p class="loading">Loading…</p>`
    : `<ul class="rows">${people.map((u) => `<li class="row person">
        <div class="avatar" aria-hidden="true">${esc(u.name.slice(0, 1).toUpperCase())}</div>
        <div class="row-text">
          <div class="row-title">${esc(u.name)}${u.id === state.me.id ? ' <span class="you">(you)</span>' : ''}</div>
          <div class="row-note">${esc(joinDots([u.isAdmin && 'Admin', `Joined ${shortDate(u.joinedAt)}`, `${u.books} book${u.books === 1 ? '' : 's'}`]))}</div>
        </div>
        ${u.id === state.me.id ? '' : `<div class="row-actions">
          <button class="btn small" data-action="resetlink" data-id="${u.id}">Password reset link</button>
          <button class="btn small" data-action="removeperson" data-id="${u.id}">Remove</button>
        </div>`}
      </li>`).join('')}</ul>`;
  return `${masthead('People')}
    <button class="btn primary wide" data-action="invite">Invite a friend</button>
    ${linkBox}
    <div class="section"><h2>Using the app</h2>${list}</div>
    <div class="section"><h2>If something looks wrong</h2>
      <p class="footnote left">Signs out every person on every device, you included, and cancels any invite or reset links not yet used. Everyone keeps their books and password.</p>
      <button class="btn wide danger" data-action="signouteveryone">Sign everyone out</button>
    </div>
    <a class="link-btn" href="#shelf">Back to your shelf</a>`;
}

// ---------------------------------------------------------------------------
// Rendering and routing
// ---------------------------------------------------------------------------

function render() {
  const inboxCount = byStatus('inbox').length;
  const badge = document.querySelector('.tabs .badge');
  badge.hidden = inboxCount === 0;
  badge.textContent = inboxCount;
  document.querySelectorAll('.tabs a').forEach((a) => {
    if (a.dataset.tab === state.view) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  });

  const outside = state.view === 'join' || state.needSignIn;
  document.querySelector('.tabs').hidden = outside;
  if (state.view === 'join') {
    app.innerHTML = viewJoin();
    return;
  }
  if (state.needSignIn) {
    app.innerHTML = viewSignIn();
    document.getElementById('name')?.focus({ preventScroll: true });
    return;
  }

  if (state.loadError) {
    app.innerHTML = `${masthead('The Reading Room', 'Something is wrong')}<div class="note error" role="alert">${esc(state.loadError)}</div>
      <button class="btn wide" data-action="reload">Try again</button>`;
    return;
  }
  if (!state.loaded) return;

  const views = { choose: viewChoose, inbox: viewInbox, add: viewAdd, shelf: viewShelf, people: viewPeople, account: viewAccount };
  app.innerHTML = (views[state.view] ?? viewChoose)();
  if (state.view === 'choose' && !state.open) attachSwipe();
}

function route() {
  const [name, query] = location.hash.replace(/^#/, '').split('?');
  const view = ['choose', 'inbox', 'add', 'shelf', 'people', 'join', 'account'].includes(name) ? name : 'choose';
  if (view !== state.view) {
    state.open = false;
    state.expanded = false;
  }
  state.view = view;
  state.params = new URLSearchParams(query ?? '');
  if (view === 'inbox' && state.params.get('job')) watchJob(Number(state.params.get('job')));
  if (view === 'join' && state.params.get('code') && state.join?.code !== state.params.get('code')) loadInvite(state.params.get('code'));
  if (view === 'account') state.account = null;
  if (view === 'people') {
    state.inviteLink = null;
    loadPeople();
  }
  if (view === 'add' && state.params.get('q') && !state.query) {
    state.query = state.params.get('q');
    runSearch();
  }
  render();
  window.scrollTo(0, 0);
  if (view === 'add') document.getElementById('q')?.focus({ preventScroll: true });
}

let coverRetries = 0;
async function load() {
  try {
    const [{ user }, { books }] = await Promise.all([api('/api/me'), api('/api/books')]);
    state.me = user;
    state.books = books;
    state.loaded = true;
    state.loadError = null;
    // The server looks for missing covers after answering; check back for them shortly.
    if (books.some((b) => !b.coverUrl) && coverRetries < 2) {
      coverRetries += 1;
      setTimeout(refreshQuietly, 8000);
    }
  } catch (err) {
    state.loadError = err.message;
  }
  render();
}

// Reload the list without disturbing whatever is on screen unless covers actually changed.
async function refreshQuietly() {
  try {
    const { books } = await api('/api/books');
    const changed = books.some((b) => b.coverUrl && !state.books.find((x) => x.id === b.id)?.coverUrl);
    if (!changed) return;
    for (const b of books) {
      const mine = state.books.find((x) => x.id === b.id);
      if (mine && !mine.coverUrl && b.coverUrl) mine.coverUrl = b.coverUrl;
    }
    if (state.view !== 'add') render();
  } catch {
    // Not worth bothering anyone about.
  }
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

async function patch(id, body) {
  const { book } = await api(`/api/books/${id}`, { method: 'PATCH', body });
  updateBook(book);
  return book;
}

// Books passed over in this visit, most recent last, so swiping right can bring them back.
const passed = [];

const actions = {
  async skip() {
    const b = pile()[0];
    if (!b) return;
    state.open = false;
    state.expanded = false;
    passed.push({ id: b.id, prev: b.skippedAt ?? null });
    b.skippedAt = new Date().toISOString(); // move it to the back straight away
    render();
    await patch(b.id, { skip: true });
  },
  // Bring back the book passed over most recently, putting it where it was in the pile.
  async back() {
    let entry;
    let b;
    while ((entry = passed.pop())) {
      b = state.books.find((x) => x.id === entry.id && x.status === 'tbr');
      if (b) break;
    }
    if (!b) {
      toast("You're at the first book");
      return false;
    }
    state.open = false;
    state.expanded = false;
    b.skippedAt = entry.prev;
    render();
    await patch(b.id, { skippedAt: entry.prev });
    return true;
  },
  async choose() {
    const b = pile()[0];
    if (!b) return;
    state.open = false;
    state.expanded = false;
    b.status = 'next';
    render();
    await patch(b.id, { status: 'next' });
    toast(`Up next: ${b.title}`);
  },
  close() {
    state.open = false;
    state.expanded = false;
    render();
  },
  expand() {
    state.expanded = !state.expanded;
    render();
  },
  async keep(id) {
    await patch(id, { status: 'tbr' });
    render();
  },
  async discard(id) {
    const b = state.books.find((x) => x.id === id);
    await api(`/api/books/${id}`, { method: 'DELETE' });
    state.books = state.books.filter((x) => x.id !== id);
    render();
    if (b) toast(`Discarded ${b.title}`);
  },
  async add(_, el) {
    const r = state.results[Number(el.dataset.i)];
    if (!r) return;
    el.disabled = true;
    el.textContent = 'Adding…';
    const src = state.params.get('src');
    const { book, duplicate } = await api('/api/books', {
      method: 'POST',
      body: {
        ...r,
        source: src ? (/instagram\.com/i.test(src) ? 'instagram' : 'link') : 'search',
        sourceUrl: src ?? undefined,
      },
    });
    updateBook(book);
    toast(duplicate ? `${book.title} is already on your list` : `Added ${book.title}`);
    if (src) {
      state.query = '';
      state.results = [];
      location.hash = '#choose';
    } else {
      document.getElementById('results').innerHTML = resultsHtml();
    }
  },
  async finish(id) {
    const b = await patch(id, { status: 'read' });
    render();
    toast(`Finished ${b.title}`);
  },
  async unpick(id) {
    await patch(id, { status: 'tbr' });
    render();
  },
  async remove(id) {
    const b = state.books.find((x) => x.id === id);
    if (!b || !confirm(`Delete ${b.title} for good?\n\nThis can't be undone. To keep it but take it off your pile, use Put away instead.`)) return;
    await api(`/api/books/${id}`, { method: 'DELETE' });
    state.books = state.books.filter((x) => x.id !== id);
    state.open = false;
    render();
    toast(`Deleted ${b.title}`);
  },
  async archive(id) {
    const before = state.books.find((x) => x.id === id);
    if (!before) return;
    const previous = before.status;
    const b = await patch(id, { status: 'archived' });
    state.open = false;
    state.expanded = false;
    render();
    toast(`Put away ${b.title}`, {
      label: 'Undo',
      fn: async () => {
        await patch(id, { status: previous });
        render();
      },
    });
  },
  reload() {
    state.loadError = null;
    load();
  },
  async signout() {
    await api('/api/logout', { method: 'POST' });
    signedOutHere();
  },
  async signouteverywhere() {
    if (!confirm('Sign out on every device, including this one?')) return;
    await api('/api/account/signout-everywhere', { method: 'POST' });
    signedOutHere('Signed out on all devices');
  },
  async signouteveryone() {
    if (!confirm('Sign out every person on every device, including you? Unused invite and reset links will stop working too.')) return;
    await api('/api/admin/signout-everyone', { method: 'POST' });
    signedOutHere('Everyone has been signed out');
  },
  async invite(_, el) {
    el.disabled = true;
    state.inviteLink = await api('/api/invites', { method: 'POST', body: {} });
    render();
  },
  async resetlink(id) {
    state.inviteLink = await api('/api/invites', { method: 'POST', body: { userId: id } });
    render();
    window.scrollTo({ top: 0, behavior: reduceMotion.matches ? 'auto' : 'smooth' });
  },
  async removeperson(id) {
    const u = state.people?.find((x) => x.id === id);
    if (!u || !confirm(`Remove ${u.name}?\n\nTheir account and all ${u.books} of their books will be deleted. This can't be undone.`)) return;
    await api(`/api/users/${id}`, { method: 'DELETE' });
    state.people = state.people.filter((x) => x.id !== id);
    render();
    toast(`Removed ${u.name}`);
  },
  async sharelink() {
    const link = state.inviteLink;
    if (!link) return;
    try {
      await navigator.share({
        title: 'The Reading Room',
        text: link.forName ? 'Use this link to choose a new password for The Reading Room:' : "Here's your invite to The Reading Room:",
        url: link.url,
      });
    } catch {
      // Closing the share sheet is fine.
    }
  },
  async copylink() {
    const link = state.inviteLink;
    if (!link) return;
    try {
      await navigator.clipboard.writeText(link.url);
      toast('Link copied');
    } catch {
      document.querySelector('.link-field')?.select();
      toast('Select the link and copy it');
    }
  },
};

async function upload(file) {
  if (!file) return;
  state.busy = true;
  render();
  try {
    const form = new FormData();
    form.append('image', file);
    const { job } = await api('/api/identify', { method: 'POST', body: form });
    location.hash = `#inbox?job=${job}`;
  } catch (err) {
    state.busy = false;
    render();
    toast(err.message);
  }
}

// A screenshot is read in the background; check on it every couple of seconds.
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function watchJob(id) {
  if (state.watching === id) return;
  state.watching = id;
  state.busy = true;
  render();
  let result = null;
  for (let i = 0; i < 60 && state.watching === id; i++) {
    await sleep(2000);
    try {
      result = await api(`/api/jobs/${id}`);
    } catch {
      continue; // a blip in the connection; keep checking
    }
    if (result.status !== 'working') break;
  }
  if (state.watching !== id) return;
  state.watching = null;
  state.busy = false;
  if (result?.status === 'done') {
    await load();
    history.replaceState(null, '', `#inbox?found=${result.found}`);
    state.params = new URLSearchParams({ found: String(result.found) });
    const n = result.found;
    const dupes = result.duplicates ?? 0;
    toast(n ? `Found ${n} book${n === 1 ? '' : 's'}${dupes ? ` (${dupes} already on your list)` : ''}` : 'No books found in that one');
  } else {
    const error = result?.error || 'Reading that screenshot took too long. Try again.';
    history.replaceState(null, '', `#inbox?error=${encodeURIComponent(error)}`);
    state.params = new URLSearchParams({ error });
  }
  render();
}

// ---------------------------------------------------------------------------
// Search (as you type)
// ---------------------------------------------------------------------------

let searchTimer;
let searchSeq = 0;
function runSearch() {
  clearTimeout(searchTimer);
  const q = state.query.trim();
  if (q.length < 2) {
    state.results = [];
    state.searching = false;
    const el = document.getElementById('results');
    if (el) el.innerHTML = resultsHtml();
    return;
  }
  state.searching = true;
  searchTimer = setTimeout(async () => {
    const seq = ++searchSeq;
    try {
      const { results } = await api(`/api/search?q=${encodeURIComponent(q)}`);
      if (seq !== searchSeq) return;
      state.results = results;
    } catch (err) {
      if (seq !== searchSeq) return;
      state.results = [];
      toast(err.message);
    }
    state.searching = false;
    const el = document.getElementById('results');
    if (el) el.innerHTML = resultsHtml();
  }, 350);
}

// ---------------------------------------------------------------------------
// Swiping the top card
// ---------------------------------------------------------------------------

let suppressClick = false;

function attachSwipe() {
  const card = document.getElementById('top-card');
  if (!card) return;
  const hintL = card.querySelector('.swipe-hint.left');
  const hintR = card.querySelector('.swipe-hint.right');
  let startX = 0;
  let startY = 0;
  let dx = 0;
  let active = false;
  let moved = false;

  card.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    active = true;
    moved = false;
    startX = e.clientX;
    startY = e.clientY;
    dx = 0;
    card.classList.remove('settle');
  });

  card.addEventListener('pointermove', (e) => {
    if (!active) return;
    dx = e.clientX - startX;
    const dy = e.clientY - startY;
    if (!moved && Math.abs(dx) > 8 && Math.abs(dx) > Math.abs(dy)) {
      moved = true;
      card.setPointerCapture(e.pointerId);
      card.classList.add('dragging');
    }
    if (!moved) return;
    card.style.transform = `translateX(${dx}px) rotate(${dx / 18}deg)`;
    hintL.style.opacity = Math.min(1, Math.max(0, -dx / 110));
    hintR.style.opacity = Math.min(1, Math.max(0, dx / 110));
  });

  const end = () => {
    if (!active) return;
    active = false;
    card.classList.remove('dragging');
    if (!moved) return;
    suppressClick = true;
    const canGoBack = passed.some((p) => state.books.find((x) => x.id === p.id && x.status === 'tbr'));
    if (dx > 110 && !canGoBack) {
      toast("You're at the first book");
    }
    if (dx < -110 || (dx > 110 && canGoBack)) {
      const dir = dx > 0 ? 1 : -1;
      const go = () => (dir > 0 ? actions.back() : actions.skip()).catch((err) => toast(err.message));
      if (reduceMotion.matches) return go();
      card.classList.add('leave');
      card.style.transform = `translateX(${dir * 480}px) rotate(${dir * 24}deg)`;
      setTimeout(go, 260);
    } else {
      card.classList.add('settle');
      card.style.transform = '';
      hintL.style.opacity = 0;
      hintR.style.opacity = 0;
    }
  };
  card.addEventListener('pointerup', end);
  card.addEventListener('pointercancel', end);

  card.addEventListener('click', () => {
    if (suppressClick) {
      suppressClick = false;
      return;
    }
    state.open = true;
    render();
  });
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

app.addEventListener('click', async (e) => {
  const el = e.target.closest('[data-action]');
  if (!el || el.tagName === 'INPUT') return;
  const fn = actions[el.dataset.action];
  if (!fn) return;
  e.preventDefault();
  try {
    await fn(el.dataset.id ? Number(el.dataset.id) : undefined, el);
  } catch (err) {
    toast(err.message);
    load();
  }
});

app.addEventListener('submit', (e) => {
  if (e.target.dataset.form === 'signin') {
    e.preventDefault();
    const data = new FormData(e.target);
    signIn(String(data.get('name')).trim(), data.get('password'));
  }
  if (e.target.dataset.form === 'join') {
    e.preventDefault();
    join(e.target);
  }
  if (e.target.dataset.form === 'password') {
    e.preventDefault();
    changePassword(e.target);
  }
  if (e.target.dataset.form === 'deleteaccount') {
    e.preventDefault();
    deleteAccount(e.target);
  }
});

app.addEventListener('change', (e) => {
  if (e.target.matches('[data-action="upload"]')) upload(e.target.files?.[0]);
});

app.addEventListener('input', (e) => {
  if (e.target.id === 'q') {
    state.query = e.target.value;
    runSearch();
  }
});

// A cover that fails to load leaves the cloth cover underneath showing.
document.addEventListener('error', (e) => {
  if (e.target.tagName === 'IMG' && e.target.closest('.cover')) e.target.remove();
}, true);

document.addEventListener('keydown', (e) => {
  if (state.view !== 'choose' || e.target.matches('input, textarea')) return;
  if (e.key === 'ArrowLeft') actions.skip().catch((err) => toast(err.message));
  if (e.key === 'ArrowRight') actions.back().catch((err) => toast(err.message));
  if (e.key === 'Escape' && state.open) actions.close();
});

window.addEventListener('hashchange', route);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && state.loaded) load();
});

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').catch(() => {});
}

route();
load();
