# The Reading Room

A small personal app for saving books you see on Instagram and choosing what to read next.

- **Share a screenshot** of an Instagram post to the app from your Android share sheet. Gemini reads the covers and captions and finds every book in it. Each book lands in **Shared** for you to keep or reject.
- **Share a post's link** and the app opens **Add** with the link saved, so you can type the title.
- **Search** by title or author to add a book by hand.
- **Choose** shows your pile one cover at a time. Swipe right (or tap **Read next**) to pick it, or left (**Not now**) to send it to the back. Tap the cover to open the jacket: blurb, opening line and a preview link when there is one.
- **Shelf** lists what's up next, what's on the pile and what you've read.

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

### 4. Lock it to just you (important)

Until this is on, the app's server refuses every request, so nobody else can use your list or your Gemini key.

1. Open the Worker → **Settings → Domains & Routes**.
2. For **workers.dev**, select **Enable Cloudflare Access**. Do the same for **Preview URLs**.
3. Select **Manage Cloudflare Access** and make sure the policy allows only your own email address.

When you open the app, Cloudflare emails you a sign-in code. After that you stay signed in for the session length set in Access (you can make it a month).

### 5. Install it on your phone

1. Open your `reading-room.<your-subdomain>.workers.dev` address in Chrome on Android and sign in.
2. Chrome menu → **Add to Home screen** → **Install**.
3. Now **The Reading Room** appears in the share sheet. In Instagram, take a screenshot, tap **Share** on the preview and choose it.

## Running it on your computer

```sh
npm install
cp .dev.vars.example .dev.vars   # then put your Gemini key in .dev.vars
npm run dev
```

Open http://localhost:8787. Locally the database is a file under `.wrangler/`, separate from the live one.

## Notes

- **Instagram links:** Instagram doesn't let other apps read a post's caption, so a shared link alone can't be turned into a book. Screenshots work much better.
- **Wrong match?** In **Shared**, tap **Not this one**: it opens search with that title filled in.
- **Blurbs and opening lines** come from Google Books and Open Library and are missing for some books. The jacket hides whatever isn't there.
- **Updating the app on your phone:** after changing files in `public/`, bump `VERSION` in `public/sw.js` so phones pick up the new files.
