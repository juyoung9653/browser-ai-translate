// Fresh profiles only. Interactive permission tests use the shipping manifest.
import {execFile,spawn} from "node:child_process";
import {promisify} from "node:util";
import {mkdtemp, cp, readFile, writeFile, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import path from "node:path";
import http from "node:http";
import assert from "node:assert/strict";
import {fileURLToPath} from "node:url";
import {checkCache} from "./cache.mjs";
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)),"..");
const tmp = await mkdtemp(path.join(tmpdir(),"brave-ai-test-"));
const profile = path.join(tmp,"profile"), ext = path.join(tmp,"extension");
const id = "coflhogagppnejpifegbaejncfbjacic";
const pause = ms => new Promise(r=>setTimeout(r,ms));
async function until(fn, why, duration=12000) {
  const end = Date.now()+duration;
  do { const v = await fn(); if (v) return v; await pause(100); } while(Date.now()<end);
  throw Error(why);
}
async function connect(url) {
  const ws = new WebSocket(url), pending = new Map();
  await new Promise((yes,no)=>{ws.onopen=yes;ws.onerror=no;});
  let seq = 0;
  ws.onmessage = ev => {
    const m=JSON.parse(ev.data), p=pending.get(m.id);
    if(p){pending.delete(m.id); if(m.error)p.reject(Error(m.error.message));else p.resolve(m.result);}
  };
  function call(method,params={}) {
    const n=++seq; ws.send(JSON.stringify({id:n,method,params}));
    return new Promise((resolve,reject)=>pending.set(n,{resolve,reject}));
  }
  async function run(expression) {
    const r=await call("Runtime.evaluate",{expression,returnByValue:true,awaitPromise:true,userGesture:true});
    if(r.exceptionDetails) throw Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  }
  return {run,call,close:()=>ws.close()};
}
const html = '<!doctype html><html lang=en><title>Brave translation test</title><body><p id="one">A small blue bird</p><p id="two">The second paragraph</p><code>npm install</code><form><label>private-form</label></form><span hidden>private-hidden</span><div contenteditable>private-editor</div></body></html>';
const server=http.createServer((req,res)=>{res.setHeader("content-type","text/html;charset=utf-8");res.end(html);});
await new Promise(r=>server.listen(0,"127.0.0.1",r));
const autoModrinth = process.argv.includes("--auto-modrinth");
const modrinth = autoModrinth || process.argv.includes("--modrinth");
const fixture=modrinth ? "https://modrinth.com/discover/mods?g=categories:neoforge&v=1.21.1&s=updated&m=100&page=3" : "http://fixture.example:"+server.address().port+"/article";
const headed = autoModrinth || process.argv.includes("--menu");
const mockNative='globalThis.calls=[]; globalThis.mockError=false; chrome.runtime.connectNative=()=>{let reply; let closed=false;return {onMessage:{addListener(f){reply=f}},onDisconnect:{addListener(){}},disconnect(){closed=true},postMessage(m){calls.push(m);setTimeout(()=>{if(!closed) reply(mockError?{id:m.id,error:"시험용 요청 제한",code:"rate_limit"}:{id:m.id,translations:m.items.map(x=>"번역 "+x.text),usage:{input:12,cached:0,output:6}})},15)}}}';
let browser,control,exit;
async function launch(restore=false) {
  if (restore) await rm(path.join(profile,"DevToolsActivePort"),{force:true});
  const exe=process.env.BRAVE_EXE || path.join(process.env.LOCALAPPDATA,"BraveSoftware/Brave-Browser/Application/brave.exe");
  browser=spawn(exe,["--user-data-dir="+profile,"--disable-extensions-except="+ext,"--load-extension="+ext,
    "--remote-debugging-port=0","--remote-debugging-address=127.0.0.1","--no-first-run","--no-default-browser-check",
    "--disable-background-networking","--disable-component-update","--disable-sync","--disable-brave-update","--no-proxy-server",
    ...(modrinth?[]:["--host-resolver-rules=MAP fixture.example 127.0.0.1,MAP other.example 127.0.0.1,MAP modrinth.com 127.0.0.1,MAP * ~NOTFOUND"]),
    "--disable-features=BraveVPN,BraveNews",
    ...(headed?["--window-size=950,760","--window-position=40,40","--force-renderer-accessibility"]:["--headless=new"]),
    restore ? "--restore-last-session" : fixture],{stdio:"ignore",windowsHide:!headed});
  exit=new Promise(r=>browser.once("exit",r));
  const active=await until(()=>readFile(path.join(profile,"DevToolsActivePort"),"utf8").catch(()=>""),"Brave did not start");
  const [port,wsPath]=active.trim().split(/\r?\n/);
  control=await connect("ws://127.0.0.1:"+port+wsPath);
  const targets=async()=>await (await fetch("http://127.0.0.1:"+port+"/json/list")).json();
  const find=async(kind,prefix)=>await until(async()=>(await targets()).find(t=>t.type===kind&&t.url.startsWith(prefix)),"Missing target: "+kind+" "+prefix);
  const worker=await connect((await find("service_worker","chrome-extension://"+id)).webSocketDebuggerUrl);
  await until(()=>worker.run("!!globalThis.chrome?.tabs"),"Extension worker did not initialize");
  const page=await connect((await find("page",modrinth?"https://modrinth.com/":fixture)).webSocketDebuggerUrl);
  return {page,worker,targets,find};
}
async function closeBrowser() {
  if(control) { await Promise.race([control.call("Browser.close").catch(()=>{}),pause(700)]);control.close(); }
  if(browser && browser.exitCode===null){await Promise.race([exit,pause(2000)]); if(browser.exitCode===null) browser.kill();}
  control=browser=null;
}
async function checkIdle() {
  const file=path.join(ext,"worker.js");
  await writeFile(file,mockNative+";\n"+await readFile(file,"utf8"));
  const {worker,page,targets,find}=await launch();
  const tab=await worker.run("chrome.tabs.query({active:true,lastFocusedWindow:true}).then(t=>t[0].id)");
  await worker.run("chrome.storage.local.set({settings:{auto:true,sites:{'fixture.example':{policy:'always',noCache:true}}}})");
  await worker.run("chrome.scripting.executeScript({target:{tabId:"+tab+"},files:['content.js']})");
  await until(()=>page.run("document.querySelector('#one').textContent.startsWith('번역')"),"Initial translation missing");
  worker.close();
  await until(async()=>!(await targets()).some(t=>t.type==="service_worker" && t.url.startsWith("chrome-extension://"+id)),
    "Worker did not go idle",70000);
  await page.run("document.querySelector('#two').textContent='Added after idle'");
  await until(()=>page.run("document.querySelector('#two').textContent==='번역 Added after idle'"),"Translation stopped after idle");
  assert.equal(await page.run("document.querySelector('#one').textContent"),"번역 A small blue bird");
  const resumed=await connect((await find("service_worker","chrome-extension://"+id)).webSocketDebuggerUrl);
  assert.deepEqual(await resumed.run("calls.flatMap(c=>c.items.map(i=>i.text))"),["Added after idle"]);
  await until(()=>resumed.run("chrome.storage.local.get('activity').then(({activity})=>activity?.some(r=>r.event==='resume' && r.reason==='disconnected'))"),"Missing reconnection record");
  resumed.close();
  console.log("Brave resumed automatic translation after idle.");
}
async function checkRestart() {
  // Simulate a restored page finishing before its automatic script is registered.
  const file=path.join(ext,"worker.js");
  const gate=`
    const registerScripts=chrome.scripting.registerContentScripts;
    const ready=new Promise(resolve=>globalThis.allowRegister=resolve);
    chrome.scripting.registerContentScripts=async specs=>{await ready; return registerScripts(specs);};
  `;
  await writeFile(file,mockNative+";\n"+gate+await readFile(file,"utf8"));
  const saved={auto:true,sites:{"fixture.example":{policy:"always",noCache:true}}};
  const translated=page=>page.run("document.querySelector('#one')?.textContent.startsWith('번역')");
  const first=await launch();
  const tab=await first.worker.run("chrome.tabs.query({active:true,lastFocusedWindow:true}).then(t=>t[0].id)");
  await first.worker.run("chrome.storage.local.set({settings:"+JSON.stringify(saved)+"})");
  const inject=()=>first.worker.run("chrome.scripting.executeScript({target:{tabId:"+tab+"},files:['content.js']})");
  await inject();
  await until(()=>translated(first.page),"Initial automatic translation missing");
  await first.worker.run("chrome.tabs.sendMessage("+tab+",{op:'toggle',target:'ko'})");
  await inject(); // A late startup check cannot undo the user's original-view choice.
  assert.equal(await first.worker.run("chrome.tabs.sendMessage("+tab+",{op:'info'}).then(r=>r.active)"),false);
  assert.equal(await translated(first.page),false);
  assert.equal(await first.worker.run("chrome.storage.local.get('settings').then(r=>r.settings.auto)"),true);
  await closeBrowser();

  const second=await launch(true);
  await until(()=>second.page.run("document.readyState==='complete' && !!document.querySelector('#one')").catch(()=>false),"Page not restored");
  assert.equal(await translated(second.page),false);
  await second.worker.run("allowRegister()");
  await until(()=>translated(second.page),"Restored tab missed automatic translation after browser restart");
  assert.equal(await second.worker.run("calls.length"),1);
  await second.worker.run("chrome.storage.local.set({settings:"+JSON.stringify({...saved,auto:false})+"})");
  await closeBrowser();

  const third=await launch(true);
  await until(()=>third.worker.run("chrome.scripting.getRegisteredContentScripts().then(s=>!s.length)"),"Disabled rule still registered");
  await until(()=>third.page.run("document.readyState==='complete' && !!document.querySelector('#one')").catch(()=>false),"Second restore failed");
  assert.equal(await translated(third.page),false);
  assert.equal(await third.worker.run("calls.length"),0);
  console.log("Brave restored automatic translation after temporary original view and respected saved auto-off.");
}
try {
  await cp(path.join(root,"extension"),ext,{recursive:true});
  if (!headed && !modrinth) await writeFile(path.join(ext,"cache-test.html"),"<!doctype html><title>Cache test</title>");
  const manifestFile=path.join(ext,"manifest.json");
  if (!headed) {
    const m=JSON.parse(await readFile(manifestFile,"utf8"));
    m.host_permissions=modrinth?["*://modrinth.com/*"]:["*://fixture.example/*","*://other.example/*","*://modrinth.com/*"];
    await writeFile(manifestFile,JSON.stringify(m));
  }
  if (process.argv.includes("--idle") && !headed && !modrinth) await checkIdle();
  else if (process.argv.includes("--restart") && !headed && !modrinth) await checkRestart();
  else await checkBrowser();
} finally {
  await closeBrowser();
  server.close();
  await rm(tmp,{recursive:true,force:true,maxRetries:10,retryDelay:200}).catch(e=>console.error(e.message));
}
async function checkBrowser() {
  const {page,worker,targets,find}=await launch();
  console.log("Brave", (await control.call("Browser.getVersion")).product);
  if (!headed && !modrinth) {
    const url="chrome-extension://"+id+"/cache-test.html";
    const cacheTab=await worker.run(`chrome.tabs.create({active:false,url:${JSON.stringify(url)}}).then(t=>t.id)`);
    const cachePage=await connect((await find("page",url)).webSocketDebuggerUrl);
    try {
      await until(()=>cachePage.run(`location.href===${JSON.stringify(url)} && document.readyState==="complete"`).catch(()=>false),
        "Cache test page did not load");
      assert.equal(await cachePage.run(`(${checkCache.toString()})()`),true);
      console.log("Disk cache migration, usage and eviction matched.");
    } finally {
      cachePage.close();
      await worker.run(`chrome.tabs.remove(${cacheTab})`);
    }
  }
  const tab=await worker.run("(async()=> (await chrome.tabs.query({active:true,lastFocusedWindow:true}))[0].id)()");
  // Verify the installed real bridge with a request rejected before it can contact the API.
  const bridge=await worker.run("chrome.runtime.sendNativeMessage('local.brave_page_translate',{id:'bridge-test',op:'status',model:'invalid-test-model'})");
  assert.equal(bridge.code,"model",JSON.stringify(bridge));
  console.log("Real native host pipe and origin matched.");
  if (process.argv.includes("--account-models")) {
    const listed=await worker.run("chrome.runtime.sendNativeMessage('local.brave_page_translate',{op:'models',id:'catalog-test'})");
    assert.ok(Array.isArray(listed.models),listed.error);
    const {models}=await import("../extension/models.js");
    const compatible=listed.models.filter(id=>Object.hasOwn(models,id));
    console.log("Live project catalog:",compatible.length,"compatible models out of",listed.models.length);
    assert.ok(compatible.length>0);
    const popupURL="chrome-extension://"+id+"/popup.html";
    const {targetId}=await control.call("Target.createTarget",{url:popupURL,background:true});
    const livePopup=await connect((await find("page",popupURL)).webSocketDebuggerUrl);
    await until(()=>livePopup.run("document.querySelector('#model option')!==null"),"Popup did not initialize");
    await livePopup.run("document.getElementById('modelPanel').open=true");
    await until(()=>livePopup.run("document.getElementById('modelState').textContent.startsWith('이 키의 번역 모델')"),"Live popup list did not load");
    const choices=await livePopup.run("Array.from(document.querySelector('#model').options,o=>o.value)");
    assert.deepEqual(choices,compatible.sort());
    livePopup.close();
    await control.call("Target.closeTarget",{targetId});
  }
  // Override transport only inside this disposable service worker. Shipping code has no alternate endpoint.
  await worker.run(mockNative);
  if (modrinth) {
    const cards = '[href^="/mod/"]';
    await until(()=>page.run('document.querySelectorAll('+JSON.stringify(cards)+').length > 5'),"Mod list did not load",20000).catch(async e=>{
      throw Error(e.message+" "+await page.run("JSON.stringify([document.title,document.body?.innerText.slice(0,250),location.href])"));
    });
    const send=(op)=>worker.run("chrome.tabs.sendMessage("+tab+",{op:"+JSON.stringify(op)+",target:'ko'},{frameId:0})");
    if (autoModrinth) {
      await worker.run("chrome.storage.local.set({settings:{auto:true,sites:{},all:false,langs:[]}})");
      const popupURL="chrome-extension://"+id+"/popup.html";
      const origins={origins:["*://modrinth.com/*"]};
      const granted=()=>worker.run("chrome.permissions.contains("+JSON.stringify(origins)+")");
      assert.equal(await granted(),false,"Modrinth already granted in test profile");
      const processes=await control.call("SystemInfo.getProcessInfo");
      const pid=processes.processInfo.find(p=>p.type==="browser").id;
      async function clickPermissionButton(action) {
        const {stdout}=await promisify(execFile)("powershell.exe",["-NoProfile","-ExecutionPolicy","Bypass","-File",path.join(root,"tests/permission.ps1"),String(pid),action],{windowsHide:true,encoding:"utf8",timeout:25000});
        console.log(stdout.trim());
      }
      await page.call("Page.bringToFront");
      async function submitPolicy() {
        await clickPermissionButton("open");
        const popupTarget=await until(async()=>(await targets()).find(t=>t.url===popupURL),"No toolbar popup");
        const popup=await connect(popupTarget.webSocketDebuggerUrl);
        await until(()=>popup.run("document.querySelector('#site')?.textContent==='modrinth.com'"),"Popup did not identify Modrinth");
        assert.equal(await popup.run("document.querySelector('#auto').checked"),false);
        await popup.run("document.querySelector('#auto').click()");
        assert.equal(await popup.run("document.querySelector('#policy').value"),"always");
        const point=await popup.run("(()=>{const b=document.querySelector('button[type=submit]'); b.scrollIntoView({block:'center'}); const r=b.getBoundingClientRect(); return {x:r.left+r.width/2,y:r.top+r.height/2}})()");
        for (const type of ["mousePressed","mouseReleased"])
          await popup.call("Input.dispatchMouseEvent",{type,...point,button:"left",clickCount:1});
        popup.close();
        return popupTarget.id;
      }
      const declined=await submitPolicy();
      await clickPermissionButton("decline");
      assert.equal(await granted(),false);
      assert.equal(await worker.run("chrome.storage.local.get('settings').then(r=>Object.keys(r.settings.sites).length)"),0);
      assert.equal(await worker.run("calls.length"),0);
      await control.call("Target.closeTarget",{targetId:declined}).catch(()=>{});
      const accepted=await submitPolicy();
      await clickPermissionButton("allow");
      await until(granted,"Permission missing after native Allow");
      assert.equal(await worker.run("chrome.permissions.contains({origins:['https://*/*']})"),false);
      await until(()=>worker.run("chrome.storage.local.get('settings').then(r=>r.settings?.sites?.['modrinth.com']?.policy==='always' && !r.settings.all)"),"Site policy was not saved");
      await control.call("Target.closeTarget",{targetId:accepted}).catch(()=>{});
    } else {
      await worker.run("chrome.scripting.executeScript({target:{tabId:"+tab+"},files:['content.js']}).then(()=>true)");
      await send("toggle");
    }
    const marked=()=>page.run('Array.from(document.querySelectorAll(".project-card-summary")).some(a=>a.textContent.includes("번역 "))');
    await until(marked,"Page 3 cards were not translated");
    await until(()=>page.run('scrollY===0 && Array.from(document.querySelectorAll(".project-card-summary")).some(a=>a.getBoundingClientRect().top>innerHeight && a.textContent.includes("번역 "))'),"Below-fold cards did not translate before scrolling",20000);
    const first=await page.run('document.querySelector('+JSON.stringify(cards)+').pathname');
    await page.run('Array.from(document.querySelectorAll("button,a")).find(b=>b.getAttribute("aria-label")==="Next page" || b.textContent.trim()==="4").click()');
    await until(()=>page.run('new URL(location.href).searchParams.get("page")==="4"'),"Page 4 was not reached");
    await until(()=>page.run('document.querySelector('+JSON.stringify(cards)+')?.pathname !== '+JSON.stringify(first)),"Cards did not change");
    console.log("Page 4:",JSON.stringify(await send("info")));
    await until(marked,"Page 4 cards were not translated",16000);
    if (autoModrinth) {
      const {targetId}=await control.call("Target.createTarget",{url:fixture.replace("page=3","page=4")});
      const fresh=await connect((await until(async()=>(await targets()).find(t=>t.id===targetId),"Missing new tab")).webSocketDebuggerUrl);
      await until(()=>fresh.run('Array.from(document.querySelectorAll(".project-card-summary")).some(a=>a.textContent.includes("번역 "))').catch(()=>false),"New tab failed to auto-translate",30000);
      fresh.close();
      console.log("Automatic translation passed on real Modrinth page 3, Next to page 4, and page 4 in a new tab. Below-fold cards translated at scrollY=0. API replies simulated.");
    } else {
      await send("toggle");
      await until(async()=>!(await marked()),"Page 4 did not restore");
      const oldDocument=await page.run("performance.timeOrigin");
      await page.call("Page.reload");
      await until(()=>page.run("performance.timeOrigin!=="+oldDocument+" && document.readyState==='complete' && document.querySelectorAll('.project-card-summary').length>0").catch(()=>false),"Direct page 4 did not load",30000);
      await worker.run("chrome.scripting.executeScript({target:{tabId:"+tab+"},files:['content.js']}).then(()=>true)");
      await send("toggle");
      await until(marked,"Direct page 4 manual translation failed",20000).catch(async e=>{
        throw Error(e.message+" "+JSON.stringify(await send("info"))+"; batches="+await worker.run("calls.length"));
      });
      console.log("Modrinth live pagination, restore, and direct page 4 translation passed using simulated API output");
    }
  } else if (headed) {
    await page.call("Page.bringToFront");
    if(process.argv.includes("--single-t")) await page.run(`(()=>{const img=new Image();img.src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==";Object.assign(img.style,{position:"fixed",left:"140px",top:"140px",width:"76px",height:"76px",background:"navy"});document.body.append(img)})()`);
    await worker.run("globalThis.clicks=0;chrome.contextMenus.onClicked.addListener(()=>clicks++)");
    await pause(400);
    const processes=await control.call("SystemInfo.getProcessInfo");
    const browserPid=processes.processInfo.find(p=>p.type==="browser").id;
    const {execFile}=await import("node:child_process");
    async function pressMenuT(){
      for(const type of ["mousePressed","mouseReleased"])
        await page.call("Input.dispatchMouseEvent",{type,x:175,y:175,button:"right",buttons:type==="mousePressed"?2:0,clickCount:1});
      const menu=await new Promise((yes,no)=>execFile("powershell.exe",["-NoProfile","-ExecutionPolicy","Bypass","-File",path.join(root,"tests/menu.ps1"),String(browserPid)],{windowsHide:true,timeout:25000,encoding:"utf8"},(err,out,stderr)=>err?no(Error(out+stderr+err.message)):yes(out)));
      assert.match(menu,/Accelerator = t/i);
      if(process.argv.includes("--single-t")) assert.doesNotMatch(menu,/after \d+ T press/);
      console.log(menu.trim());
    }
    await pressMenuT();
    await pause(700);
    console.log("Menu events",await worker.run("clicks"),"translation requests",await worker.run("calls.length"));
    await until(()=>page.run('document.querySelector("#one").textContent.startsWith("번역")'),"T did not activate the extension");
    await pressMenuT();
    await until(()=>page.run('document.querySelector("#one").textContent==="A small blue bird"'),"T did not restore the original");
    console.log("Actual Windows menu T translated and restored the page.");
  } else {
    const send=(op,extra={})=>worker.run("chrome.tabs.sendMessage("+tab+","+JSON.stringify({op,...extra})+",{frameId:0})");
    await worker.run("chrome.scripting.executeScript({target:{tabId:"+tab+"},files:['content.js']}).then(()=>true)");
    assert.equal((await send("info")).active,false);
    await send("toggle",{target:"ko"});
    const displays=sel=>page.run("document.querySelector("+JSON.stringify(sel)+").textContent.startsWith('번역')");
    await until(()=>displays("#one"),"missing translation");
    const first=await worker.run("calls.length");
    const sent=await worker.run("JSON.stringify(calls)");
    assert.doesNotMatch(sent,/private-form|private-hidden|private-editor|npm install/);
    await send("toggle",{target:"ko"});
    assert.equal(await page.run('document.querySelector("#one").textContent'),"A small blue bird");
    await send("toggle",{target:"ko"});
    await until(()=>displays("#two"),"cache replay failed");
    assert.equal(await worker.run("calls.length"),first);
    await page.run('document.body.insertAdjacentHTML("beforeend","<p id=added>New live content</p>")');
    await until(()=>displays("#added"),"dynamic article failed");
    await send("stop");
    await worker.run("chrome.storage.local.set({settings:{budget:0}})");
    const before=await worker.run("calls.length");
    await page.run('document.querySelector("#one").textContent="First uncached text"');
    await send("toggle",{target:"ko"});
    await until(async()=>(await send("info")).status.includes("상한"),"budget did not stop requests");
    assert.equal(await worker.run("calls.length"),before);
    await send("stop");
    await worker.run("chrome.storage.local.set({settings:{auto:true,all:true}})");
    await send("refresh");
    await until(()=>displays("#one"),"foreign-language auto policy failed");
    await page.run('history.pushState({}, "", "/login");');
    await until(async()=>!(await send("info")).active,"sensitive route did not stop translation");
    await page.run('history.pushState({}, "", "/article");');
    await until(()=>displays("#one"),"SPA auto-resume failed");
    await page.run('document.body.insertAdjacentHTML("beforeend","<input id=password type=password>")');
    await until(async()=>!(await send("info")).active,"Sensitive field did not pause translation");
    await page.run("document.querySelector('#password').remove()");
    await until(()=>displays("#one"),"Translation did not resume after a sensitive field disappeared");
    await worker.run("globalThis.mockError=true");
    await page.run('document.body.insertAdjacentHTML("beforeend","<p>A previously unseen error fixture</p>")');
    await until(async()=>(await send("info")).status.includes("제한"),"failure handling failed");
    const popupURL="chrome-extension://"+id+"/popup.html";
    await control.call("Target.createTarget",{url:popupURL,background:true});
    const popup=await connect((await find("page",popupURL)).webSocketDebuggerUrl);
    await until(()=>popup.run("!!document.querySelector('#activityPanel')?.ontoggle"),"Activity panel unavailable");
    const activity=await popup.run("chrome.storage.local.get('activity').then(r=>r.activity)");
    for (const [event,reason] of [["stop","manual"],["error","budget"],["stop","field"],["resume","field"],["error","rate_limit"]])
      assert.ok(activity.some(r=>r.event===event && r.reason===reason),"Missing "+event+" "+reason);
    assert.ok(activity.filter(r=>r.reason==="field").every(r=>!("host" in r || "tabId" in r)));
    assert.doesNotMatch(JSON.stringify(activity),/article|login|blue bird|fixture.example|시험용/);
    await popup.run("document.querySelector('#activityPanel').open=true");
    await until(()=>popup.run("document.querySelector('#activity').textContent.includes('요청이 너무 많음')"),"Missing failure in popup");
    await popup.run("document.querySelector('#clearActivity').click()");
    await until(()=>popup.run("document.querySelector('#activity').textContent==='기록이 없습니다.'"),"Activity did not clear");
    assert.equal((await popup.run("chrome.runtime.sendMessage({op:'clear'})")).ok,true);
    const view=await popup.run("chrome.runtime.sendMessage({op:'view',tabId:"+tab+"})");
    assert.equal(view.bytes,0);assert.ok(view.u.cost>0);assert.equal(view.info.host,"fixture.example");
    const values={model:"gpt-5.4-mini",target:"ko",auto:true,all:false,langs:[],cacheMB:2,budget:1};
    const ui=(op,extra={})=>popup.run("chrome.runtime.sendMessage("+JSON.stringify({op,tabId:tab,...extra})+")");
    await worker.run("globalThis.mockError=false");
    await until(()=>popup.run("document.querySelector('#model option[value=\"gpt-6.2-astra\"]')!==null"),"popup model settings did not load");
    await popup.run("document.getElementById('model').value='gpt-6.2-astra';document.getElementById('model').dispatchEvent(new Event('change'))");
    assert.deepEqual(await popup.run("Array.from(document.querySelector('#effort').options,o=>o.value)"),["default","low","medium","high","xhigh","max"]);
    assert.ok((await ui("save",{host:"fixture.example",values:{...values,model:"gpt-6.2-astra",effort:"none"},policy:"default"})).error);
    for(const effort of ["low","high"]){
      assert.ok((await ui("save",{host:"fixture.example",values:{...values,auto:false,model:"gpt-6.2-astra",effort},policy:"default"})).ok);
      await send("toggle",{target:"ko"});
      await until(()=>displays("#one"),"reasoning effort translation failed");
      assert.ok(await worker.run("calls.some(c=>c.model==='gpt-6.2-astra' && c.effort==="+JSON.stringify(effort)+")"),"effort missing or wrong cache hit");
      if (effort === "high") {
        const manual = {...values,auto:false,model:"gpt-6.2-astra",effort};
        const count = await worker.run("calls.length");
        assert.ok((await ui("save",{host:"fixture.example",values:{...manual,budget:2},policy:"default"})).ok);
        assert.ok(await displays("#one"),"Budget change restored a manual translation");
        assert.equal(await worker.run("calls.length"),count);
        await worker.run(`globalThis.cacheFailures=0;
          const transaction=IDBDatabase.prototype.transaction;
          IDBDatabase.prototype.transaction=function(stores,mode,...args){
            const tx=transaction.call(this,stores,mode,...args);
            if(mode==="readwrite" && stores.includes("rows")){
              cacheFailures++;
              queueMicrotask(()=>tx.abort());
            }
            return tx;
          };`);
        await page.run('document.body.insertAdjacentHTML("beforeend","<p id=storage>Text despite disk failure</p>")');
        await until(()=>displays("#storage"),"Cache failure discarded the translation");
        assert.ok(await worker.run("cacheFailures > 0"));
        await worker.run("IDBDatabase.prototype.transaction=transaction");
        await ui("clear");
        assert.ok((await ui("save",{host:"fixture.example",values:manual,policy:"default",noCache:true})).ok);
        await page.run('document.body.insertAdjacentHTML("beforeend","<p id=memory>New memory only text</p>")');
        await until(()=>displays("#memory"),"Cache preference stopped the session");
        assert.equal((await ui("view")).bytes,0);
        assert.ok((await ui("save",{host:"fixture.example",values:{...manual,budget:0},policy:"default"})).ok);
        const capped = await worker.run("calls.length");
        await page.run('document.body.insertAdjacentHTML("beforeend","<p>New text after budget change</p>")');
        await until(async()=>(await send("info")).status.includes("상한"),"New budget was not enforced");
        assert.equal(await worker.run("calls.length"),capped);
      }
      await send("stop");
    }
    await ui("clear");
    assert.equal((await ui("save",{host:"fixture.example",values,policy:"always",noCache:true})).ok,true);
    assert.equal(await worker.run("(async()=> (await chrome.scripting.getRegisteredContentScripts())[0].matches[0])()"),"*://fixture.example/*");
    await page.call("Page.reload");
    await until(()=>displays("#one"),"registered auto script failed after reload");
    await page.run("document.documentElement.lang='ko'; history.pushState({}, '', '/translated')");
    await until(()=>worker.run("chrome.storage.local.get('activity').then(r=>r.activity[0]?.reason==='target')"),"Target language not skipped");
    assert.equal((await send("info")).active,false);
    await page.run("document.documentElement.lang='en'");
    await until(()=>displays("#one"),"Page language changed without automatic resumption");
    await until(()=>worker.run("chrome.storage.local.get('activity').then(r=>r.activity[0]?.reason==='language' && r.activity[0]?.event==='resume')"),"Missing language recovery record");
    assert.equal((await ui("view")).bytes,0);
    const otherUrl = fixture.replace("fixture.example","other.example");
    await control.call("Target.createTarget",{url:otherUrl,background:true});
    const other = await connect((await find("page",otherUrl)).webSocketDebuggerUrl);
    const otherTab = await until(()=>worker.run("chrome.tabs.query({url:'*://other.example/*'}).then(t=>t.find(tab=>tab.status==='complete' && tab.url)?.id)"),"Second tab did not load");
    const toggled = await ui("toggle",{tabId:otherTab});
    assert.ok(!toggled.error,toggled.error);
    await until(()=>other.run('document.querySelector("#one")?.textContent.startsWith("번역")'),"Second manual tab did not translate");
    assert.equal((await ui("save",{host:"fixture.example",values,policy:"exclude",noCache:true})).ok,true);
    assert.equal((await send("info")).active,false);
    assert.ok(await other.run('document.querySelector("#one").textContent.startsWith("번역")'),"Unrelated tab was restored");
    await other.run('document.body.insertAdjacentHTML("beforeend","<p id=continued>More text after settings change</p>")');
    await until(()=>other.run('document.querySelector("#continued").textContent.startsWith("번역")'),"Unrelated session stopped");
    other.close();
    assert.ok((await ui("toggle")).error.includes("제외"));
    assert.equal(await worker.run("(async()=> (await chrome.scripting.getRegisteredContentScripts()).length)()"),0);
    // The host resolver maps this address to our local fixture. Real Modrinth
    // summaries can be just a few words, even when the UI stays in Korean.
    const listing="http://modrinth.com:"+server.address().port+"/discover/mods?m=100&page=3";
    await page.call("Page.navigate",{url:listing});
    await until(()=>page.run("location.href==="+JSON.stringify(listing)+" && !!document.querySelector('#one')").catch(()=>false),"Local Modrinth fixture unavailable");
    await page.run("document.documentElement.lang='ko-KR'");
    await worker.run("chrome.scripting.executeScript({target:{tabId:"+tab+"},files:['content.js']}).then(()=>true)");
    assert.equal((await ui("save",{host:"modrinth.com",values,policy:"always",noCache:true})).ok,true);
    await until(async()=>(await send("info")).active,"Modrinth summary translation did not start");
    const beforeMixed=await worker.run("calls.length");
    const firstEnglish="Leave the mark!";
    const nextEnglish="Open your world. Let friends hop in.";
    const newCalls=()=>worker.run("calls.slice("+beforeMixed+").flatMap(c=>c.items)");
    await page.run(`document.body.insertAdjacentHTML("beforeend",'<section><p>모드 검색 결과</p><p class=project-card-summary id=summary>한국어 모드 설명입니다.</p><p hidden class=project-card-summary>${firstEnglish}</p><p class=project-card-summary>Minecraft NeoForge 모드를 사용하는 방법을 안내합니다.</p></section>')`);
    await pause(200);
    assert.deepEqual(await newCalls(),[]);
    assert.equal((await send("info")).active,true);
    const summary=text=>page.run("document.querySelector('#summary').textContent="+JSON.stringify(text));
    await summary(firstEnglish);
    await until(()=>displays("#summary"),"English description missed after Korean page check");
    assert.deepEqual(await newCalls(),[{text:firstEnglish,context:""}]);
    await page.run(`history.pushState({}, '', '?m=100&page=4'); document.querySelector('#summary').replaceWith(Object.assign(document.createElement('p'),{id:'summary',className:'project-card-summary',textContent:${JSON.stringify(nextEnglish)}}))`);
    await until(()=>page.run('document.querySelector("#summary").textContent==="번역 '+nextEnglish+'"'),"Replacement English description missed");
    assert.deepEqual(await newCalls(),[{text:firstEnglish,context:""},{text:nextEnglish,context:""}]);
    assert.equal(await displays("#one"),false);
    await until(()=>worker.run("chrome.storage.local.get('activity').then(r=>r.activity[0]?.reason==='modSummaries')"),"Missing summary translation record");
    await page.run('document.body.insertAdjacentHTML("beforeend","<input id=password type=password>")');
    await until(async()=>!(await send("info")).active,"Sensitive field did not stop summary translation");
    await summary(firstEnglish);
    await pause(250);
    assert.equal((await newCalls()).length,2);
    await page.run("document.querySelector('#password').remove()");
    await until(()=>displays("#summary"),"Mixed translation did not resume after password removal");
    await send("toggle",{target:"ko"});
    await summary(nextEnglish);
    await pause(250);
    assert.equal((await newCalls()).length,3,"User's original view was undone");
    assert.equal(await displays("#summary"),false);
    await send("refresh");
    await until(()=>displays("#summary"),"English description missed during initial scan");
    assert.equal((await newCalls()).length,4);
    await page.run("document.documentElement.lang='en'");
    await until(()=>displays("#one"),"Page language changed without automatic resumption");
    await until(()=>worker.run("chrome.storage.local.get('activity').then(r=>r.activity[0]?.reason==='language' && r.activity[0]?.event==='resume')"),"Missing language recovery record");
    assert.equal((await newCalls()).filter(i=>i.text===nextEnglish).length,2,"Late lang update resent a translated description");
    console.log("Korean UI, delayed and replaced English descriptions, privacy, restoration and language changes passed.");
    console.log("Saved site policy, persistent registration, automatic translation after reload, no-disk site, exclusion and removal of registration passed.");
    console.log("Automatic translation off by default, manual toggle, restore, exclusions, cache replay, dynamic DOM, cost cap, SPA navigation, sensitive page blocking, API failure, cache clear passed.");
  }
}

