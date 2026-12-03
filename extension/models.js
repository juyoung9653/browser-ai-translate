// Standard short-context USD per million tokens, verified against OpenAI model pages on 2026-12-03.
// Keep exact aliases and snapshots: unknown future IDs need verified prices before spending.
export const models = Object.create(null);
const basic = ["low","medium","high"];
const extended = [...basic,"xhigh"];
const full = [...extended,"max"];
const withNone = ["none",...extended];
function register(ids, input, cached, output, efforts, structured = true, write = 0) {
  for (const id of ids.split(" ")) models[id] = {input,cached,output,efforts,structured,write};
}
register("gpt-5.4-mini gpt-5.4-mini-2026-03-17", 0.75,0.075,4.5,withNone);
register("gpt-6.2-astra gpt-6.2-astra-healthcare gpt-6.2-astra-law", 8,0.4,40,full,true,10);
register("gpt-6.2-sol gpt-6.2-sol-healthcare", 2,0.1,10,full,true,2.5);
register("gpt-6.1-terra", 1,0.05,5,["none",...full],true,1.25);
register("gpt-6.1-sol gpt-6.1-sol-healthcare", 2,0.1,10,full,true,2.5);
register("gpt-6-astra gpt-6-astra-healthcare gpt-6-astra-law", 10,1,50,full,true,12.5);
register("gpt-6-sol", 2,0.2,10,["none",...full],true,2.5);
register("gpt-6-luna", 0.1,0.01,0.5,["none",...full],true,0.125);
register("gpt-5.6-sol gpt-daybreak-blue-latest", 5,0.5,30,["none",...full]);
register("gpt-5.6-terra", 2,0.2,12,["none",...full]);
register("gpt-5.6-luna", 0.2,0.02,1.2,["none",...full]);
register("gpt-5.5 gpt-5.5-2026-04-23", 5,0.5,30,withNone);
register("gpt-5.5-pro gpt-5.5-pro-2026-04-23", 30,30,180,["medium","high","xhigh"]);
register("chat-latest", 5,0.5,30,[]);
register("gpt-5.4 gpt-5.4-2026-03-05", 2.5,0.25,15,withNone);
register("gpt-5.4-pro gpt-5.4-pro-2026-03-05", 30,30,180,["medium","high","xhigh"],false);
register("gpt-5.4-nano gpt-5.4-nano-2026-03-17", 0.2,0.02,1.25,withNone);
register("gpt-5.3-codex", 1.75,0.175,14,extended);
register("gpt-5.2 gpt-5.2-2025-12-11", 1.75,0.175,14,withNone);
register("gpt-5.2-pro gpt-5.2-pro-2025-12-11", 21,21,168,["medium","high","xhigh"],false);
register("gpt-5.1 gpt-5.1-2025-11-13", 1.25,0.125,10,["none",...basic]);
register("gpt-5 gpt-5-2025-08-07", 1.25,0.125,10,["minimal",...basic]);
register("gpt-5-mini gpt-5-mini-2025-08-07", 0.25,0.025,2,["minimal",...basic]);
register("gpt-5-nano gpt-5-nano-2025-08-07", 0.05,0.005,0.4,["minimal",...basic]);
register("gpt-5-pro gpt-5-pro-2025-10-06", 15,15,120,["high"]);
register("gpt-4.1 gpt-4.1-2025-04-14", 2,0.5,8,[]);
register("gpt-4.1-mini gpt-4.1-mini-2025-04-14", 0.4,0.1,1.6,[]);
register("gpt-4o gpt-4o-2024-08-06 gpt-4o-2024-11-20", 2.5,1.25,10,[]);
register("gpt-4o-mini gpt-4o-mini-2024-07-18", 0.15,0.075,0.6,[]);
register("o3 o3-2025-04-16", 2,0.5,8,basic);
register("o3-pro o3-pro-2025-06-10", 20,20,80,[]);
