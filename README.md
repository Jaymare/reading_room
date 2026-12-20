# The Reading Room

A small app for saving books you see on Instagram and choosing what to read next. One copy can be shared with friends: everyone has their own account and their own private list.

- **Share a screenshot** of an Instagram post to the app from your Android share sheet. Gemini reads the covers and captions and finds every book in it. Each book lands in **Shared** for you to keep or discard.
- **Share a post's link** and the app opens **Add** with the link saved, so you can type the title.
- **Search** by title or author to add a book by hand.
- **Choose** shows your pile one cover at a time. Tap **Read next** to pick it. Swipe left to pass and send it to the back; swipe right to bring back the book you just passed. Tap the cover to open the jacket: blurb, opening line and a preview link when there is one.
- **Shelf** lists what's up next, what's on the pile, what you've read and what you've put away. **Put away** takes a book off the pile but keeps it (with Undo); **Delete** removes it for good. Both are also at the bottom of the opened jacket.
- **People** (for the admin, linked from the bottom of the Shelf) is where you invite friends, send someone a password-reset link, or remove someone.

It's one Cloudflare Worker. `public/` is the app (plain HTML, CSS and JavaScript, no build step). `src/index.js` is the small server: it stores books in a Cloudflare D1 database, looks books up in Open Library and Google Books, and sends screenshots to Gemini. Book data comes from Open Library (search, covers, first lines) and Google Books (blurbs, previews); neither needs a key.

## Setting it up

You need a free Cloudflare account and a free Gemini API key. It takes about 15 minutes.

### 1. Create the database

1. In the Cloudflare dashboard, go to **Storage & databases → D1 SQL database** and select **Create database**.
2. Name it `reading-room` and create it.
3. Copy its **Database ID** and paste it into `wrangler.jsonc` in place of `REPLACE_WITH_YOUR_D1_DATABASE_ID`. Commit that change. (The ID isn't secret.)

The app creates its table itself the first time it runs.

### 2. Deploy from GitHub

1. Go to **Workers & Pages → Create → Import a repository**, connect GitHub and pick `reading_room`.
2. Leave the build command empty. The deploy command is `npx wrangler deploy`.
3. Deploy. Every push to `main` will redeploy from now on.

### 3. Add your Gemini key

1. Get a key at [aistudio.google.com](https://aistudio.google.com) (**Get API key**).
2. In Cloudflare, open the `reading-room` Worker → **Settings → Variables and Secrets → Add**.
3. Type **Secret**, name `GEMINI_API_KEY`, value your key. Save.

To use a different Gemini model, change `GEMINI_MODEL` in `wrangler.jsonc`.

**Recommended: a Google Books key, for covers and blurbs.** Without a key, Google Books shares one quota between every app on the internet that calls it without a key, and it's usually used up, so many books come back without a cover or blurb. A free key of your own fixes that:

1. In [console.cloud.google.com](https://console.cloud.google.com), pick the same project as your Gemini key.
2. **APIs & Services → Library**, search for **Books API**, and select **Enable**.
3. **APIs & Services → Credentials → Create credentials → API key**. Under the key's restrictions you can limit it to the Books API.
4. Add it in Cloudflare as a **Secret** named `GOOGLE_BOOKS_KEY`.

Books already saved without a cover are looked up again automatically in the background, a few each time the app opens.

### 4. Set the app password and make yourself the admin (important)

Until `APP_PASSWORD` is set, the app's server refuses every request.

1. In the Worker → **Settings → Variables and Secrets → Add**.
2. Type **Secret**, name `APP_PASSWORD`, value a long password (a short phrase is good). Save.
3. Open the app and sign in with **your name** and that password. The first person to do this becomes the admin, and any books saved before accounts existed become theirs. From then on, that name and password are your own sign-in.

`APP_PASSWORD` also signs everyone's sign-in cookies, so changing it signs every device out. Nobody else ever needs to know it.

### Inviting friends

1. On the **Shelf**, scroll to the bottom and tap **People**, then **Invite a friend**.
2. Share or copy the link and send it to them. Each link works once and lasts a week.
3. They open it in Chrome on their phone, choose a name and password, and they're in, with their own empty pile. They can install it and share screenshots to it just like you.

If a friend forgets their password, tap **Password reset link** next to their name and send them that link instead. **Remove** deletes their account and all their books.

Everyone's screenshots are read with your Gemini key, so each person can have up to 25 read a day. To change that, add a variable named `DAILY_SCREENSHOT_LIMIT` in the Worker's settings.

### 5. Install it on your phone

1. Open your `reading-room.<your-subdomain>.workers.dev` address in Chrome on Android and sign in with your name and password.
2. Chrome menu → **Add to Home screen** → **Install**.
3. Now **The Reading Room** appears in the share sheet. In Instagram, take a screenshot, tap **Share** on the preview and choose it.

## Security

**What the app can reach.** The running app can only use its own database, its own files and the secrets you gave it. It holds no Cloudflare or GitHub login or token, so nobody using the app (or anyone who got into someone's account) can reach your Cloudflare or GitHub accounts through it.

**What protects people's accounts**

- **Keys stay on the server.** `GEMINI_API_KEY`, `GOOGLE_BOOKS_KEY` and `APP_PASSWORD` are Cloudflare secrets: never in this repository, never sent to a phone or browser, and Cloudflare won't show them again once saved.
- **Passwords** are stored only as salted PBKDF2 hashes.
- **Guessing is limited** per device's internet address (10 tries at a name, 30 in all, per 15 minutes), so someone guessing gets locked out without locking anyone else out. Those addresses are stored scrambled and deleted after a day.
- **Sign-ins** last 90 days and renew weekly while the app is used. Cookies are signed with a random secret the app makes for itself, so a cookie can't be used to work out any password.
- **Account page** (Shelf → Account): change your password (signs out your other devices), sign out on all devices, or delete your account and all its books.
- **People page** (admin): remove someone (deletes their account and books at once), or **Sign everyone out**, which also cancels unused invite and reset links.
- **Private lists:** every request only reads or changes the signed-in person's own books.
- **Invite and reset links** are long random codes that work once and expire after a week.
- **The app's pages** are sent with a strict Content Security Policy and can't be embedded in other sites.
- **The local testing shortcut** (`ALLOW_NO_ACCESS`) only works on `localhost`, so setting it on the live app by mistake does nothing.
- `APP_PASSWORD` is only used to set up the first admin. Once you've signed in, change your own password on the Account page and delete the `APP_PASSWORD` secret.

**What protects the app: your own accounts.** Whoever can change the code on GitHub or the settings in Cloudflare controls the app and everything in it, so these matter most:

- **Cloudflare:** turn on two-factor sign-in (an authenticator app or security key). Under **Manage account → Members**, check you're the only member. Under **My Profile → API Tokens**, delete any tokens you don't use; this app doesn't need any.
- **GitHub:** turn on two-factor sign-in. In the repository's **Settings → Collaborators**, make sure no one else has write access. Under your account's **Settings → Applications → Installed GitHub Apps**, limit Cloudflare's and Claude's apps to just this repository, and remove Claude's when you no longer want changes made for you. The repository is public, so strangers can suggest changes (pull requests). Those never go live unless you merge them, so don't merge any you don't understand.
- **Google:** turn on two-factor sign-in. In Google Cloud → **Credentials**, restrict the Gemini key to the **Generative Language API** and the Books key to the **Books API**. Keep billing switched off on that project, so a leaked key can't cost money.

**Being upfront with friends:** as the host, you could see everyone's lists in the Cloudflare D1 console. The app never shows them to you, but it's fair to tell people. Gemini's free tier may use the screenshots sent to it to improve Google's products.

## Running it on your computer

```sh
npm install
cp .dev.vars.example .dev.vars   # then put your Gemini key and an app password in .dev.vars
npm run dev
```

Open http://localhost:8787 and sign in with any name and the `APP_PASSWORD` from `.dev.vars`. Locally the database is a file under `.wrangler/`, separate from the live one.

## Notes

- **Instagram links:** Instagram doesn't let other apps read a post's caption, so a shared link alone can't be turned into a book. Screenshots work much better.
- **Don't want one?** In **Shared**, tap **Discard** to drop it. If a book was matched to the wrong edition, discard it and add the right one from **Add**.
- **Blurbs and opening lines** come from Google Books and Open Library and are missing for some books. The jacket hides whatever isn't there.
- **Updating the app on your phone:** after changing files in `public/`, bump `VERSION` in `public/sw.js` so phones pick up the new files.
