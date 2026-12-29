// Runs in Chrome's isolated world, including when the toolbar injects it again.
(() => {
  "use strict";
  if (self !== top || !/^https?:$/.test(location.protocol) || globalThis.__pageTranslator) return;
  globalThis.__pageTranslator = true;

  const excluded = [
    "script", "style", "noscript", "template", "head", "svg", "math", "canvas", "iframe",
    "object", "embed", "audio", "video", "form", "input", "textarea", "select", "option",
    "datalist", "code", "pre", "kbd", "samp", "var", "tt", "[contenteditable]:not([contenteditable=false i])",
    "[role=textbox]", "[role=searchbox]", "[role=combobox]", "[role=spinbutton]", "[role=menuitemcheckbox][contenteditable]",
    ".notranslate", "[translate=no i]", "[hidden]", "[inert]", "[aria-hidden=true i]"
  ].join(",");
  const privateFields = "input[type=password i],input[autocomplete~=current-password i],input[autocomplete~=new-password i],input[autocomplete~=cc-number i],input[autocomplete~=one-time-code i]";
  const marker = /⟦L\d+⟧/gu;
  const commands = /(?:^|(?<=[\s("'“]))(?:(?:npm|pnpm|yarn) (?:install|i|add|remove|run)(?: [\w@./:-]+)?|git (?:status|add|commit|clone|pull|push|diff|checkout|switch|merge|fetch|log)|(?:npm|pnpm|yarn) (?:test|build|start)|(?:python3?|pip3?|cargo|docker) (?:-m|install|run|build|test|pull|ps))\b(?:[ \t]+(?:--?[\w-]+(?:=[\w./:@-]+)?|[\w@./:-]*[./:@-][\w@./:-]*|"[^"\n]*"|'[^'\n]*'))*/gu;
  const literals = /⟦L\d+⟧|`[^`\r\n]+`|(?:https?:\/\/|ftp:\/\/|www\.)[^\s<>"'`]+|[\w.+-]+@[\w.-]+\.[a-zA-Z]{2,}|(?:[a-zA-Z]:[\\/]|\\\\|(?:^|(?<=[\s("'=]))(?:[.~]{0,2}\/))[^\s<>"'`]+|\b(?:[\w.-]+\/)+[\w.@-]+|\b[\w.-]+\.(?:js|jsx|tsx?|py|rs|json|ya?ml|toml|html?|css|md|txt|sh|exe|dll|zip|pdf|png|jpe?g|svg|csv)\b|\$?\{\{?[^{}\s]{1,80}\}\}?|%[sdif]|\b(?:[a-z]+(?:[A-Z][A-Za-z0-9]*)+|[A-Za-z]+(?:_[A-Za-z0-9]+)+)\b/gu;
  let session = null;
  let route = location.href;
  let revision = 0;
  let status = "";
  let waitObserver, retryTimer, loadTimer;
  // Only changed, live text nodes need a strong reference for restoration.
  const painted = new Map();
  const watched = new Map();

  async function activity(event, reason, sensitive) {
    try {
      sensitive ??= pageInfo().sensitive;
      await chrome.runtime.sendMessage({op:"activity", event, reason, path:location.pathname, sensitive});
    } catch {} // Logging must not interrupt restoration, even during an extension reload.
  }

  // TreeWalker stays within one DOM tree. Visit each open shadow tree separately.
  function* trees(root) {
    const todo = [root];
    while (todo.length) {
      const tree = todo.pop();
      yield tree;
      if (tree.shadowRoot) todo.push(tree.shadowRoot);
      const walker = document.createTreeWalker(tree, NodeFilter.SHOW_ELEMENT);
      let el;
      while ((el = walker.nextNode())) if (el.shadowRoot) todo.push(el.shadowRoot);
    }
  }

  function pageLanguage() {
    return (document.documentElement?.lang || "").trim().toLowerCase().match(/^[a-z]{2,3}(?=$|[-_])/)?.[0] || "";
  }

  function pageInfo(scopes = session ? watched.keys() : trees(document)) {
    let sensitive = false;
    for (const tree of scopes) {
      if (tree.querySelector(privateFields)) { sensitive = true; break; }
    }
    return {lang:pageLanguage(), sensitive};
  }

  function mask(text) {
    const values = [];
    const token = value => {
      values.push(value);
      return "⟦L" + values.length + "⟧";
    };
    // Match commands and other literals in one pass to avoid masking a token twice.
    const masked = text.replace(protectedText, token);
    return {masked, values};
  }

  const protectedText = new RegExp(commands.source + "|" + literals.source, "gu");

  // 0 = no drawable text, 1 = reachable by scrolling, 2 = in the current viewport.
  function placement(node, styleCache) {
    if (!node.isConnected || node.ownerDocument !== document) return 0;
    const range = document.createRange();
    range.selectNodeContents(node);
    const rect = range.getBoundingClientRect();
    if (!rect.width || !rect.height) return 0;
    let {left,right,top,bottom} = rect;
    let viewLeft = Math.max(0,left), viewRight = Math.min(innerWidth,right);
    let viewTop = Math.max(0,top), viewBottom = Math.min(innerHeight,bottom);
    let fixed = false;
    let child = node;
    while (child) {
      const parent = child.parentNode;
      if (!child.assignedSlot && (parent?.shadowRoot ||
        (parent?.localName === "slot" && parent.assignedNodes().length))) return 0;
      const ancestor = child.assignedSlot || (parent instanceof ShadowRoot ? parent.host : child.parentElement);
      if (!ancestor) return 0;
      if (ancestor.localName === "details" && !ancestor.open && ancestor.querySelector(":scope > summary") !== child) return 0;
      let box = styleCache.get(ancestor);
      if (!box) {
        const css = getComputedStyle(ancestor);
        const hidden = ancestor.matches(excluded) || ancestor.isContentEditable ||
          css.display === "none" || css.visibility !== "visible" || css.opacity === "0" ||
          css.contentVisibility === "hidden" || /rect\(0px,? 0px,? 0px,? 0px\)/.test(css.clip) ||
          /^inset\((50|100)%\)$/.test(css.clipPath);
        const clips = !["html","body"].includes(ancestor.localName) && css.display !== "contents" && css.display !== "inline" &&
          (css.overflowX !== "visible" || css.overflowY !== "visible");
        box = {hidden, rect:clips ? ancestor.getBoundingClientRect() : null,
          x:css.overflowX, y:css.overflowY, fixed:css.position==="fixed" && !ancestor.offsetParent,
          direction:css.direction, writingMode:css.writingMode};
        styleCache.set(ancestor, box);
      }
      if (box.hidden) return 0;
      fixed ||= box.fixed;
      if (box.rect) {
        const clip = box.rect;
        if (box.x !== "visible") {
          viewLeft = Math.max(viewLeft,clip.left); viewRight = Math.min(viewRight,clip.right);
          if (box.x === "hidden" || box.x === "clip") {
            left=Math.max(left,clip.left); right=Math.min(right,clip.right);
          } else { left=clip.left; right=clip.right; }
        }
        if (box.y !== "visible") {
          viewTop = Math.max(viewTop,clip.top); viewBottom = Math.min(viewBottom,clip.bottom);
          if (box.y === "hidden" || box.y === "clip") {
            top=Math.max(top,clip.top); bottom=Math.min(bottom,clip.bottom);
          } else { top=clip.top; bottom=clip.bottom; }
        }
        if (right<=left || bottom<=top) return 0;
      }
      if (ancestor === document.documentElement) {
        if (fixed && (right<=0 || bottom<=0 || left>=innerWidth || top>=innerHeight)) return 0;
        if (!fixed && box.writingMode==="horizontal-tb" &&
            (bottom+scrollY<=0 || (box.direction==="ltr" && right+scrollX<=0))) return 0;
        return viewRight>viewLeft && viewBottom>viewTop ? 2 : 1;
      }
      child = ancestor;
    }
    return 0;
  }
  const eligible = (node, styles = new WeakMap()) => placement(node, styles) !== 0;

  function contextFor(node, styles) {
    // Read original adjacent text only. Reading a block's textContent could expose
    // hidden descendants, form contents, or our own earlier translations.
    function excerpt(candidate) {
      if (candidate?.nodeType !== Node.TEXT_NODE || !eligible(candidate, styles)) return "";
      const saved = painted.get(candidate);
      const original = saved?.shown === candidate.data ? saved.original : candidate.data;
      return original.length <= 4000 ? mask(original).masked.replace(marker, "…").trim().slice(0, 118) : "";
    }
    const context = [];
    for (const sibling of [node.previousSibling, node.nextSibling]) {
      if (!sibling) continue;
      const candidate = sibling.nodeType === Node.TEXT_NODE ? sibling :
        sibling.childNodes.length === 1 ? sibling.firstChild : null;
      const value = excerpt(candidate);
      if (value) context.push(value);
    }
    if (!context.length) {
      const block = node.parentElement?.closest("p,li,h1,h2,h3,h4,h5,h6,dt,dd,td,th,figcaption,blockquote");
      for (const adjacent of [block?.previousElementSibling, block?.nextElementSibling]) {
        if (!adjacent || !adjacent.matches("p,li,h1,h2,h3,h4,h5,h6,dt,dd,td,th,figcaption,blockquote")) continue;
        const walker = document.createTreeWalker(adjacent, NodeFilter.SHOW_TEXT);
        for (let i = 0; i < 12; i++) {
          const candidate = walker.nextNode();
          if (!candidate) break;
          const value = excerpt(candidate);
          if (value) { context.push(value); break; }
        }
      }
    }
    return context.join(" ").slice(0, 240);
  }

  function chunks(masked) {
    const result = [];
    let pos = 0;
    while (pos < masked.length) {
      let end = Math.min(masked.length, pos + 1800);
      if (end < masked.length) {
        const tail = masked.slice(pos + 900, end);
        const boundary = Math.max(tail.lastIndexOf("\n"), tail.lastIndexOf(" "));
        if (boundary >= 0) end = pos + 901 + boundary;
        const nearEnd = Math.max(pos, end - 24);
        const found = masked.slice(nearEnd, end).lastIndexOf("⟦");
        const open = found < 0 ? -1 : nearEnd + found;
        if (open >= pos && /^⟦L\d+⟧/.exec(masked.slice(open, open + 24))?.[0].length > end - open) end = open;
        if (/[\uD800-\uDBFF]/.test(masked[end - 1])) end--;
      }
      const raw = masked.slice(pos, end);
      const text = raw.trim();
      const left = text ? raw.indexOf(text) : 0;
      result.push({raw, text, left, value: null});
      pos = end;
    }
    return result;
  }

  function restoreNode(node) {
    const saved = painted.get(node);
    if (saved && node.data === saved.shown) node.data = saved.original;
    painted.delete(node);
  }

  function close() {
    const old = session;
    session = null;
    if (!old) return;
    clearTimeout(old.timer);
    clearTimeout(old.scrollTimer);
    clearTimeout(old.discoveryTimer);
    old.port?.disconnect();
  }

  function cancelWait() {
    waitObserver?.disconnect();
    waitObserver = null;
    clearTimeout(retryTimer);
    clearTimeout(loadTimer);
    removeEventListener("load", checkAfterLoad);
  }

  function stop(reason) {
    revision++;
    cancelWait();
    if (session || painted.size) activity("stop", reason, session?.sensitive || session?.passwordAdded || undefined);
    close();
    for (const node of painted.keys()) restoreNode(node);
    unwatchAll();
    status = "";
  }

  function fail(s, reason, code = "batch") {
    if (s !== session) return;
    activity("error", code);
    close();
    if (!painted.size) unwatchAll();
    status = String(reason || "번역 연결이 끊겼습니다.").slice(0, 400);
    chrome.runtime.sendMessage({op: "notice", error: status}).catch(() => {});
  }

  function apply(s, record) {
    const {node} = record;
    if (s !== session || s.seen.get(node) !== record) return;
    if (node.data !== record.original || !eligible(node)) { s.seen.delete(node); return; }
    const translated = record.parts.map(part => part.value).join("").replace(marker, token => record.values[Number(token.slice(2, -1)) - 1]);
    s.seen.set(node, {original: record.original});
    if (translated !== record.original) {
      painted.set(node, {original: record.original, shown: translated});
      node.data = translated;
    }
  }

  function deliver(s, job, translated) {
    const expected = job.text.match(marker) || [];
    const actual = typeof translated === "string" ? translated.match(marker) || [] : [];
    if (typeof translated !== "string" || !translated.trim() || expected.sort().join() !== actual.sort().join()) {
      // Leave the complete source node in place if any part cannot be safely reconstructed.
      if (!s.cache.has(job.key)) {
        s.skipped++;
        status = "기호나 응답이 맞지 않은 항목 " + s.skipped + "개는 원문을 유지했습니다.";
        if (s.skipped === 1) chrome.runtime.sendMessage({op:"notice",error:status}).catch(()=>{});
      }
      return false;
    }
    for (const {record, part} of job.listeners) {
      part.value = part.raw.slice(0, part.left) + translated.trim() + part.raw.slice(part.left + part.text.length);
      if (--record.remaining === 0) apply(s, record);
    }
    return true;
  }

  function receive(s, message) {
    if (s !== session || !checkPage(s)) return;
    if (message.error) return fail(s, message.error, message.reason);
    const batch = s.sent.get(message.id);
    if (!batch) return;
    try {
      if (!Array.isArray(message.translations) || message.translations.length !== batch.length) throw new Error("번역 결과 개수가 맞지 않습니다.");
      for (let i = 0; i < batch.length; i++) {
        const job = batch[i];
        const output = message.translations[i];
        const valid = deliver(s, job, output);
        s.pending.delete(job.key);
        s.cache.set(job.key, valid ? output : null);
        if (s.cache.size > 256) s.cache.delete(s.cache.keys().next().value);
      }
      s.sent.delete(message.id);
      schedule(s);
    } catch (error) { fail(s, error.message); }
  }

  // Yield elements too so empty or deeply nested components share the time budget.
  function* walk(root, filter) {
    const stack = [];
    function enter(tree) {
      stack.push({tree, walker: document.createTreeWalker(tree, filter)});
    }
    enter(root);
    if (root.shadowRoot) enter(root.shadowRoot);
    while (stack.length) {
      const {tree, walker} = stack[stack.length - 1];
      if (!tree.isConnected) { stack.pop(); continue; }
      if (!tree.contains(walker.currentNode)) walker.currentNode = tree;
      const node = walker.nextNode();
      if (!node) { stack.pop(); continue; }
      yield node;
      if (node.shadowRoot) enter(node.shadowRoot);
    }
  }

  function addRoot(s, root, changed = false) {
    if (!root?.isConnected) return;
    if (s.scans.has(root)) {
      if (changed) s.again.add(root);
      return;
    }
    if (s.scans.size >= 96) {
      // One fresh pass covers the overflow, including updates behind an old walker.
      s.scans.clear();
      s.again.clear();
      root = document.body;
    }
    if (root) s.scans.set(root, root.nodeType === Node.TEXT_NODE ? null : walk(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT));
  }

  function visibleFirst(s) {
    if (s !== session) return;
    const blocks = new Set();
    for (const y of [0.12, 0.36, 0.60, 0.84]) {
      for (const x of [0.22, 0.5, 0.78]) {
        const px = innerWidth * x, py = innerHeight * y;
        let hit = document.elementFromPoint(px, py);
        while (hit?.shadowRoot) {
          if (!watched.has(hit.shadowRoot)) inspectAdded(s, hit.shadowRoot);
          const inner = hit.shadowRoot.elementFromPoint(px, py);
          if (!inner || inner === hit || inner.getRootNode() !== hit.shadowRoot) break;
          hit = inner;
        }
        if (!hit || hit === document.body || hit === document.documentElement || hit.closest(excluded)) continue;
        const block = hit.closest("p,li,h1,h2,h3,h4,h5,h6,td,th,figcaption,blockquote") || hit;
        blocks.add(block);
      }
    }
    for (const block of blocks) {
      const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
      for (let i = 0; i < 24 && s.priority.size < 192; i++) {
        const node = walker.nextNode();
        if (!node) break;
        s.priority.add(node);
      }
    }
    schedule(s);
  }

  function nextNode(s) {
    if (s.priority.size) {
      const node = s.priority.values().next().value;
      s.priority.delete(node);
      return node;
    }
    while (s.scans.size) {
      const [root, walker] = s.scans.entries().next().value;
      if (root.isConnected && walker) {
        const node = walker.next().value;
        if (node) return node;
      }
      s.scans.delete(root);
      if (s.again.delete(root)) addRoot(s, root);
      if (!walker && root.isConnected) return root;
    }
    return null;
  }

  function prepare(s, node, styles, takeBelow) {
    if (node.nodeType !== Node.TEXT_NODE) {
      if (node.shadowRoot && !watched.has(node.shadowRoot)) inspectAdded(s, node.shadowRoot);
      return null;
    }
    const position = placement(node, styles);
    if (!position) {
      restoreNode(node);
      s.seen.delete(node);
      return null;
    }
    const saved = painted.get(node);
    if (saved?.shown === node.data || s.seen.get(node)?.original === node.data) return null;
    if (saved) painted.delete(node);
    if (!/\p{L}/u.test(node.data)) return null;
    // Modrinth localizes the interface independently of user-written summaries.
    // Short descriptions are often too short for reliable language detection.
    if (s.summariesOnly && (!node.parentElement?.closest(".project-card-summary") ||
        /\p{Script=Hangul}/u.test(node.data))) return null;
    if (position === 1 && !takeBelow) {
      s.below.add(node);
      return null;
    }
    s.below.delete(node);
    const {masked, values} = mask(node.data);
    const parts = chunks(masked);
    const record = {node, original: node.data, parts, values, next: 0, remaining: 0};
    for (const part of parts) {
      if (/\p{L}/u.test(part.text.replace(marker, ""))) record.remaining++;
      else part.value = part.raw;
    }
    s.seen.set(node, record.remaining ? record : {original: record.original});
    return record.remaining ? record : null;
  }

  function schedule(s) {
    if (s !== session || s.timer || s.sent.size >= 2) return;
    s.timer = setTimeout(() => {
      s.timer = 0;
      try { pump(s); } catch (error) { fail(s, error.message); }
    }, 0);
  }

  function pump(s) {
    if (s !== session || !checkPage(s)) return;
    const batch = [];
    const styles = new WeakMap();
    const contexts = new WeakMap();
    const end = performance.now() + 9;
    let size = 0, belowBatch = false;
    for (let steps = 0; steps < 180 && batch.length < 12 && (steps === 0 || performance.now() < end); steps++) {
      if (!s.current) {
        let node = nextNode(s);
        const takeBelow = !node && (!batch.length || belowBatch) && s.below.size > 0;
        if (takeBelow) {
          belowBatch = true;
          node = s.below.values().next().value;
          s.below.delete(node);
        }
        if (!node) break;
        s.current = prepare(s, node, styles, takeBelow);
        if (!s.current) continue;
      }
      const record = s.current;
      if (record.node.data !== record.original || !eligible(record.node, styles)) {
        s.seen.delete(record.node);
        s.current = null;
        continue;
      }
      const part = record.parts[record.next];
      if (part.value === null) {
        const {text} = part;
        if (!contexts.has(record)) contexts.set(record, s.summariesOnly ? "" : contextFor(record.node, styles));
        const context = contexts.get(record);
        const key = JSON.stringify([text, context]);
        const listener = {record, part};
        if (size + text.length + context.length > 5000) break;
        if (s.cache.has(key)) deliver(s, {key, text, listeners: [listener]}, s.cache.get(key));
        else if (s.pending.has(key)) s.pending.get(key).listeners.push(listener);
        else {
          const job = {text, context, key, listeners: [listener]};
          batch.push(job);
          s.pending.set(key, job);
          size += text.length + context.length;
        }
      }
      if (++record.next >= record.parts.length) s.current = null;
    }
    if (!checkPage(s)) return;
    if (batch.length) {
      if (!s.port) {
        openPort(s);
        activity("resume", "disconnected");
      }
      const id = ++s.sequence;
      s.sent.set(id, batch);
      s.port.postMessage({op: "batch", id, items: batch.map(({text, context}) => ({text, context}))});
    }
    if (s.current || s.priority.size || s.scans.size || s.below.size) schedule(s);
  }

  function checkPage(s) {
    if (session !== s) return false;
    if (location.href !== route) {
      routeChanged();
      if (session !== s) return false;
    }
    if (!s.sensitive && s.passwordAdded) {
      const {manual, target} = s;
      stop("field");
      if (manual) start(true, target);
      else waitForField();
      return false;
    }
    if (s.summariesOnly && pageLanguage() && pageLanguage() !== s.target) {
      // A late language update can broaden the same site session. Preserve its
      // pending requests and painted text instead of paying to translate twice.
      s.lang = pageLanguage();
      s.summariesOnly = false;
      addRoot(s, document.body, true);
      activity("resume", "language");
    }
    return true;
  }

  function openPort(s) {
    const port = s.port = chrome.runtime.connect({name: "page"});
    port.onMessage.addListener(msg => receive(s, msg));
    port.onDisconnect.addListener(() => {
      const reason = chrome.runtime.lastError?.message;
      if (s !== session || port !== s.port) return;
      // Brave may suspend an idle worker. Wake it only for new text, never
      // replay a batch whose usage or response is unknown.
      s.port = null;
      if (s.sent.size) fail(s, reason, "disconnected");
    });
    port.postMessage({op: "begin", manual:s.manual, path:location.pathname, sensitive:s.sensitive, lang:s.lang, summariesOnly:s.summariesOnly});
  }

  function start(manual, target, detectedLang, reason = manual ? "manual" : "auto", summariesOnly = false) {
    if (session) return;
    cancelWait();
    const scopes = [...trees(document)];
    const info = pageInfo(scopes);
    if (!manual && info.sensitive) {
      activity("skip", "field", true);
      waitForField();
      return;
    }
    const s = {manual, target, lang:info.lang || detectedLang || "", sensitive: info.sensitive, seen: new WeakMap(), scans: new Map(), again: new Set(), priority: new Set(),
      summariesOnly,
      below: new Set(), cache: new Map(), pending: new Map(), sent: new Map(), sequence: 0, skipped: 0, current: null, timer: 0, scrollTimer: 0};
    openPort(s);
    session = s;
    status = "";
    activity(["field","check","return","language"].includes(reason) ? "resume" : "start", summariesOnly ? "modSummaries" : reason, info.sensitive);
    for (const tree of scopes) watch(tree);
    discoverLater(s);
    addRoot(s, document.body);
    visibleFirst(s);
  }

  // Watch one blocking field at a time, including removal of a shadow host.
  // Once all fields are gone, ask the worker to check the current rules again.
  function waitForField() {
    waitObserver?.disconnect();
    for (const tree of trees(document)) {
      const field = tree.querySelector(privateFields);
      if (!field) continue;
      waitObserver = new MutationObserver(() => {
        if (!field.isConnected || !field.matches(privateFields)) waitForField();
      });
      waitObserver.observe(field, {attributes:true, attributeFilter:["type","autocomplete"]});
      for (let root = tree; root; root = root.host?.getRootNode())
        waitObserver.observe(root, {childList:true, subtree:true});
      return;
    }
    retryTimer = setTimeout(() => void refresh("field"), 150);
  }

  function checkAfterLoad() {
    loadTimer = setTimeout(() => void refresh("language"), 1000);
  }

  function waitForLanguage(lang, recheck) {
    function changed() {
      clearTimeout(retryTimer);
      if (pageLanguage() !== lang) retryTimer = setTimeout(() => void refresh("language"), 150);
    }
    waitObserver = new MutationObserver(changed);
    waitObserver.observe(document.documentElement, {attributes:true, attributeFilter:["lang"]});
    changed(); // The page may already have changed language while hello was pending.
    if (recheck) {
      if (document.readyState === "complete") checkAfterLoad();
      else addEventListener("load", checkAfterLoad, {once:true});
    }
  }

  async function refresh(reason = "auto") {
    const mark = ++revision;
    if (session || painted.size) return;
    cancelWait();
    try {
      const info = pageInfo();
      const reply = await chrome.runtime.sendMessage({op: "hello", path: location.pathname, ...info});
      if (mark !== revision || session || location.href !== route) return;
      if (typeof reply?.auto !== "boolean") throw Error();
      if (reply.auto && info.lang !== pageLanguage()) retryTimer = setTimeout(() => void refresh("language"), 150);
      else if (reply.auto) start(false, reply.target, reply.lang, reason, reply.summariesOnly);
      else if (reply.skipReason) {
        activity("skip", reply.skipReason, info.sensitive);
        if (reply.skipReason === "field") waitForField();
        else if (["target","unknown","scope"].includes(reply.skipReason)) {
          const mayChange = !info.lang || (reply.always && reply.skipReason === "target");
          waitForLanguage(info.lang, mayChange && reason !== "language" && reason !== "check");
        }
      }
    } catch {
      if (mark !== revision || session) return;
      activity("error", "check");
      if (reason !== "check") retryTimer = setTimeout(() => void refresh("check"), 500);
    }
  }

  function routeChanged() {
    if (route === location.href) return;
    const old = new URL(route), next = new URL(location.href);
    route = location.href;
    if (old.origin === next.origin && old.pathname === next.pathname && session) {
      // A fragment or numeric page change keeps the current listing and its observers.
      // Replaced card nodes reject stale replies in apply(); other navigations recheck policy.
      if (old.search === next.search || sameListing(old,next)) return;
    }
    stop("route");
    void refresh("route");
  }
  function sameListing(old, next) {
    for (const url of [old,next]) {
      const pages = url.searchParams.getAll("page");
      if (pages.length > 1 || (pages.length && !/^[1-9]\d*$/.test(pages[0]))) return false;
      url.searchParams.delete("page");
      url.searchParams.sort();
    }
    return old.search === next.search;
  }

  function removed(root, s) {
    if ((!painted.size && !s) || root.isConnected) return;
    function forget(node) { restoreNode(node); s?.seen.delete(node); s?.below.delete(node); }
    if (root.nodeType === Node.TEXT_NODE) return forget(root);
    for (const tree of trees(root)) {
      if (watched.has(tree)) {
        watched.get(tree).disconnect();
        watched.delete(tree);
      }
      const walker = document.createTreeWalker(tree, NodeFilter.SHOW_TEXT);
      let node;
      while ((node = walker.nextNode())) forget(node);
    }
  }

  function watch(tree) {
    if (watched.has(tree)) return;
    const observer = new MutationObserver(onChanges);
    observer.observe(tree, observation);
    watched.set(tree, observer);
  }

  function unwatchAll() {
    for (const observer of watched.values()) observer.disconnect();
    watched.clear();
  }

  function inspectAdded(s, root) {
    if (root.nodeType !== Node.ELEMENT_NODE && !(root instanceof ShadowRoot)) return;
    for (const tree of trees(root)) {
      if (tree instanceof ShadowRoot) watch(tree);
      if (!s.sensitive && !s.passwordAdded && (tree.matches?.(privateFields) || tree.querySelector(privateFields))) {
        s.passwordAdded = true;
      }
    }
  }

  // attachShadow() on an existing element produces no mutation in its outer
  // tree. Check for new roots in short slices only while translation is active.
  function discoverLater(s) {
    let hosts = null;
    let delay = 900;
    function slice() {
      if (s !== session) return;
      hosts ??= walk(document, NodeFilter.SHOW_ELEMENT);
      const end = performance.now() + 4;
      for (let i = 0; i < 500 && (i === 0 || performance.now() < end); i++) {
        const host = hosts.next().value;
        if (!host) {
          hosts = null;
          s.discoveryTimer = setTimeout(slice, delay);
          delay = Math.min(delay * 2, 8000);
          return;
        }
        if (host.shadowRoot && !watched.has(host.shadowRoot)) {
          delay = 900;
          inspectAdded(s, host.shadowRoot);
          addRoot(s, host);
          if (!checkPage(s)) return;
          schedule(s);
        }
      }
      s.discoveryTimer = setTimeout(slice, 100);
    }
    s.discoveryTimer = setTimeout(slice, 300);
  }

  function onChanges(records) {
    const s = session;
    for (const record of records) {
      if (!record.target.isConnected) continue;
      if (record.type === "childList") {
        for (const root of record.removedNodes) removed(root, s);
        if (s) {
          for (const root of record.addedNodes) {
            inspectAdded(s, root);
            addRoot(s, root);
          }
          // Changing distributed children can expose or hide slot fallback text.
          if (record.target.shadowRoot) addRoot(s, record.target, true);
        }
      } else {
        const node = record.target;
        if (record.type === "characterData") {
          if (painted.get(node)?.shown === node.data) continue;
          painted.delete(node);
          s?.seen.delete(node);
        }
        if (s) {
          if (!s.sensitive && node.matches?.(privateFields)) s.passwordAdded = true;
          const slotHost = record.attributeName === "slot" ? node.parentElement :
            record.attributeName === "name" && node.localName === "slot" ? node.getRootNode().host : null;
          addRoot(s, slotHost || node, true);
          if (!slotHost && record.type === "attributes" && (node.localName === "slot" || node.querySelector?.("slot"))) {
            addRoot(s, node.getRootNode().host, true);
          }
        }
      }
    }
    if (s && checkPage(s) && s.scans.size) schedule(s);
    if (!session && !painted.size) unwatchAll();
  }
  const observation = {subtree: true, childList: true, characterData: true, attributes: true,
    attributeFilter: ["hidden", "aria-hidden", "inert", "contenteditable", "class", "style", "role", "translate", "open", "slot", "name", "type", "autocomplete", "lang"]};
  addEventListener("scroll", () => {
    const s = session;
    if (!s || s.scrollTimer) return;
    s.scrollTimer = setTimeout(() => { s.scrollTimer = 0; visibleFirst(s); }, 160);
  }, {capture: true, passive: true});
  window.navigation?.addEventListener("currententrychange", routeChanged);
  addEventListener("popstate", routeChanged);
  addEventListener("hashchange", routeChanged);
  addEventListener("pagehide", () => stop("leave"));
  addEventListener("pageshow", event => { if (event.persisted) void refresh("return"); });
  chrome.runtime.onMessage.addListener((msg, sender, respond) => {
    if (sender.id !== chrome.runtime.id) return;
    switch (msg.op) {
      case "toggle":
        revision++;
        if (session || painted.size) stop("manual");
        else start(true, msg.target);
        break;
      case "stop": stop("settings"); break;
      case "restart":
        if (session?.manual) {
          stop("settings");
          start(true, msg.target, "", "settings");
        } else {
          stop("settings");
          void refresh("settings");
        }
        break;
      case "refresh": void refresh(); break;
      case "route": routeChanged(); break;
      case "info": break;
      default: return;
    }
    respond({active: !!session || painted.size > 0, ...pageInfo(), status});
  });
  void refresh();
})();
