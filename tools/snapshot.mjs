#!/usr/bin/env node
// Debug helper: save the full rendered HTML + screenshot of MediLib URLs
// with the logged-in profile.   node tools/snapshot.mjs OUTDIR URL [URL ...]
import fs from "node:fs/promises";
import { launchBrowser, openPage, sleep } from "../lib/medilib.mjs";

const [out, ...urls] = process.argv.slice(2);
if (!out || urls.length === 0) throw new Error("Usage: node tools/snapshot.mjs OUTDIR URL [URL ...]");
await fs.mkdir(out, { recursive: true });
const { context, page } = await launchBrowser({ blockThirdParty: false });
try {
  for (const url of urls) {
    const t0 = Date.now();
    const { status, finalUrl } = await openPage(page, url);
    const name = url.split("/").pop().replace(/[^\w.,-]/g, "_");
    await fs.writeFile(`${out}/${name}.html`, await page.content());
    await page.screenshot({ path: `${out}/${name}.png` });
    console.log(`${url} -> ${finalUrl} [${status}] ${await page.title()} (${Date.now() - t0} ms)`);
    await sleep(3000);
  }
} finally {
  await context.close();
}
