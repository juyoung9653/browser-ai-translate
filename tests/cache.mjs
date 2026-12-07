// Run in a temporary extension page so the test uses the browser's IndexedDB.
export async function checkCache() {
  function equal(actual, expected, label) {
    if (actual !== expected) throw Error(`${label}: expected ${expected}, got ${actual}`);
  }
  function open(version, upgrade) {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open("translated-text", version);
      req.onupgradeneeded = () => upgrade(req.result, req.transaction);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  async function rows() {
    const db = await open(2);
    try {
      const store = db.transaction("rows").objectStore("rows");
      equal(Array.from(store.indexNames).join(","), "eviction", "replaced time index");
      return await new Promise((resolve, reject) => {
        const req = store.getAll();
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
    } finally { db.close(); }
  }
  const keys = async () => (await rows()).map(row => row.key).join(",");
  const bytes = 193, mb = n => n * bytes / 1048576;
  const old = await open(1, (db, tx) => {
    const store = db.createObjectStore("rows", {keyPath:"key"});
    store.createIndex("time", "time");
    db.createObjectStore("meta");
    ["a", "b", "c"].forEach((key, i) => store.put({key,value:key.toUpperCase(),bytes,time:i+1}));
    tx.objectStore("meta").put(3 * bytes, "bytes");
  });
  old.close();
  const url = new URL("cache.js", location.href);
  const cache = await import(url.href);
  equal(await cache.cacheBytes(), 3 * bytes, "accounting after upgrade");
  equal((await rows()).map(r => `${r.key}:${r.value}:${r.uses}:${r.time}`).join(","),
    "a:A:1:1,b:B:1:2,c:C:1:3", "v1 rows migrated in place");
  url.search = "?reopen";
  const reopened = await import(url.href);

  const now = Date.now;
  let time = 10;
  Date.now = () => time;
  try {
    const [batch, other] = await Promise.all([
      cache.lookup(["a", "missing", "a"]), reopened.lookup(["a"])
    ]);
    equal(batch[0], "A", "migrated hit");
    equal(batch[1], undefined, "cache miss");
    equal(batch[2], "A", "duplicate hit");
    equal(other[0], "A", "second connection hit");
    const [a] = await rows();
    equal(a.uses, 4, "duplicate and concurrent hits accumulated");
    equal(a.time, 10, "last use refreshed");
    equal(await cache.cacheBytes(), 3 * bytes, "hits do not increase accounted size");

    time = 20;
    await cache.changeCache([["d", "D"]], mb(3));
    equal(await keys(), "a,c,d", "oldest of equally used rows evicted on insert");
    await reopened.changeCache([], mb(1));
    equal(await keys(), "a", "frequently used row survives newer rows on limit reduction");
    equal(await cache.cacheBytes(), bytes, "size after eviction");

    time = 30;
    await cache.changeCache([["e", "E"]], mb(3));
    time = 40;
    await cache.changeCache([["f", "F"]], mb(3));
    time = 50;
    await cache.lookup(["f"]);
    time = 60;
    await cache.lookup(["e"]);
    await reopened.changeCache([], mb(2));
    equal(await keys(), "a,e", "ties use last hit, not insertion time");

    const put = IDBObjectStore.prototype.put;
    let failures = 0;
    IDBObjectStore.prototype.put = function (...args) {
      const req = put.apply(this, args);
      if (this.name === "rows") {
        failures++;
        this.transaction.abort();
      }
      return req;
    };
    try {
      const [hit, miss] = await cache.lookup(["a", "missing"]);
      equal(hit, "A", "hit after accounting write aborts");
      equal(miss, undefined, "miss after accounting write aborts");
      equal(failures, 1, "usage write was attempted once");
      equal((await rows())[0].uses, 4, "aborted usage change rolled back");
    } finally { IDBObjectStore.prototype.put = put; }

    const generation = cache.cacheEpoch();
    await Promise.all([cache.lookup(["a"]), cache.changeCache([], 0, undefined, true)]);
    await cache.changeCache([["stale", "S"]], mb(2), generation);
    equal(await keys(), "", "clear and stale writes cannot restore rows");
    equal(await cache.cacheBytes(), 0, "size after clear");
  } finally { Date.now = now; }
  return true;
}
