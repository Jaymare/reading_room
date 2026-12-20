# The Reading Room

A small personal app for saving books you see on Instagram and choosing what to read next.

- **Share a screenshot** of an Instagram post to the app from your Android share sheet. Gemini reads the covers and captions and finds every book in it. Each book lands in **Shared** for you to keep or discard.
- **Share a post's link** and the app opens **Add** with the link saved, so you can type the title.
- **Search** by title or author to add a book by hand.
- **Choose** shows your pile one cover at a time. Tap **Read next** to pick it. Swipe left to pass and send it to the back; swipe right to bring back the book you just passed. Tap the cover to open the jacket: blurb, opening line and a preview link when there is one.
- **Shelf** lists what's up next, what's on the pile, what you've read and what you've put away. **Put away** takes a book off the pile but keeps it (with Undo); **Delete** removes it for good. Both are also at the bottom of the opened jacket.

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

### 4. Set your password (important)

Until a password is set, the app's server refuses every request, so nobody else can use your list or your Gemini key.

1. In the Worker → **Settings → Variables and Secrets → Add**.
2. Type **Secret**, name `APP_PASSWORD`, value a password of your choice. Make it long (a short phrase is good): it's the only thing guarding the app. Save.

The app asks for it once on each device and then keeps you signed in for a year. Changing `APP_PASSWORD` signs every device out.

*Alternative:* if you'd rather use Cloudflare Access (emailed sign-in codes), enable it for **workers.dev** and **Preview URLs** under the Worker's **Settings → Domains & Routes**, with a policy allowing only your email. Requests Access lets through are allowed without the password. Access needs Cloudflare Zero Trust, which asks for a payment method even on its free plan.

### 5. Install it on your phone

1. Open your `reading-room.<your-subdomain>.workers.dev` address in Chrome on Android and sign in with your password.
2. Chrome menu → **Add to Home screen** → **Install**.
3. Now **The Reading Room** appears in the share sheet. In Instagram, take a screenshot, tap **Share** on the preview and choose it.

## Running it on your computer

```sh
npm install
cp .dev.vars.example .dev.vars   # then put your Gemini key and a password in .dev.vars
npm run dev
```

Open http://localhost:8787. Locally the database is a file under `.wrangler/`, separate from the live one.

## Notes

- **Instagram links:** Instagram doesn't let other apps read a post's caption, so a shared link alone can't be turned into a book. Screenshots work much better.
- **Don't want one?** In **Shared**, tap **Discard** to drop it. If a book was matched to the wrong edition, discard it and add the right one from **Add**.
- **Blurbs and opening lines** come from Google Books and Open Library and are missing for some books. The jacket hides whatever isn't there.
- **Updating the app on your phone:** after changing files in `public/`, bump `VERSION` in `public/sw.js` so phones pick up the new files.
