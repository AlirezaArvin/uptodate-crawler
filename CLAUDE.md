# Rules for AI agents in this repository

This crawler downloads UpToDate pages from medilib.ir under an agreement with MediLib.
People crawling follow GUIDE.md; the coordinator follows README.md.

- **Never raise the crawl rate or the daily limit.** Don't change `daily_limit`, `delay_ms`,
  `delay_jitter_ms`, `MAX_DAILY_LIMIT` or `MIN_DELAY_MS`, don't pass flags that do, and don't run
  several crawlers or data folders to get around them.
- **Never add bot-detection evasion** (fingerprint spoofing, fake mouse movement, proxy/IP or
  account rotation, stealth plugins). If MediLib refuses access (exit code 3 or 4), stop and
  tell the user.
- **Secrets:** `medilib_cookies.json`, `*cookies*`, and `.medilib-browser-profile/` are the user's
  login. Don't open, print, copy, commit or upload them.
- **Data:** don't edit or delete anything in `data/` (`ledger.jsonl` is append-only). To re-capture
  broken pages use `npm run verify -- --fix`.
- Standard commands: `npm run setup`, `npm run login medilib_cookies.json`,
  `npm run parts`, `npm run crawl N`, `npm run status N`.
