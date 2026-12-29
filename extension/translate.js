import {models, settings} from "./policy.js";
import {keyOf, lookup, changeCache, cacheEpoch} from "./cache.js";

const host = "local.brave_page_translate";
const encoder = new TextEncoder();
const stopped = () => new Error("번역을 멈췄습니다.");
let accounting = Promise.resolve();
function serialized(fn) {
  const result = accounting.then(fn);
  accounting = result.catch(() => {});
  return result;
}
export async function usage() {
  const {ledger} = await chrome.storage.local.get("ledger");
  return ledger || {input:0, output:0, cached:0, cost:0, held:0, unknown:0};
}
function price(rate, input, output, cached = 0, write = 0) {
  return ((input - cached - write) * rate.input + cached * rate.cached +
    write * (rate.write || rate.input) + output * rate.output) / 1e6;
}
function reserve(amount, signal) {
  return serialized(async () => {
    if (signal.aborted) throw stopped();
    const [u, s] = await Promise.all([usage(), settings()]);
    if (u.cost + u.held + amount > s.budget)
      throw Object.assign(Error("예상 비용이 사용 상한에 닿았습니다. 설정에서 누적 비용과 상한을 확인하세요."),{code:"budget"});
    u.held += amount;
    await chrome.storage.local.set({ledger:u});
  });
}
function settle(amount, model, result, outputError) {
  return serialized(async () => {
    const u = await usage(), n = result.usage;
    const known = n && [n.input,n.output,n.cached,n.write ?? 0].every(v => Number.isSafeInteger(v) && v >= 0) &&
      n.cached + (n.write ?? 0) <= n.input;
    if (known) {
      u.input += n.input; u.output += n.output; u.cached += n.cached;
      u.cost += price(models[model], n.input, n.output, n.cached, n.write || 0);
    } else if (result.code === "uncertain" || !result.error || outputError || n != null) {
      u.unknown += amount;
      await chrome.storage.local.set({ledger:u}); // Unknown charges keep their reservation across restarts.
      return false;
    }
    u.held = Math.max(0, u.held - amount);
    await chrome.storage.local.set({ledger:u});
    return known;
  });
}
export function nativeRequest(msg, signal) {
  return new Promise(resolve => {
    const id = crypto.randomUUID();
    let port, sent = false, done = false;
    const finish = value => {
      if (done) return;
      done = true;
      signal?.removeEventListener("abort", abort);
      clearTimeout(timer);
      port?.disconnect();
      resolve(value);
    };
    const abort = () => finish({error:"요청이 중단되었습니다.",code:sent ? "uncertain" : "invalid"});
    const timer = setTimeout(abort, msg.op === "translate" ? 615000 : 45000);
    if (signal?.aborted) return abort();
    try {
      port = chrome.runtime.connectNative(host);
      signal?.addEventListener("abort", abort, {once:true});
      port.onMessage.addListener(reply => {
        if (reply.id === id) finish(reply);
      });
      port.onDisconnect.addListener(() => {
        const message = chrome.runtime.lastError?.message || "";
        const missing = /not found|forbidden|not registered|failed to start/i.test(message);
        finish({error:"로컬 프로그램에 연결할 수 없습니다. install.cmd를 실행했는지 확인하세요.",
          code:missing || !sent ? "invalid" : "uncertain"});
      });
      port.postMessage({...msg,id});
      sent = true;
    } catch { finish({error:"로컬 프로그램을 시작할 수 없습니다.",code:"invalid"}); }
  });
}

const queue = [];
let running = 0;
function drain() {
  while (running < 4 && queue.length) {
    const {task,resolve,reject} = queue.shift();
    running++;
    Promise.resolve().then(task).then(resolve,reject).finally(() => { running--; drain(); });
  }
}
function schedule(task) {
  return new Promise((resolve,reject) => { queue.push({task,resolve,reject}); drain(); });
}
function check(items) {
  if (!Array.isArray(items) || !items.length || items.length > 16 ||
      items.some(i => !i || typeof i.text !== "string" || !i.text.length || i.text.length > 2000 ||
                          typeof i.context !== "string" || i.context.length > 240) ||
      items.reduce((n,i) => n+i.text.length+i.context.length,0) > 8000)
    throw Error("번역 묶음의 크기를 확인할 수 없습니다.");
}
async function requestOnce(s,items,signal) {
  const chars = items.reduce((n,i) => n+i.text.length,0);
  const rate = models[s.model];
  const headroom = {none:0,minimal:512,low:2048,medium:4096,high:8192,xhigh:16384,max:24576};
  const reasoning = headroom[s.effort] ?? (rate.efforts.length || s.model.startsWith("o3") ? 8192 : 0);
  const maxOutput = Math.min(32768, Math.max(256, Math.ceil(chars * 1.8) + items.length * 24) + reasoning);
  // Upper bound includes the host prompt, schema, message framing and JSON escaping.
  const maxInput = 3072 + 2 * encoder.encode(JSON.stringify(items)).length;
  const amount = price(rate,maxInput,maxOutput,0,rate.write ? maxInput : 0);
  await reserve(amount,signal);
  const reply = await nativeRequest({op:"translate",model:s.model,target:s.target,effort:s.effort,
    structured:rate.structured,items,maxOutput},signal);
  // The installed host also uses "invalid" for rejected requests. Only these
  // specific messages mean a completed response could not be mapped to inputs.
  const outputError = reply.code === "invalid" && (reply.error === "번역 개수 또는 응답 형식이 맞지 않습니다." ||
    reply.error === "번역 응답 형식을 확인할 수 없습니다.");
  const known = await settle(amount,s.model,reply,outputError);
  if (reply.error && !outputError) throw Object.assign(Error(reply.error),{code:reply.code});
  if (!known) throw Object.assign(Error("번역 사용량을 확인할 수 없습니다."),{code:"uncertain"});
  if (outputError || !Array.isArray(reply.translations) || reply.translations.length !== items.length) return null;
  const markers = text => (text.match(/⟦L\d+⟧/gu) || []).sort().join("|");
  return reply.translations.map((value,i) =>
    typeof value === "string" && value.trim() && markers(value) === markers(items[i].text) ? value : null);
}

async function requestBatch(s,items,signal) {
  const batch = await requestOnce(s,items,signal);
  if (batch !== null) return batch;
  // A missing position shifts every following result. Discard the entire
  // ambiguous array; give each item at most one separately budgeted attempt.
  if (items.length === 1) return [null];
  const out = [];
  for (const item of items) {
    const single = await requestOnce(s,[item],signal);
    out.push(single?.[0] ?? null);
  }
  return out;
}

// A pending batch survives navigation only while another live document needs a result.
const pending = new Map();
export async function translate(s, items, scope, persist, signal) {
  check(items);
  if (signal.aborted) throw stopped();
  const generation = cacheEpoch();
  // Retain pre-upgrade disk hits for the original no-reasoning setting.
  const version = s.effort === "none" ? "v1" : "v2:" + s.effort;
  const keys = await Promise.all(items.map(i => keyOf([version,scope,s.model,s.target,i.context,i.text])));
  const useDisk = persist && s.cacheMB > 0;
  const found = useDisk ? await lookup(keys) : [];
  if (signal.aborted) throw stopped();
  const fresh = [], jobs = new Set(), owner = {controller:new AbortController(),users:0};
  const answers = keys.map((key,i) => {
    if (found[i] !== undefined) return found[i];
    const sharedKey = (useDisk ? "d" : "m") + key;
    let rec = pending.get(sharedKey);
    if (!rec || rec.owner.controller.signal.aborted) {
      let resolve, reject;
      const promise = new Promise((yes,no) => { resolve=yes; reject=no; });
      rec = {owner,promise,resolve,reject,key,sharedKey,item:items[i]};
      pending.set(sharedKey,rec); fresh.push(rec);
    }
    jobs.add(rec.owner);
    return rec.promise;
  });
  for (const j of jobs) j.users++;
  let released = false;
  function release() {
    if (released) return;
    released = true;
    for (const j of jobs) if (--j.users === 0) j.controller.abort();
  }
  signal.addEventListener("abort",release,{once:true});
  if (fresh.length) schedule(async () => {
    try {
      const out = await requestBatch(s,fresh.map(r=>r.item),owner.controller.signal);
      if (useDisk && !owner.controller.signal.aborted) {
        try {
          const current = await settings();
          if (!current.sites[scope]?.noCache && current.cacheMB)
            await changeCache(fresh.flatMap((r,i)=>out[i] === null ? [] : [[r.key,out[i]]]),current.cacheMB,generation);
        } catch {
          // The paid translation remains usable when local storage is unavailable.
        }
      }
      fresh.forEach((r,i) => r.resolve(out[i]));
    } catch (err) { fresh.forEach(r => r.reject(err)); }
    finally { for (const r of fresh) if (pending.get(r.sharedKey) === r) pending.delete(r.sharedKey); }
  });
  try { return await Promise.all(answers); }
  finally { signal.removeEventListener("abort",release); release(); }
}

