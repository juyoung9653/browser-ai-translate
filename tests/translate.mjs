// Exercise the shipping worker translation path without Brave, a key, or a native host.
import assert from "node:assert/strict";
import {defaults} from "../extension/policy.js";
import {translate} from "../extension/translate.js";

let local, calls, respond;
globalThis.chrome = {
  storage:{local:{
    async get(k) { return {[k]:structuredClone(local[k])}; },
    async set(values) { Object.assign(local,structuredClone(values)); }
  }},
  runtime:{connectNative() {
    let callback;
    return {onMessage:{addListener(f) { callback=f; }}, onDisconnect:{addListener() {}}, disconnect() {},
      postMessage(m) {
        const texts = m.items.map(i=>i.text);
        calls.push(texts);
        if (calls.length > 20) throw Error("Unexpected retry loop");
        queueMicrotask(()=>callback({id:m.id,...respond(texts)}));
      }};
  }}
};
function setup(fn) { calls=[]; local={}; respond=fn; }
function run(texts, signal = new AbortController().signal) {
  return translate(defaults,texts.map(text=>({text,context:""})),"fixture.example",false,signal);
}
const usage = {input:20,output:6,cached:2};
const bad = {code:"invalid",error:"번역 개수 또는 응답 형식이 맞지 않습니다.",usage};
const ok = texts => ({translations:texts.map(t=>"번역 " + t),usage});
function charged(n) {
  const u = local.ledger;
  assert.equal(u.input,20*n); assert.equal(u.output,6*n); assert.equal(u.cached,2*n);
  assert.ok(Math.abs(u.cost - n*(18*0.75+2*0.075+6*4.50)/1e6) < 1e-12);
  assert.equal(u.held,0); assert.equal(u.unknown,0);
}

// A short/long positional result (or the old host rejecting it) identifies
// NO safe prefix. Ignore it, preserve dedup/order and skip just the bad leaf.
for (const broken of [bad, {translations:["wrong last"],usage}, {translations:Array(4).fill("wrong"),usage}]) {
  setup(texts=>texts.length > 1 ? broken : texts[0] === "bad" ? bad : ok(texts));
  assert.deepEqual(await run(["first","bad","last","first"]), ["번역 first",null,"번역 last","번역 first"]);
  assert.deepEqual(calls,[["first","bad","last"],["first"],["bad"],["last"]]);
  charged(4); // includes both malformed responses
}
setup(()=>bad);
assert.deepEqual(await run(["only"]),[null]);
assert.equal(calls.length,1); charged(1);
setup(()=>({translations:["ok","removed marker","  "],usage}));
assert.deepEqual(await run(["a","use ⟦L1⟧","c"]),["ok",null,null]);
assert.equal(calls.length,1); charged(1);

for (const code of ["key","quota","rate_limit","refusal","incomplete","uncertain","invalid"]) {
  // A real error during recovery must stop the remaining singletons.
  setup(texts=>texts.length > 1 ? bad : {code,error:"stop here",usage});
  await assert.rejects(run(["a","b","c"]),/stop here/);
  assert.equal(calls.length,2); charged(2);
}
for (const reply of [{...bad,code:"uncertain",usage:null}, {...bad,usage:null}, {...bad,usage:{...usage,write:21}}, {translations:[]}]) {
  setup(()=>reply);
  await assert.rejects(run(["a","b"]));
  assert.equal(calls.length,1);
  assert.ok(local.ledger.held > 0); assert.equal(local.ledger.unknown,local.ledger.held);
  assert.equal(local.ledger.cost,0);
}
setup(()=>{ local.settings={budget:0}; return bad; });
await assert.rejects(run(["a","b"]),/상한/);
assert.equal(calls.length,1); charged(1);

const abort = new AbortController();
setup(texts=>{ if (texts.length === 1) abort.abort(); return bad; });
await assert.rejects(run(["a","b","c"],abort.signal),/중단/);
assert.equal(calls.length,2); assert.equal(local.ledger.input,20);
assert.ok(local.ledger.held > 0); assert.equal(local.ledger.unknown,local.ledger.held);
console.log("Passed malformed batch isolation, matching, bounded attempts, fatal errors, cancellation and per-attempt accounting.");
