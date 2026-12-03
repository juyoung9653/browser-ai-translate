export {models} from "./models.js";
export const languages = {ko:"한국어", en:"영어", ja:"일본어", zh:"중국어", de:"독일어", fr:"프랑스어", es:"스페인어"};
export const defaults = {
  model:"gpt-5.4-mini", effort:"none", target:"ko", auto:false, all:false, langs:[], sites:{},
  cacheMB:20, budget:5
};
export async function settings() {
  return {...defaults, ...(await chrome.storage.local.get("settings")).settings};
}
export function hasAutoScope(s) {
  return s.all || s.langs.length > 0 || Object.values(s.sites).some(rule => rule.policy === "always");
}
export function webUrl(value) {
  try {
    const url = new URL(value);
    if (["http:", "https:"].includes(url.protocol)) return url;
  } catch {}
  return null;
}
export function sensitiveUrl(url) {
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  const names = /(?:^|[.-])(?:accounts?|auth|identity|sso|inbox|mail|webmail|drive|docs|bank(?:ing)?|mychart|patient|health|payment|wallet|checkout|pay|vault|password|admin|internal|intranet)(?:[.-]|$)/;
  const domains = /(?:^|\.)(?:paypal\.com|proton\.me|outlook\.(?:com|live\.com)|icloud\.com|1password\.com|bitwarden\.com|slack\.com|teams\.microsoft\.com|notion\.so|kbcard\.com|kbstar\.com|shinhan\.com|wooribank\.com|kakaobank\.com|toss\.im|go\.kr|gov|mil|local|lan|test|localhost)$/;
  let path = url.pathname;
  try { path = decodeURIComponent(path); } catch {}
  return !host.includes(".") || /^[\d.]+$/.test(host) || host.includes(":") || names.test(host) || domains.test(host) ||
    /(?:^|\/)(?:login|log-in|signin|sign-in|oauth|auth|account|profile|checkout|billing|inbox|private|medical|patient|admin|settings|password|결제|로그인)(?:[./_-]|$)/i.test(path);
}
export function automatic(s, url, lang, privatePage) {
  const rule = s.sites[url.hostname]?.policy;
  if (!s.auto || privatePage || sensitiveUrl(url) || rule === "exclude" || lang === s.target) return false;
  return rule === "always" || (!!lang && lang !== "und" && (s.all || s.langs.includes(lang)));
}
export const langCode = s => typeof s === "string" && /^[a-z]{2,3}(?:[-_]|$)/i.test(s) ? s.toLowerCase().split(/[-_]/)[0] : "";

