import {settings, models, languages, automatic, sensitiveUrl, webUrl, langCode, hasAutoScope} from "./policy.js";
import {translate, nativeRequest, usage} from "./translate.js";
import {cacheBytes, changeCache} from "./cache.js";
import {clearActivity, failures, recordActivity} from "./activity.js";

const scripts = ["content.js"], pages = new Set();
const sitePattern = name => "*://" + name + "/*";
const globalPatterns = ["http://*/*","https://*/*"];
let updating = Promise.resolve();
function serial(fn) {
  const result = updating.then(fn);
  updating = result.catch(() => {});
  return result;
}
async function register() {
  const s = await settings();
  let matches = [];
  if (s.auto) {
    if ((s.all || s.langs.length) && await chrome.permissions.contains({origins:globalPatterns})) matches = globalPatterns;
    else {
      for (const [name,rule] of Object.entries(s.sites)) {
        if (rule.policy === "always" && await chrome.permissions.contains({origins:[sitePattern(name)]}))
          matches.push(sitePattern(name));
      }
    }
  }
  const registered = await chrome.scripting.getRegisteredContentScripts({ids:["auto"]});
  if (!matches.length) {
    if (registered.length) await chrome.scripting.unregisterContentScripts({ids:["auto"]});
  } else {
    const spec = {id:"auto",js:scripts,matches,runAt:"document_idle",allFrames:false};
    if (registered.length) await chrome.scripting.updateContentScripts([spec]);
    else await chrome.scripting.registerContentScripts([spec]);
  }
  return matches;
}
async function resumeTabs(matches) {
  if (!matches.length) return;
  // Brave can restore a tab before registration finishes. content.js runs once
  // per document, so a late injection also respects a recent original-view toggle.
  const tabs = await chrome.tabs.query({url:matches,discarded:false});
  await Promise.allSettled(tabs.filter(tab => !tab.incognito).map(tab =>
    chrome.scripting.executeScript({target:{tabId:tab.id},files:scripts})));
}
function startup() {
  return serial(register).then(resumeTabs).catch(console.error);
}
chrome.runtime.onInstalled.addListener(({reason}) => {
  chrome.contextMenus.removeAll(() => chrome.contextMenus.create({
    id:"toggle",title:"AI 페이지 번역 / 원문 복원 (&T)",contexts:["page","selection","link","image","video","audio","frame"],
    documentUrlPatterns:globalPatterns
  }));
  // Extensions loaded from the command line get "install" on each launch.
  if (reason === "install") return startup();
  serial(register).catch(console.error);
});
chrome.runtime.onStartup.addListener(startup);
chrome.permissions.onRemoved.addListener(() => serial(register).catch(console.error));
chrome.permissions.onAdded.addListener(() => serial(register).catch(console.error));
async function notice(id, message) {
  if (!Number.isInteger(id)) return;
  await Promise.allSettled([
    chrome.action.setBadgeText({tabId:id,text:message ? "!" : ""}),
    chrome.action.setTitle({tabId:id,title:message || "페이지 번역"}),
    chrome.action.setBadgeBackgroundColor({tabId:id,color:"#a43f25"})
  ]);
}
async function sendTab(id,msg) {
  return chrome.tabs.sendMessage(id,msg,{frameId:0});
}
chrome.tabs.onUpdated.addListener((id,change) => {
  if (change.url && webUrl(change.url)) sendTab(id,{op:"route"}).catch(()=>{});
});
function documentUrl(senderUrl, path) {
  const url = webUrl(senderUrl);
  if (url && typeof path === "string" && path.startsWith("/")) url.pathname = path;
  return url;
}
async function ensure(id) {
  try { return await sendTab(id,{op:"info"}); }
  catch {
    await chrome.scripting.executeScript({target:{tabId:id},files:scripts});
    return sendTab(id,{op:"info"});
  }
}
async function toggle(tab) {
  if (!tab?.id || !webUrl(tab.url)) throw Error("일반 웹페이지에서 실행하세요.");
  await ensure(tab.id);
  const s = await settings();
  const url = webUrl(tab.url);
  if (s.sites[url.hostname]?.policy === "exclude") throw Error("이 사이트는 번역 제외로 설정되어 있습니다.");
  await notice(tab.id,"");
  return sendTab(tab.id,{op:"toggle",target:s.target});
}
function trigger(tab) { toggle(tab).catch(e => notice(tab?.id,e.message)); }
chrome.contextMenus.onClicked.addListener((info,tab) => { if (info.menuItemId === "toggle") trigger(tab); });
chrome.commands.onCommand.addListener(async (name,tab) => {
  if (name === "toggle") trigger(tab || (await chrome.tabs.query({active:true,lastFocusedWindow:true}))[0]);
});
async function language(tabId, supplied) {
  return langCode(supplied) || langCode(await chrome.tabs.detectLanguage(tabId).catch(()=>""));
}
// A Korean Modrinth UI doesn't tell us the language of individual mod summaries.
// Only an explicit site rule can authorize this exception, never a language rule.
function modSummaries(s,url,lang) {
  return lang === "ko" && s.target === "ko" && url.hostname === "modrinth.com" &&
    /^\/discover\/mods\/?$/.test(url.pathname) && s.sites[url.hostname]?.policy === "always";
}
function canTranslate(s, {url, lang, privatePage, manual, summariesOnly}) {
  if (summariesOnly) return modSummaries(s,url,lang) && automatic(s,url,"",privatePage);
  return s.sites[url.hostname]?.policy !== "exclude" && (manual || automatic(s,url,lang,privatePage));
}
function skipReason(s,url,lang,incognito,field) {
  if (automatic(s,url,lang,incognito)) return field ? "field" : "";
  if (!s.auto) return "disabled";
  if (incognito || sensitiveUrl(url)) return "private";
  if (s.sites[url.hostname]?.policy === "exclude") return "excluded";
  if (lang === s.target) return "target";
  return lang && lang !== "und" ? "scope" : "unknown";
}
function sitePolicy(s, host) {
  const policy = s.sites[host]?.policy || "default";
  return policy === "always" && !s.auto ? "default" : policy;
}
chrome.runtime.onConnect.addListener(port => {
  const sender = port.sender, url = webUrl(sender?.url);
  if (port.name !== "page" || !url || sender.frameId !== 0 || !sender.tab || sender.id !== chrome.runtime.id)
    return port.disconnect();
  const controller = new AbortController();
  const page = {id:sender.tab.id,host:url.hostname,controller,ready:null,settings:null};
  pages.add(page);
  let busy = 0;
  const reply = msg => { if (!controller.signal.aborted) { try { port.postMessage(msg); } catch {} } };
  port.onDisconnect.addListener(() => { controller.abort(); pages.delete(page); });
  async function begin(msg) {
    const current = documentUrl(sender.url,msg.path);
    const privatePage = !!(msg.sensitive || sender.tab.incognito || sensitiveUrl(current));
    const [s,lang] = await Promise.all([settings(),language(page.id,msg.lang)]);
    page.settings ??= s; // A save during language detection may already have supplied newer settings.
    return {url:current,lang,privatePage,manual:!!msg.manual,summariesOnly:!!msg.summariesOnly};
  }
  port.onMessage.addListener(async msg => {
    if (msg.op === "begin" && !page.ready) { page.ready = begin(msg); page.ready.catch(()=>{}); return; }
    if (msg.op !== "batch" || !page.ready || !Number.isSafeInteger(msg.id) || busy >= 2) {
      reply({id:msg.id,error:"잘못된 번역 요청입니다."}); return;
    }
    busy++;
    try {
      const context = await page.ready, s = page.settings;
      if (!canTranslate(s,context)) throw Error("이 페이지에서는 번역이 꺼져 있습니다.");
      const persist = !context.privatePage && !s.sites[url.hostname]?.noCache;
      const translations = await translate(s,msg.items,url.hostname,persist,controller.signal);
      reply({id:msg.id,translations});
    } catch(e) {
      const reason = typeof e.code === "string" && Object.hasOwn(failures,e.code) ? e.code : "batch";
      reply({id:msg.id,error:e.message,reason});
      if (!controller.signal.aborted) await notice(page.id,e.message);
    } finally { busy--; }
  });
});
async function tabInfo(id) {
  const tab = await chrome.tabs.get(id);
  const url = webUrl(tab.url);
  if (!url) return {host:"",status:"일반 웹페이지에서 사용할 수 있습니다."};
  let info;
  try { info = await ensure(id); }
  catch { return {host:url.hostname,status:"이 페이지에는 접근할 수 없습니다."}; }
  const title = await chrome.action.getTitle({tabId:id});
  return {...info,lang:await language(id,info.lang),host:url.hostname,
    sensitive:info.sensitive || tab.incognito || sensitiveUrl(url),
    status:info.status || (title && title !== "페이지 번역" ? title : "")};
}
async function save(msg) {
  const s = await settings(), next = msg.values, tab = await chrome.tabs.get(msg.tabId);
  const host = webUrl(tab.url)?.hostname;
  const effort = next.effort ?? (next.model === s.model ? s.effort : "default");
  if (!Object.hasOwn(models,next.model) || !Object.hasOwn(languages,next.target) ||
      (effort !== "default" && !models[next.model].efforts.includes(effort)) ||
      !Number.isFinite(next.budget) || next.budget < 0 || next.budget > 100000 ||
      !Number.isInteger(next.cacheMB) || next.cacheMB < 0 || next.cacheMB > 500 ||
      !Array.isArray(next.langs) || next.langs.some(l=>!(/^[a-z]{2,3}$/).test(l)))
    throw Error("모델, 언어, 비용 상한과 캐시 크기를 확인하세요.");
  if (msg.host && msg.host !== host) throw Error("페이지가 바뀌었습니다. 설정 창을 다시 여세요.");
  const sites = {...s.sites};
  for (const name of msg.removeSites || []) delete sites[name];
  if (host && msg.host && !msg.removeSites?.includes(host)) {
    const policy = msg.policy;
    if (!["default","always","exclude"].includes(policy)) throw Error("사이트 설정을 확인하세요.");
    if (policy === "default" && !msg.noCache) delete sites[host];
    else sites[host] = {policy,noCache:!!msg.noCache};
  }
  const updated = {...s,model:next.model,effort,target:next.target,budget:next.budget,cacheMB:next.cacheMB,
    auto:!!next.auto,all:!!next.all,langs:Array.from(new Set(next.langs)),sites};
  if (!hasAutoScope(updated)) updated.auto = false;
  if (updated.auto && (updated.all || updated.langs.length) &&
      !await chrome.permissions.contains({origins:globalPatterns})) throw Error("언어별 자동 번역에는 웹사이트 접근 허용이 필요합니다.");
  if (updated.auto && host && sites[host]?.policy === "always" &&
      !await chrome.permissions.contains({origins:[sitePattern(host)]})) throw Error("이 사이트에 대한 접근을 허용하세요.");
  await chrome.storage.local.set({settings:updated});
  for (const page of pages) page.settings = updated;
  if (s.auto !== updated.auto || (next.auto && !updated.auto))
    await recordActivity(tab,{event:updated.auto ? "autoOn" : "autoOff",
      reason:next.auto && !updated.auto ? "empty" : "settings"});
  const translationChanged = s.model !== updated.model || s.effort !== effort || s.target !== updated.target;
  const globalRulesChanged = (s.auto && s.all) !== (updated.auto && updated.all) ||
    [...new Set([...s.langs,...updated.langs])].some(lang =>
      (s.auto && s.langs.includes(lang)) !== (updated.auto && updated.langs.includes(lang)));
  const changedSites = new Set([...Object.keys(s.sites),...Object.keys(sites)].filter(name =>
    sitePolicy(s,name) !== sitePolicy(updated,name)));
  const tabs = new Map(Array.from(pages,p=>[p.id,p]));
  if (host && !tabs.has(tab.id)) tabs.set(tab.id,{id:tab.id,host});
  await Promise.allSettled(Array.from(tabs.values(), async page => {
    if (!translationChanged && !globalRulesChanged && !changedSites.has(page.host)) return;
    const context = await page.ready;
    if (page.controller?.signal.aborted) return;
    const blocked = sites[page.host]?.policy === "exclude" || (context && !canTranslate(updated,context));
    if (context && !blocked && !translationChanged) return;
    page.controller?.abort();
    await sendTab(page.id,{op:blocked ? "stop" : "restart",target:updated.target});
    await notice(page.id,"");
  }));
  if (globalRulesChanged || changedSites.size) await register();
  if (s.cacheMB !== updated.cacheMB) await changeCache([],updated.cacheMB,undefined,updated.cacheMB === 0);
  return {ok:true};
}
chrome.runtime.onMessage.addListener((msg,sender,respond) => {
  if (sender.id !== chrome.runtime.id) return;
  (async () => {
    if (sender.tab && webUrl(sender.url) && sender.frameId === 0) {
      const url = documentUrl(sender.url,msg.path);
      if (msg.op === "hello") {
        const s = await settings();
        const lang = s.auto ? await language(sender.tab.id,msg.lang) : langCode(msg.lang);
        const summariesOnly = modSummaries(s,url,lang);
        const reason = skipReason(s,url,summariesOnly ? "" : lang,sender.tab.incognito,msg.sensitive);
        return {auto:!reason,skipReason:reason,target:s.target,lang,summariesOnly,always:s.sites[url.hostname]?.policy === "always"};
      }
      if (msg.op === "activity") {
        if (sensitiveUrl(webUrl(sender.url))) msg.sensitive = true;
        await recordActivity(sender.tab,msg,url);
        return {};
      }
      if (msg.op === "notice") { await notice(sender.tab.id,msg.error); return {}; }
    }
    if (sender.url !== chrome.runtime.getURL("popup.html")) throw Error("지원하지 않는 요청입니다.");
    switch (msg.op) {
      case "view": {
        const [s,info,u,bytes,commands] = await Promise.all([
          settings(),tabInfo(msg.tabId),usage(),cacheBytes(),chrome.commands.getAll()
        ]);
        return {s,info,u,bytes,shortcut:commands.find(c=>c.name==="toggle")?.shortcut || "미지정"};
      }
      case "toggle": return toggle(await chrome.tabs.get(msg.tabId));
      case "save": {
        // Brave can close the action popup while the user answers the permission prompt.
        // Request during the click gesture and finish saving in the worker.
        if (msg.values.auto) {
          const origins = msg.values.all || msg.values.langs.length ? globalPatterns :
            msg.host && msg.policy === "always" && !msg.removeSites?.includes(msg.host) ? [sitePattern(msg.host)] : [];
          if (origins.length && !await chrome.permissions.request({origins}))
            throw Error("웹사이트 접근을 허용해야 자동 번역을 켤 수 있습니다.");
        }
        return serial(()=>save(msg));
      }
      case "clear": await changeCache([],0,undefined,true); return {ok:true};
      case "clearActivity": await clearActivity(); return {ok:true};
      case "models": {
        const result = await nativeRequest({op:"models"});
        if (result.error) return result;
        if (!Array.isArray(result.models)) throw Error("모델 목록을 읽을 수 없습니다. 로컬 프로그램을 업데이트하세요.");
        return {models:result.models.filter(id=>Object.hasOwn(models,id)).sort()};
      }
      case "status": return nativeRequest({op:"status",model:(await settings()).model});
      default: throw Error("알 수 없는 요청입니다.");
    }
  })().then(respond,e=>respond({error:e.message || "작업을 마치지 못했습니다."}));
  return true;
});

