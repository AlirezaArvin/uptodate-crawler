#!/usr/bin/env node
// Remote, human-in-the-loop MediLib login for a headless server.
//
// Runs a real Chromium (inside Xvfb) with the crawler's persistent profile and
// serves a tiny control page on 127.0.0.1 only. You reach it through an SSH
// tunnel, see live screenshots, and click/type yourself (reCAPTCHA + SMS code).
// The script never solves the CAPTCHA; it only relays your clicks and keys.
//
//   xvfb-run -a node tools/remote_login.mjs [--port 8765] [--phone 9xxxxxxxxx]
//   then on your PC:  ssh -L 8765:127.0.0.1:8765 user@server
//   and open          http://localhost:8765
import http from "node:http";
import path from "node:path";
import { chromium } from "playwright";

const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : fallback;
};
const port = Number(opt("--port", 8765));
const phone = opt("--phone", process.env.MEDILIB_PHONE ?? "");
const profile = path.resolve(opt("--profile-dir", ".medilib-browser-profile"));
const testArticle = opt("--test-url", "https://medilib.ir/uptodate/show/392");
const W = 1280, H = 860;

const context = await chromium.launchPersistentContext(profile, {
  headless: false,
  viewport: { width: W, height: H },
  locale: "fa-IR",
  timezoneId: "Asia/Tehran",
});
const page = context.pages()[0] ?? (await context.newPage());
let status = "starting";
let lastClick = null;

async function isLoggedIn() {
  const probe = await context.newPage();
  try {
    await probe.goto(testArticle, { waitUntil: "domcontentloaded", timeout: 60000 });
    for (let i = 0; i < 15; i++) {
      if (/NoAccess|\/login/i.test(probe.url())) return false;
      if (await probe.locator("#topicTitle, #topicText").count()) return true;
      await probe.waitForTimeout(1000);
    }
    return false;
  } finally {
    await probe.close();
  }
}

await page.goto("https://medilib.ir/login", { waitUntil: "domcontentloaded", timeout: 60000 });
await page.waitForSelector('input[name="number"]', { timeout: 60000 }).catch(() => {});
if (phone) await page.fill('input[name="number"]', phone.replace(/^(\+98|0098|0)/, "")).catch(() => {});
status = "waiting for you: tick the reCAPTCHA, press the blue button, then enter the SMS code";

// Watch for a successful login: when the login page is left, verify on an article.
let done = false;
(async () => {
  while (!done) {
    await new Promise((r) => setTimeout(r, 3000));
    if (/\/login/i.test(page.url())) continue;
    status = "login page left; verifying access to an article...";
    if (await isLoggedIn().catch(() => false)) {
      status = "LOGGED IN — access to full articles verified. Profile saved. You can close this page.";
      console.log(status);
      done = true;
      setTimeout(async () => { await context.close(); process.exit(0); }, 4000);
    } else {
      status = "not verified yet (no article access). Continue in the window, or check your package.";
    }
  }
})();

const html = `<!doctype html><meta charset=utf-8><title>MediLib remote login</title>
<style>body{font:14px sans-serif;margin:10px}img{border:1px solid #999;cursor:crosshair}
#s{padding:6px;background:#ffe;margin:6px 0}</style>
<div id=s>…</div>
<div>Type: <input id=t size=30> <button onclick="send('/type',{text:t.value});t.value=''">send text</button>
<button onclick="send('/key',{key:'Enter'})">Enter</button>
<button onclick="send('/key',{key:'Backspace'})">Backspace</button>
<button onclick="send('/key',{key:'Tab'})">Tab</button>
<button onclick="send('/reload',{})">Reload page</button></div>
<img id=v width=${W} height=${H}>
<script>
const v=document.getElementById('v'),s=document.getElementById('s'),t=document.getElementById('t');
async function send(u,b){await fetch(u,{method:'POST',body:JSON.stringify(b)});}
v.onclick=e=>{const r=v.getBoundingClientRect();send('/click',{x:(e.clientX-r.left)*${W}/r.width,y:(e.clientY-r.top)*${H}/r.height});};
async function tick(){try{v.src='/shot?'+Date.now();s.textContent=await (await fetch('/status')).text();}catch{}setTimeout(tick,800);}
tick();
</script>`;

const server = http.createServer(async (req, res) => {
  try {
    const body = await new Promise((r) => { let d = ""; req.on("data", (c) => (d += c)); req.on("end", () => r(d)); });
    const data = body ? JSON.parse(body) : {};
    if (req.url === "/") { res.setHeader("content-type", "text/html"); return res.end(html); }
    if (req.url.startsWith("/shot")) {
      if (lastClick && Date.now() - lastClick.at < 3000) {
        await page.evaluate(({ x, y }) => {
          const d = document.createElement("div");
          d.style.cssText = `position:fixed;left:${x - 6}px;top:${y - 6}px;width:12px;height:12px;border-radius:50%;background:red;z-index:2147483647;pointer-events:none`;
          document.documentElement.appendChild(d); setTimeout(() => d.remove(), 600);
        }, lastClick).catch(() => {});
      }
      res.setHeader("content-type", "image/png"); return res.end(await page.screenshot());
    }
    if (req.url === "/status") return res.end(`${status}   [${page.url()}]`);
    if (req.url === "/click") {
      console.log(`click ${Math.round(data.x)},${Math.round(data.y)}`);
      lastClick = { x: data.x, y: data.y, at: Date.now() };
      await page.mouse.move(data.x - 3, data.y - 2);
      await page.mouse.click(data.x, data.y, { delay: 80 });
    }
    else if (req.url === "/type") await page.keyboard.type(String(data.text ?? ""), { delay: 60 });
    else if (req.url === "/key") await page.keyboard.press(data.key);
    else if (req.url === "/reload") await page.reload();
    res.end("ok");
  } catch (e) {
    res.statusCode = 500; res.end(String(e.message));
  }
});
server.listen(port, "127.0.0.1", () => {
  console.log(`Remote login page: http://127.0.0.1:${port}  (reach it via SSH tunnel)`);
});
