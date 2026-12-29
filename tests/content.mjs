import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {mkdtemp, readFile, rm} from "node:fs/promises";
import {createServer} from "node:http";
import {tmpdir} from "node:os";
import {basename, dirname, join, resolve} from "node:path";

// Serve only the fixture and production content script. Port replies are simulated
// so the test can check exactly what leaves the page without using an API key.
const script = await readFile(new URL("../extension/content.js", import.meta.url), "utf8");
function fixture() {
  const listeners = [];
  const state = window.fixture = {begins: [], items: [], batches: [], activeBatches: 0, maxBatches: 0, auto: false, notices: [], activity: []};
  let runtime = {
    id: "mock",
    onMessage: {addListener(fn) { listeners.push(fn); }},
    sendMessage(msg) {
      if (msg.op === "activity") {
        if (state.logError) throw Error("Unavailable");
        state.activity.push(msg);
      }
      if (msg.op === "notice") state.notices.push(msg.error);
      if (msg.op === "hello") {
        if (state.helloFails) { state.helloFails--; return Promise.reject(Error("Unavailable")); }
        state.checks = (state.checks || 0) + 1;
        const lang = msg.lang || state.detected;
        const skipReason = !state.auto ? "disabled" : msg.sensitive ? "field" : lang === "ko" ? "target" :
          !lang ? "unknown" : lang !== "en" ? "scope" : "";
        return Promise.resolve({auto: !skipReason, target: "ko", skipReason, lang, always:state.always});
      }
      return Promise.resolve();
    },
    connect() {
      let closed = false, callback;
      return {
        disconnect() { closed = true; },
        onMessage: {addListener(fn) { callback = fn; }},
        onDisconnect: {addListener() {}},
        postMessage(msg) {
          if (msg.op === "begin") { state.begins.push(msg); return; }
          if (msg.items.length > 12 || msg.items.reduce((n, i) => n + i.text.length + i.context.length, 0) > 5000 ||
            msg.items.some(i => i.text.length > 2000 || i.context.length > 240)) throw Error("Batch dimensions");
          state.items.push(...msg.items);
          state.batches.push(msg.items.map(i => i.text));
          state.maxBatches = Math.max(++state.activeBatches, state.maxBatches);
          setTimeout(() => {
            state.activeBatches--;
            if (!closed) callback({id: msg.id, translations: msg.items.map(i => state.bad ? "invalid" : "번역 " + i.text)});
          }, 10);
        }
      };
    }
  };
  window.chrome ??= {};
  window.chrome.runtime = runtime;
  state.send = op => {
    let response;
    listeners[0]({op, target: "ko"}, {id: "mock"}, result => response = result);
    return response;
  };
}

async function verify() {
  const state = window.fixture;
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  async function until(fn, label) {
    for (let i = 0; i < 100; i++) { if (fn()) return; await sleep(10); }
    throw Error(label);
  }
  function check(ok, label) { if (!ok) throw Error(label); }
  const text = id => document.getElementById(id).textContent;
  const large = document.getElementById("long");
  const original = "A longer passage. ".repeat(460) + "last.";
  large.textContent = original;
  const para = document.getElementById("first");
  const node = para.firstChild;
  const host = document.createElement("news-widget");
  host.innerHTML = '<span slot="title">Slotted headline</span><b>PRIVATE unassigned</b>';
  const shadow = host.attachShadow({mode: "open"});
  shadow.innerHTML = '<p>Component story</p><slot name="title">PRIVATE inactive fallback</slot><aside hidden>PRIVATE component</aside><deep-widget></deep-widget>';
  const nested = shadow.querySelector("deep-widget").attachShadow({mode: "open"});
  nested.append("Nested story");
  const hiddenHost = document.createElement("news-widget");
  hiddenHost.setAttribute("aria-hidden", "true");
  hiddenHost.attachShadow({mode: "open"}).innerHTML = "<p>PRIVATE hidden host</p>";
  const late = document.createElement("news-widget");
  document.body.append(host, hiddenHost, late);
  let clicks = 0;
  para.addEventListener("click", () => clicks++);
  try {
    state.send("toggle");
    await until(() => text("first").startsWith("번역") && text("other").startsWith("번역") &&
      text("long").includes("번역") && text("cmd").startsWith("번역"), "Initial translation");
    check(para.firstChild === node, "Text node replaced");
    await until(() => shadow.querySelector("p").textContent === "번역 Component story" &&
      nested.textContent === "번역 Nested story" && host.firstChild.textContent === "번역 Slotted headline", "Initial open shadow trees");
    para.click();
    check(clicks === 1, "Page click handler lost");
    await until(() => text("below").startsWith("번역"), "Below-fold text never translated");
    const high = state.batches.findIndex(batch => batch.includes("Visible priority sample"));
    const low = state.batches.findIndex(batch => batch.includes("Lower priority sample"));
    check(high >= 0 && high < low, "Below-fold text requested before visible text");
    check(scrollY === 0 && document.getElementById("below").getBoundingClientRect().top > innerHeight, "Fixture scrolled");
    const outbound = JSON.stringify(state.items);
    for (const secret of ["PRIVATE", "secret.test", "me@test.com", "git status", "npm install x", "/path/to/file", "main.js"]) {
      check(!outbound.includes(secret), "Sent protected content " + secret);
    }
    check(text("cmd").includes("git status") && text("cmd").includes("npm install x") &&
      text("cmd").includes("secret.test/a") && text("cmd").includes("me@test.com"), "Protected content lost");
    check(new Set(state.items.filter(i => i.text === "Bank").map(i => i.context)).size === 2, "Ambiguous context");
    check(state.maxBatches <= 2, "Excess parallel batches");

    const added = document.createElement("p");
    added.textContent = "Live component";
    nested.append(added);
    await until(() => added.textContent === "번역 Live component", "Dynamic nested shadow content");
    const lateShadow = late.attachShadow({mode: "open"});
    lateShadow.textContent = "Late root";
    await until(() => lateShadow.textContent === "번역 Late root", "Late shadow attachment");
    host.style.display = "none";
    await until(() => added.textContent === "Live component" && host.firstChild.textContent === "Slotted headline", "Hidden shadow ancestor");
    host.style.display = "";
    await until(() => added.textContent === "번역 Live component", "Shown shadow ancestor");
    host.remove();
    await until(() => added.textContent === "Live component", "Detached host cleanup");
    document.body.append(host);
    await until(() => added.textContent === "번역 Live component", "Reinserted shadow host");

    node.data = "New article";
    await until(() => node.data === "번역 New article", "Dynamic text");
    const holder = para.parentElement;
    para.remove();
    await sleep(20);
    check(node.data === "New article", "Detached restore");
    holder.append(para);
    await until(() => node.data === "번역 New article", "Reinsert translation");
    para.hidden = true;
    await until(() => node.data === "New article", "Hidden restore");
    para.hidden = false;
    await until(() => node.data === "번역 New article", "Visible translation");
    state.send("toggle");
    check(node.data === "New article" && text("long") === original && text("other") === "Bank", "Exact restoration");
    check(added.textContent === "Live component" && lateShadow.textContent === "Late root" &&
      host.firstChild.textContent === "Slotted headline", "Shadow restoration");

    state.auto = true;
    state.send("refresh");
    await until(() => node.data.startsWith("번역") && state.begins.at(-1)?.manual === false, "Auto start");
    const password = document.createElement("input");
    password.type = "password";
    nested.append(password);
    await until(() => !state.send("info").active && node.data === "New article", "Password stopped auto");
    const second = password.cloneNode();
    document.body.append(second);
    password.remove();
    await sleep(200);
    check(!state.send("info").active, "Resumed with a remaining sensitive field");
    second.type = "text";
    await until(() => node.data.startsWith("번역"), "Auto did not resume after the last password field");
    check(state.activity.at(-1).event === "resume" && state.activity.at(-1).reason === "field", "Missing field recovery log");
    state.logError = true;
    state.send("toggle");
    check(node.data === "New article", "Logging failure blocked restoration");
    state.logError = false;
    nested.append(password);
    state.send("refresh");
    await until(() => state.activity.at(-1).event === "skip" && state.activity.at(-1).reason === "field", "Missing initial privacy skip");
    password.remove();
    await until(() => node.data.startsWith("번역"), "Initial password field blocked later translation");
    state.send("toggle");
    state.helloFails = 1;
    state.send("refresh");
    await until(() => node.data.startsWith("번역"), "Transient automatic check failure");
    check(state.activity.at(-1).reason === "check", "Missing check recovery log");
    nested.append(password);
    await until(() => !state.send("info").active, "Password did not pause auto again");
    state.send("toggle");
    check(state.begins.at(-1).sensitive && state.begins.at(-1).manual, "Manual private begin");
    state.send("toggle");
    password.remove();
    await sleep(250);
    check(!state.send("info").active, "Reenabled after user restored original");
    const root = document.documentElement;
    root.lang = "ko";
    state.send("refresh");
    await until(() => state.activity.at(-1).reason === "target", "Missing target skip");
    const checked = state.checks;
    root.lang = "ko-KR";
    await sleep(200);
    check(checked === state.checks, "Same language retriggered translation");
    root.lang = "";
    await until(() => state.activity.at(-1).reason === "unknown", "Missing unknown skip");
    root.lang = "fr";
    await until(() => state.activity.at(-1).reason === "scope", "Missing scope skip");
    root.lang = "en";
    await until(() => node.data.startsWith("번역"), "Language change missed after skip");
    state.send("toggle");
    root.lang = "ko";
    await sleep(200);
    check(checked + 3 === state.checks, "Language watcher survived manual restoration");
    state.send("refresh");
    root.lang = "en";
    await until(() => node.data.startsWith("번역"), "Language changed while hello was pending");
    check(checked + 5 === state.checks, "Repeated automatic language check");
    state.send("toggle");
    root.lang = "";
    state.detected = "ko";
    state.send("refresh");
    await until(() => state.activity.at(-1).reason === "target", "Missing initially detected target");
    state.detected = "en";
    await sleep(600);
    await until(() => node.data.startsWith("번역"), "Late language detection missed");
    check(state.activity.at(-1).event === "resume" && state.activity.at(-1).reason === "language", "Missing language recovery log");
    state.send("toggle");
    state.always = true;
    root.lang = "ko";
    const before = state.checks;
    state.send("refresh");
    await sleep(2250);
    check(before + 2 === state.checks && !state.send("info").active, "Repeated checks on target page");
    root.lang = "en";
    await until(() => node.data.startsWith("번역"), "Late language change after second check");
    state.send("toggle");
    nested.append(password);
    state.send("toggle");
    state.auto = false;
    history.pushState({}, "", "/next");
    await until(() => !state.send("info").active, "SPA route");
    password.remove();

    state.bad = true;
    state.send("toggle");
    await until(() => state.notices.length > 0, "Placeholder rejection");
    check(!text("cmd").includes("invalid"), "Invalid placeholders painted");
    check(state.send("info").active, "A damaged placeholder stopped the whole page");
    state.bad = false;
    const afterBad = document.createElement("p");
    afterBad.textContent = "New content after a damaged placeholder";
    document.body.append(afterBad);
    await until(() => afterBad.textContent.startsWith("번역"), "Unaffected text did not continue");
    state.send("stop");
    document.title = "CONTENT_PASS";
  } catch (error) { document.title = "CONTENT_FAIL " + error.message; }
  await fetch("/result", {method: "POST", body: document.title});
}

const html = `<!doctype html><html lang="en"><meta charset="utf-8"><body>
<p id="below" style="position:absolute;top:5000px">Lower priority sample</p>
<p>Visible priority sample</p>
<section><p>Account balance</p><p id="first">Bank</p></section>
<section><p>Beside the river</p><p id="other">Bank</p></section>
<p id="cmd">Use git status and npm install x to see https://secret.test/a or me@test.com in /path/to/file and main.js</p>
<p style="display:none">PRIVATE hidden</p><div style="opacity:0"><p>PRIVATE opacity</p></div>
<div style="height:0;overflow:hidden">PRIVATE clipped</div>
<div style="height:12px;overflow:clip"><p style="transform:translateY(100px)">PRIVATE fully clipped</p></div>
<div><div style="position:fixed;top:150vh">PRIVATE fixed outside viewport</div></div>
<p style="position:absolute;left:-9999px">PRIVATE parked outside page</p>
<div style="transform:scale(0)">PRIVATE no drawable area</div>
<p aria-hidden="true">PRIVATE aria</p><form>PRIVATE form</form><textarea>PRIVATE textarea</textarea>
<div contenteditable>PRIVATE editor</div><pre>PRIVATE code</pre><details><summary>Open</summary>PRIVATE details</details>
<p id="long"></p><script>(${fixture})();</script><script src="/content.js"></script><script>(${verify})();</script>
</body></html>`;
let result;
const received = new Promise(resolve => result = resolve);
const server = createServer(async (req, res) => {
  if (req.url === "/result" && req.method === "POST") {
    const data = [];
    for await (const chunk of req) data.push(chunk);
    res.end("ok");
    result(Buffer.concat(data).toString("utf8"));
    return;
  }
  res.setHeader("content-type", req.url === "/content.js" ? "text/javascript; charset=utf-8" : "text/html; charset=utf-8");
  res.end(req.url === "/content.js" ? script : html);
});
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const profile = await mkdtemp(join(tmpdir(), "page-translate-dom-"));
const browser = process.argv[2] || join(process.env.LOCALAPPDATA || "", "BraveSoftware/Brave-Browser/Application/brave.exe");
let child, exit, timer;
try {
  child = spawn(browser, ["--headless=new", "--disable-gpu", "--disable-background-networking", "--no-first-run",
    "--disable-extensions", "--no-default-browser-check", "--disable-sync", "--disable-component-update", "--no-proxy-server",
    "--remote-debugging-port=0", "--remote-debugging-address=127.0.0.1", "--user-data-dir=" + profile,
    "http://127.0.0.1:" + server.address().port + "/"], {windowsHide: true, stdio: "ignore"});
  exit = new Promise((resolve, reject) => { child.once("error", reject); child.once("exit", resolve); });
  const deadline = new Promise((_, reject) => timer = setTimeout(() => reject(Error("Timed out waiting for Brave")), 25000));
  assert.equal(await Promise.race([received, exit, deadline]), "CONTENT_PASS");
  console.log("Passed DOM, nested open shadow trees, slots, privacy, batch, restoration, and SPA checks.");
} finally {
  clearTimeout(timer);
  if (child && child.exitCode === null) {
    try {
      const [port, path] = (await readFile(join(profile, "DevToolsActivePort"), "utf8")).trim().split(/\r?\n/);
      const socket = new WebSocket("ws://127.0.0.1:" + port + path);
      socket.onopen = () => socket.send(JSON.stringify({id: 1, method: "Browser.close"}));
      await Promise.race([exit, new Promise(resolve => setTimeout(resolve, 1200))]);
      socket.close();
    } catch {}
    if (child.exitCode === null) { child.kill(); await exit; }
  }
  server.close();
  const full = resolve(profile);
  if (dirname(full) === resolve(tmpdir()) && basename(full).startsWith("page-translate-dom-")) {
    await rm(full, {recursive: true, force: true, maxRetries: 5, retryDelay: 150});
  }
}
