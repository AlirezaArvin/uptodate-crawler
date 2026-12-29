# Crawler guide (for the people crawling)

You download one **part** of UpToDate from MediLib with **your own MediLib account**, using a
few terminal commands. The coordinator tells you your part (a number from a list).

The pipeline is always the same:

```
install (once)  →  setup (once)  →  cookies + login (once)  →  crawl your part (every day)  →  send data (weekly)
```

All commands are the same on macOS, Windows and Linux. Run them in a terminal **inside the
crawler folder**:
- macOS: Terminal
- Windows: PowerShell (or Windows Terminal)
- Linux: any terminal

---

## 1. Install the requirements (once)

| Program | Why | Get it |
|---|---|---|
| **Node.js 20 or newer** (LTS) | runs the crawler | [nodejs.org](https://nodejs.org). On Linux use the nodejs.org instructions; `apt install nodejs` is often too old |
| **Google Chrome** | the crawler drives it | [google.com/chrome](https://www.google.com/chrome) (Microsoft Edge also works) |
| **Cookie-Editor** Chrome extension | to hand your login to the crawler | Chrome Web Store → "Cookie-Editor" → Add to Chrome |

Check Node.js:

```bash
node --version        # must print v20 or higher
```

You don't need Python. Only the coordinator needs it.

## 2. Get the code (once)

Unzip `uptodate-crawler.zip` from the coordinator into a normal folder, e.g. Documents. Avoid
iCloud, OneDrive or Google Drive folders: syncing can damage files while the crawler writes them.
(Or `git clone` the repository, if the coordinator gave you access.) Then:

```bash
cd path/to/uptodate-crawler
```

## 3. Setup (once)

```bash
npm run setup
```

This installs the packages (a few minutes, needs internet) and asks **your name**: English
letters, no spaces, e.g. `sara`. It's stored with every page you capture.

> If `npm install` fails with a network error, run setup again with the VPN on. Use the VPN
> **only** for setup, never for crawling.

## 4. Give the crawler your MediLib login (once)

The crawler uses a copy of your browser's MediLib login, stored as cookies.

1. In **Chrome**, log in to **medilib.ir** with your account and open any UpToDate article.
   Check that the full text shows.
2. While you're on the medilib.ir page, click the **Cookie-Editor** icon (puzzle-piece menu) →
   **Export** → **Export as JSON**. The cookies are now copied.
3. Create a file named **`medilib_cookies.json`** in the crawler folder, paste, and save.
   (On Windows, make sure it isn't saved as `medilib_cookies.json.txt`.)
4. Import it:

   ```bash
   npm run login medilib_cookies.json
   ```

   You should see `SUCCESS: logged in, full article access verified`. The cookie file is then
   **deleted automatically**, because the login now lives in the hidden folder
   `.medilib-browser-profile`.

Rules:
- **Don't press "log out"** on medilib.ir in Chrome afterwards: that ends the crawler's session too.
- The cookie file and `.medilib-browser-profile` **are your password**. Never send them to
  anyone, and never paste them into an AI chat.

(Alternative without Cookie-Editor: `npm run login` opens a browser window where you log in
directly, then press Enter.)

## 5. Crawl your part (every day)

The coordinator sends you your **part number** (e.g. 3 = Cardiovascular Medicine). Give it in
every crawl command:

```bash
npm run crawl 3
```

- It checks what's already downloaded for that part and **continues from where it stopped**.
  The first lines show it, e.g. `Part: 3. Cardiovascular Medicine` and `Starting at: …`.
- Several parts at once: `npm run crawl 10 12 16` (numbers separated by spaces). A new part: just use the new number. Pages of the
  old part stay downloaded.
- `npm run parts` shows the numbered list.

- Leave the terminal open. You can keep using the computer.
- It downloads **one page about every 60–90 seconds** and **at most 500 pages a day**, so a full
  day takes about 10 hours. At 500 it stops with *"the daily limit … is reached"*; run it again
  tomorrow.
- **Stop any time** with **Ctrl+C** (it finishes the current page), or just shut the computer
  down. the same command always **continues where it stopped**, and today's count is remembered.
- Keep the laptop **plugged in**. The crawler keeps it awake while running.
- Crawl **without VPN** for medilib.ir (or with medilib.ir excluded from the VPN).

Check progress any time (also while it crawls, in a second terminal):

```bash
npm run status 3
```

## 6. Send your data (weekly, and when your part is finished)

1. Stop the crawler (Ctrl+C).
2. Zip the folder **`data`** (right-click → Compress / Send to → Compressed folder).
3. Rename it **`data_<yourname>_<date>.zip`**, e.g. `data_sara_2027-01-05.zip`, and send it to
   the coordinator.
4. **Keep** your `data` folder: the crawler needs it to continue.

## 7. When it stops: what the message means

| Last line says | Meaning | Do this |
|---|---|---|
| `daily limit … is reached` (exit code 6) | 500 pages done today | Run the same command again tomorrow |
| `Nothing to do: every selected page is already captured` | Your part is finished 🎉 | Send your data (step 6) and ask for a new part number |
| `Which part? Give its number` | You forgot the part number | `npm run crawl N` |
| `redirected … (no access / login)` (exit 3) | MediLib ended the session | Check that an article opens in Chrome, export cookies again (step 4), run the crawl command again. **If it happens again right away, stop and tell the coordinator.** |
| `unreachable for over … minutes` (exit 5) | No internet for hours | Check the internet / VPN, run the crawl command again |
| `failures in a row` (exit 4) | MediLib refused many pages | Wait a few hours and run again. If it repeats, tell the coordinator |
| `is in use by another crawl` | A crawler is already running | Use that one. After a crash on another computer, delete `data/.lock` |
| `daily_limit must be …` / `delay_ms must be …` | Settings were changed | Don't raise these: they're agreed with MediLib. Put back 500 / 60000 in `crawler.config.jsonc` |
| Anything else | | Send the last ~20 lines to the coordinator |

## 8. Commands at a glance

| Command | What it does |
|---|---|
| `npm run setup` | install + save your name (once) |
| `npm run login medilib_cookies.json` | import your MediLib login (once) |
| `npm run check-login` | check that the login still works |
| `npm run parts` | the numbered list of parts |
| `npm run crawl 3` | crawl part 3 / continue it |
| `npm run crawl 10 12 16` | several parts in one run |
| `npm run status 3` | progress of part 3, today's count, errors |
| `npm run crawl -- --help` | all options (for curious people) |

## 9. If you use an AI agent (Claude Code etc.) in this folder

That's fine for running the commands above and reading errors, but tell it:
- **don't** change `daily_limit`, `delay_ms` or the limits in `lib/config.mjs`;
- **don't** open, print or upload `medilib_cookies.json` or `.medilib-browser-profile`;
- **don't** delete or edit anything in `data/`.

(These rules are also in `CLAUDE.md`, which Claude Code reads automatically.)

## 10. Updating to a new version

Unzip the new version into a new folder. Move your **`data`** folder and **`crawler.config.jsonc`**
into it, run `npm run setup`, then log in again (step 4).
