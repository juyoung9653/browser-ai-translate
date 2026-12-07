// No source text or hit history is saved. The byte estimate includes row and index overhead.
const utf8 = new TextEncoder();
const rowAllowance = 192;
const countUses = (previous = 0, extra = 1) => Math.min(Number.MAX_SAFE_INTEGER, previous + extra);
let opening, epoch = 0;
function database() {
  if (!opening) opening = new Promise((resolve, reject) => {
    const req = indexedDB.open("translated-text", 2);
    req.onupgradeneeded = ({oldVersion}) => {
      const db = req.result;
      const rows = oldVersion ? req.transaction.objectStore("rows") : db.createObjectStore("rows", {keyPath:"key"});
      if (!oldVersion) db.createObjectStore("meta");
      else rows.deleteIndex("time");
      rows.createIndex("eviction", ["uses", "time"]);
      if (oldVersion) {
        // Historical hits weren't tracked. Keep the original time and give each row one use.
        const scan = rows.openCursor();
        scan.onsuccess = () => {
          const cur = scan.result;
          if (!cur) return;
          cur.update({...cur.value, uses:1});
          cur.continue();
        };
      }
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
function readRows(db, positions, results, track) {
  return new Promise((resolve,reject) => {
    const tx = db.transaction("rows", track ? "readwrite" : "readonly");
    tx.oncomplete = () => resolve(results);
    tx.onabort = () => reject(tx.error || Error("저장 공간 오류"));
    const rows = tx.objectStore("rows");
    for (const [key, indexes] of positions) {
      const req = rows.get(key);
      req.onsuccess = () => {
        const row = req.result;
        for (const i of indexes) results[i] = row?.value;
        if (row && track) {
          row.uses = countUses(row.uses, indexes.length);
          row.time = Date.now();
          rows.put(row);
        }
      };
    }
  });
}
export async function lookup(keys) {
  if (!keys.length) return [];
  const db = await database();
  const positions = new Map();
  keys.forEach((key, i) => {
    if (!positions.has(key)) positions.set(key, []);
    positions.get(key).push(i);
  });
  try {
    // Serialize with eviction, clearing and other hits so increments aren't lost.
    return await readRows(db, positions, new Array(keys.length), true);
  } catch {
    // A failed metadata write must not make an otherwise readable translation unavailable.
    return readRows(db, positions, new Array(keys.length), false);
  }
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
          const scan = rows.index("eviction").openCursor();
          scan.onsuccess = () => {
            const cur = scan.result;
            if (total <= limit || !cur) { meta.put(Math.max(0,total),"bytes"); return; }
            total -= cur.value.bytes;
            cur.delete(); cur.continue();
          };
          return;
        }
        const [key, value] = entries[pos++], bytes = utf8.encode(value).length + rowAllowance;
        const old = rows.get(key);
        old.onsuccess = () => {
          total += bytes - (old.result?.bytes || 0);
          rows.put({key,value,bytes,uses:countUses(old.result?.uses),time:Date.now()});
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

