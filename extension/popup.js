import {models,languages,hasAutoScope} from "./policy.js";
import {actions,reasons} from "./activity.js";
const $ = id => document.getElementById(id);
const tell = msg => { $("status").textContent = msg; };
const money = n => "$" + n.toFixed(4);
const langName = code => {
  try { return new Intl.DisplayNames(["ko"],{type:"language"}).of(code); } catch { return code; }
};
const effortNames = {default:"모델 기본값",none:"끄기 (none)",minimal:"최소 (minimal)",low:"낮음 (low)",medium:"보통 (medium)",high:"높음 (high)",xhigh:"매우 높음 (xhigh)",max:"최대 (max)"};
let accountModels;
function showEfforts(wanted) {
  const rate = models[$("model").value];
  const choices = rate?.efforts || [];
  $("modelRate").textContent = rate ? "100만 토큰당 입력 $"+rate.input+" · 출력 $"+rate.output : "";
  $("effort").replaceChildren(...["default",...choices].map(v=>new Option(effortNames[v],v)));
  $("effort").value = choices.includes(wanted) ? wanted : "default";
  $("effort").disabled = !choices.length;
}
function showModels(wanted,effort) {
  const ids = accountModels ?? Object.keys(models);
  $("model").replaceChildren(...ids.map(id=>new Option(id,id)));
  if (!ids.includes(wanted)) $("model").add(new Option(wanted+" (목록에 없음)",wanted));
  $("model").value = wanted;
  showEfforts(effort);
}
$("model").onchange = () => showEfforts($("effort").value);
for (const [key,name] of Object.entries(languages)) $("target").add(new Option(name,key));
let tabId, info, current, removed = new Set(), removedLangs = new Set();
async function call(op,extra = {}) {
  const out = await chrome.runtime.sendMessage({op,tabId,...extra});
  if (out?.error) throw Error(out.error);
  return out;
}
function removals(box, entries, selected) {
  box.replaceChildren();
  if (!entries.length) return;
  for (const [key,label] of entries) {
    const row = document.createElement("label"), check = document.createElement("input");
    row.className = "check"; check.type = "checkbox";
    check.onchange = () => check.checked ? selected.add(key) : selected.delete(key);
    row.append(check,document.createTextNode(label + " 삭제")); box.append(row);
  }
}
async function draw() {
  const {s,info:page,u,bytes,shortcut} = await call("view");
  current = s; info = page; removed.clear(); removedLangs.clear();
  $("site").textContent = info.host || "웹페이지 없음"; $("shortcut").textContent = shortcut;
  $("toggle").textContent = info.active ? "원문 복원" : "이 페이지 번역";
  $("toggle").disabled = !info.host || s.sites[info.host]?.policy === "exclude";
  tell(info.status || "");
  $("auto").checked = s.auto && hasAutoScope(s); $("all").checked = s.all;
  if (s.auto && !hasAutoScope(s) && !info.status) tell("저장된 자동 번역 대상이 없습니다. 사용할 사이트에서 자동 번역을 켜고 저장하세요.");
  $("policy").disabled = $("noCache").disabled = !info.host;
  $("policy").value = s.sites[info.host]?.policy || "default";
  $("noCache").checked = !!s.sites[info.host]?.noCache;
  $("thisLang").disabled = !info.lang || info.lang === "und";
  $("thisLang").checked = s.langs.includes(info.lang);
  $("langLabel").textContent = $("thisLang").disabled ? "페이지 언어를 확인할 수 없음" : langName(info.lang) + " 항상 번역";
  $("privacy").hidden = !info.sensitive;
  showModels(s.model,s.effort);
  for (const key of ["target","cacheMB","budget"]) $(key).value = s[key];
  $("usage").textContent = "누적 입력 " + u.input.toLocaleString() + " · 출력 " + u.output.toLocaleString() +
    " 토큰 · 예상 " + money(u.cost) + (u.held > 0.0000001 ? " · 진행 중 또는 사용량 미확인 예약 " + money(u.held) : "");
  $("size").textContent = "저장한 번역 " + (bytes / 1048576).toFixed(2) + " MiB";
  removals($("rules"), Object.entries(s.sites).map(([host,r])=>[host,host+" · "+({always:"항상 번역",default:"기본",exclude:"번역 제외"}[r.policy])+(r.noCache?" · 캐시 끔":"")]),removed);
  removals($("langs"), s.langs.map(l=>[l,langName(l)]),removedLangs);
  if (!s.langs.length && !Object.keys(s.sites).length) $("rules").textContent = "저장한 규칙이 없습니다.";
}
$("settings").onsubmit = async e => {
  e.preventDefault();
  const langs = new Set(current.langs);
  if (!$("thisLang").disabled) {
    if ($("thisLang").checked) langs.add(info.lang); else langs.delete(info.lang);
  }
  for (const lang of removedLangs) langs.delete(lang);
  const values = {model:$("model").value,effort:$("effort").value,target:$("target").value,auto:$("auto").checked,
    all:$("all").checked,langs:[...langs],cacheMB:$("cacheMB").valueAsNumber,budget:$("budget").valueAsNumber};
  const policy = $("policy").value;
  try {
    await call("save",{host:info.host,values,policy,noCache:$("noCache").checked,removeSites:[...removed]});
    await draw(); tell("설정을 저장했습니다.");
  } catch (err) { tell(err.message); }
};
for (const id of ["all","thisLang"]) $(id).onchange = () => { if ($(id).checked) $("auto").checked = true; };
$("auto").onchange = () => {
  if (!$("auto").checked) return;
  const hasLang = $("thisLang").checked || current.langs.some(l=>l!==info.lang && !removedLangs.has(l));
  const otherSite = Object.entries(current.sites).some(([h,r])=>h!==info.host && r.policy==="always" && !removed.has(h));
  if ($("all").checked || hasLang || otherSite || $("policy").value==="always") return;
  if (info.host && $("policy").value==="default" && !removed.has(info.host)) {
    $("policy").value="always";
    tell(info.host+"에서 자동 번역하려면 설정 저장을 누르세요.");
  } else {
    tell("자동 번역할 사이트나 언어를 선택한 뒤 저장하세요.");
  }
};
$("policy").onchange = () => { if ($("policy").value === "always") $("auto").checked = true; };
$("toggle").onclick = async () => {
  try { await call("toggle"); await draw(); } catch (e) { tell(e.message); }
};
$("clear").onclick = async () => {
  try { await call("clear"); $("size").textContent = "저장한 번역 0 MiB"; tell("캐시를 삭제했습니다."); } catch(e){ tell(e.message); }
};
const stamp = new Intl.DateTimeFormat("ko-KR",{dateStyle:"short",timeStyle:"medium",hour12:false});
function showActivity(rows = []) {
  $("clearActivity").disabled = !rows.length;
  $("activity").replaceChildren(...rows.map(({time,event,reason,tabId,host}) => {
    const row = document.createElement("p"), title = document.createElement("strong");
    let label = reasons[reason];
    if (event === "resume" && reason === "field") label = "민감한 입력란 사라짐";
    if (event === "resume" && reason === "disconnected") label = "번역 연결 복구";
    if (event === "error" && reason === "check") label = "자동 번역 조건 확인 실패";
    if (event === "stop" && reason === "manual") label = "직접 원문 복원";
    title.textContent = actions[event] + " · " + label;
    row.append(title,[stamp.format(time),tabId === undefined ? "" : "탭 "+tabId,host].filter(Boolean).join(" · "));
    return row;
  }));
  if (!rows.length) $("activity").textContent = "기록이 없습니다.";
}
$("activityPanel").ontoggle = async () => {
  if (!$("activityPanel").open) return;
  try { showActivity((await chrome.storage.local.get("activity")).activity); }
  catch { $("activity").textContent = "기록을 읽을 수 없습니다."; }
};
chrome.storage.local.onChanged.addListener(changes => {
  if (changes.activity && $("activityPanel").open) showActivity(changes.activity.newValue);
});
$("clearActivity").onclick = async () => {
  try { await call("clearActivity"); } catch { $("activity").textContent = "기록을 지우지 못했습니다."; }
};
$("api").onclick = async () => {
  $("api").disabled = true; $("apiState").textContent = "확인 중…";
  try { await call("status"); $("apiState").textContent = current.model + " 연결됨"; }
  catch (e) { $("apiState").textContent = e.message; }
  finally { $("api").disabled = false; }
};
async function loadModels() {
  if ($("reloadModels").disabled || !current) return;
  $("reloadModels").disabled = true;
  $("modelState").textContent = "이 키로 접근할 수 있는 모델을 확인하고 있습니다…";
  try {
    const result = await call("models");
    accountModels = result.models;
    showModels($("model").value,$("effort").value);
    $("modelState").textContent = "이 키의 번역 모델 "+accountModels.length+"개 · 날짜가 붙은 이름은 고정 버전입니다.";
  } catch (e) {
    $("modelState").textContent = e.message+" 현재 목록은 "+(accountModels ? "직전 조회 결과입니다." : "공식 문서 기준입니다.");
  } finally { $("reloadModels").disabled = false; }
}
$("reloadModels").onclick = loadModels;
$("modelPanel").ontoggle = () => { if ($("modelPanel").open && !accountModels) void loadModels(); };
$("keys").onclick = () => chrome.tabs.create({url:"brave://extensions/shortcuts"});
try { tabId = (await chrome.tabs.query({active:true,currentWindow:true}))[0].id; await draw(); }
catch (e) { tell(e.message); }

