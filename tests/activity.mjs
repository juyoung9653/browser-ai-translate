// Run the real worker message handler with only extension APIs stubbed.
import assert from "node:assert/strict";
import {defaults, automatic, webUrl} from "../extension/policy.js";
const host = "fixture.example", url = "https://fixture.example/story?secret#part";
const site = {policy:"always"}, tab = {id:7,url,incognito:false};
const page = {id:"id",url,tab,frameId:0}, popup = {id:"id",url:"chrome-extension://id/popup.html"};
const data = {settings:{...defaults,auto:true,sites:{[host]:site}}};
let worker, writes = 0, full = false;
const ignore = {addListener(){}};
globalThis.chrome = {
  storage:{local:{
    async get(keys) {
      return structuredClone(Object.fromEntries([].concat(keys).map(k=>[k,data[k]])));
    },
    async set(values) {
      if (values.activity && full) throw Error("No space");
      if (values.activity) writes++;
      Object.assign(data,structuredClone(values));
    },
    async remove(key) { delete data[key]; }
  }},
  runtime:{id:"id",getURL:()=>popup.url,onMessage:{addListener(f){ worker=f; }},
    onInstalled:ignore,onStartup:ignore,onConnect:ignore},
  tabs:{onUpdated:ignore,async get(){return tab;},async sendMessage(){},async detectLanguage(){return "und";}},
  permissions:{onAdded:ignore,onRemoved:ignore,async request(){return true;},async contains(){return true;}},
  contextMenus:{onClicked:ignore},commands:{onCommand:ignore},
  action:{setBadgeText(){},setTitle(){},setBadgeBackgroundColor(){}},
  scripting:{async getRegisteredContentScripts(){return [];},async registerContentScripts(){}}
};
await import("../extension/worker.js");
const send = (msg,sender = page) => new Promise(resolve=>worker(msg,sender,resolve));
const log = (event,reason,extra = {},sender = page) =>
  send({op:"activity",event,reason,path:"/story",sensitive:false,...extra},sender);
const clear = () => send({op:"clearActivity"},popup);

for (const [reason,override,lang,path,sensitive] of [
  ["",{},"en","/",false], ["field",{},"en","/",true], ["private",{},"en","/login",true],
  ["target",{},"ko","/",true], ["disabled",{auto:false},"en","/",true],
  ["excluded",{sites:{[host]:{policy:"exclude"}}},"en","/",true],
  ["unknown",{sites:{}},"und","/",false], ["scope",{sites:{}},"de","/",false]
]) {
  const saved = data.settings;
  data.settings = {...saved,...override};
  const reply = await send({op:"hello",lang,path,sensitive});
  assert.equal(reply.skipReason,reason);
  assert.equal(reply.auto,automatic(data.settings,webUrl(new URL(path,url)),lang,sensitive));
  data.settings = saved;
}

// The mixed-language exception only applies to the public Modrinth mod list.
const modrinth = "modrinth.com", list = "/discover/mods";
const saved = data.settings;
for (const [path,override,incognito,sensitive,expected] of [
  [list,{},false,false,""], [list+"/",{},false,false,""],
  [list,{},false,true,"field"], [list,{},true,false,"private"],
  [list,{auto:false},false,false,"disabled"],
  [list,{sites:{},all:true,langs:["ko","en"]},false,false,"target"],
  [list,{sites:{[modrinth]:{policy:"exclude"}}},false,false,"excluded"],
  ["/discover/modpacks",{},false,false,"target"], ["/login",{},false,false,"private"]
]) {
  data.settings = {...saved,sites:{[modrinth]:site},...override};
  const response = await send({op:"hello",path,lang:"ko",sensitive},
    {...page,url:"https://modrinth.com"+path+"?m=100&page=3",tab:{...tab,incognito}});
  assert.equal(response.skipReason,expected);
  assert.equal(response.auto && response.summariesOnly,!expected);
}
data.settings = saved;
await Promise.all(Array.from({length:8},()=>log("start","auto",{body:"secret",error:"secret",host:"secret",key:"secret"})));
assert.equal(writes,1);
assert.deepEqual(data.activity,[{time:data.activity[0].time,event:"start",reason:"auto",tabId:7,host}]);
assert.ok(Number.isSafeInteger(data.activity[0].time));
for (const [event,reason] of [["start","__proto__"],["error",["batch"]],["autoOff","settings"],["secret","auto"]])
  await log(event,reason);
await log("stop","leave",{}, {...page,tab:{...tab,incognito:true}});
await log("stop","leave",{}, {...page,frameId:1});
await send({op:"clearActivity"});
assert.equal(writes,1);
assert.equal(data.activity.length,1);
await log("skip","private",{path:"/login"});
await log("stop","field",{sensitive:true});
await log("error","rate_limit",{sensitive:true,error:"secret"});
await log("stop","route",{}, {...page,url:"https://fixture.example/login"});
for (const item of data.activity.slice(0,4)) assert.deepEqual(Object.keys(item).sort(),["event","reason","time"]);
assert.equal(JSON.stringify(data).includes("secret"),false);

const other = {...page,url:"https://other.example/",tab:{id:8}};
await log("skip","target",{},other);
assert.equal(data.activity.length,5);
await log("start","manual",{},other);
assert.equal(data.activity[0].tabId,8);
assert.equal(data.activity[0].host,undefined);
full = true;
await log("stop","manual",{},other);
assert.equal(data.activity[0].event,"start");
full = false;
await log("stop","manual",{},other);
assert.equal(data.activity[0].event,"stop");

for (const auto of [false,true]) {
  const values = {...defaults,auto};
  assert.deepEqual(await send({op:"save",tabId:7,host,policy:"always",values},popup),{ok:true});
  assert.equal(data.activity[0].event,auto ? "autoOn" : "autoOff");
  assert.equal(data.activity[0].reason,"settings");
}
await clear();
await Promise.all(Array.from({length:105},(_,id)=>log("start","auto",{}, {...page,tab:{id}})));
assert.deepEqual(data.activity.map(r=>r.tabId),Array.from({length:100},(_,i)=>104-i));
await Promise.all([log("stop","route"),clear()]);
assert.equal(data.activity,undefined);
assert.equal(data.settings.auto,true);
console.log("Passed activity reasons, privacy, ordering, duplicate suppression, write failure, cap and clear.");
