// Only a digest and the translated text are saved. The byte limit includes a per-row allowance.
const utf8 = new TextEncoder();
let opening, epoch = 0;
function database() {
  if (!opening) opening = new Promise((resolve, reject) => {
    const req = indexedDB.open("translated-text", 1);
    req.onupgradeneeded = () => {
      const rows = req.result.createObjectStore("rows", {keyPath:"key"});
      rows.createIndex("time", "time");
      req.result.createObjectStore("meta");
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => { opening = null; reject(req.error); };
  });
  return opening;
}
export async function keyOf(parts) {
  const bytes = await crypto.subtle.digest("SHA-256", utf8.encode(JSON.stringify(parts)));
  return Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, "0")).join("");
}
export const cacheEpoch = () => epoch;
export async function lookup(keys) {
  const db = await database();
  const rows = db.transaction("rows").objectStore("rows");
  return Promise.all(keys.map(key => new Promise((resolve,reject) => {
    const req = rows.get(key);
    req.onsuccess = () => resolve(req.result?.value);
    req.onerror = () => reject(req.error);
  })));
}
export async function changeCache(entries, maxMB, expected = epoch, clear = false) {
  if (clear) epoch++;
  const db = await database();
  if (!clear && expected !== epoch) return;
  return new Promise((resolve, reject) => {
    const tx = db.transaction(["rows","meta"],"readwrite");
    tx.oncomplete = resolve;
    tx.onerror = tx.onabort = () => reject(tx.error || Error("저장 공간 오류"));
    const rows = tx.objectStore("rows"), meta = tx.objectStore("meta");
    if (clear || !maxMB) { rows.clear(); meta.put(0,"bytes"); return; }
    const read = meta.get("bytes");
    read.onsuccess = () => {
      let total = read.result || 0, pos = 0;
      const limit = maxMB * 1048576;
      function next() {
        if (pos >= entries.length) {
          if (total <= limit) { meta.put(total,"bytes"); return; }
          const scan = rows.index("time").openCursor();
          scan.onsuccess = () => {
            const cur = scan.result;
            if (total <= limit || !cur) { meta.put(Math.max(0,total),"bytes"); return; }
            total -= cur.value.bytes;
            cur.delete(); cur.continue();
          };
          return;
        }
        const [key, value] = entries[pos++], bytes = utf8.encode(value).length + 192;
        const old = rows.get(key);
        old.onsuccess = () => {
          total += bytes - (old.result?.bytes || 0);
          rows.put({key,value,bytes,time:Date.now()});
          next();
        };
      }
      next();
    };
  });
}
export async function cacheBytes() {
  const db = await database();
  return new Promise((resolve,reject) => {
    const req = db.transaction("meta").objectStore("meta").get("bytes");
    req.onsuccess = () => resolve(req.result || 0);
    req.onerror = () => reject(req.error);
  });
}

