// Studio user browsers survive an ephemeral cloakserve Chrome profile.
// Credentials stay in a private local store; never return their contents to the caller.
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, open, readFile, rename, rm, stat } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import http from 'node:http';

const pause = ms => new Promise(r => setTimeout(r, ms));
const originOf = value => { try { const u = new URL(value); return /^https?:$/.test(u.protocol) ? u.origin : null; } catch { return null; } };
const defaults = () => process.env.CLOAK_STATE_DIR || join(studioDataDir(), 'cloak-state');
/** Only the authenticated Studio user's stable fingerprint (`lv-*`) has saved browser state — every save / restore / "skipped a save" decision asks this. */
export const persistsState = id => /^lv-[a-z0-9-]+$/.test(id);
const cookieFields = ['name','value','domain','path','httpOnly','secure','sameSite','priority','sourceScheme','sourcePort','partitionKey'];
const stateMarker = '#genkiai-browser-state';
/** Page targets whose storage a snapshot reads (the hidden storage probes are not user pages). */
const isUserPage = t => t.type === 'page' && !!originOf(t.url) && !t.url.endsWith(stateMarker);

/** Every CDP call of a bind / flush races this budget: a call that never answers must not hold the archive lock. */
export const CDP_TIMEOUT_MS = 8000;
/** How long a hidden storage tab may take to land on the saved origin. */
export const STORAGE_NAV_TIMEOUT_MS = 8000;
/** How long a bind / flush waits for another writer's archive lock. */
export const LOCK_WAIT_MS = 20000;
/**
 * The `code` a bind / flush failure carries — a fixed vocabulary, so a log line can name the failure without its message
 * (Studio's `browser state request failed` prints `code` and `timeoutMs`, never the message, which can hold CDP or storage text):
 *   cdp_timeout              a CDP call did not answer within CDP_TIMEOUT_MS (also carries `timeoutMs`).
 *   cdp_error                a CDP call was rejected without a code of its own (an error frame from the browser).
 *   storage_unreachable      the hidden storage tab could not load the saved origin (`Page.navigate` reported an error).
 *   storage_intercept_failed the hidden tab's stand-in page could not be served (`Fetch.fulfillRequest` failed).
 *   storage_nav_timeout      the hidden tab did not reach the saved origin within STORAGE_NAV_TIMEOUT_MS (also `timeoutMs`).
 *   state_unreadable         the archive file exists but is not a valid archive.
 *   state_busy               another writer held the archive lock for LOCK_WAIT_MS (also `timeoutMs`).
 *   invalid_origin           the archive names an origin that is not a plain http(s) origin.
 * A rejection that already has a string code keeps it (cdp.mjs `CloakError`, e.g. `session_gone`, and Node file errors such as `EACCES`).
 */
export const STATE_ERROR_CODES = Object.freeze(['cdp_timeout', 'cdp_error', 'storage_unreachable', 'storage_intercept_failed', 'storage_nav_timeout', 'state_unreadable', 'state_busy', 'invalid_origin']);
const stateError = (code, message, timeoutMs) => Object.assign(Error(message), { code }, timeoutMs ? { timeoutMs } : {});

// What this process last saw each archive match: { browserId, at, origins }. Only the debounce reads it —
// generation, a time and origin names, never stored values.
const lastMatch = new Map();
const stable = v => Array.isArray(v) ? v.map(stable) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map(k => [k, stable(v[k])])) : v;
/** Order-insensitive content fingerprint for the unchanged-skip. It stays inside this module: never stored, returned or logged. */
function digest(data) {
  const cookies = data.cookies.map(c => JSON.stringify(stable(c))).sort();
  const origins = Object.keys(data.origins).sort().map(o => [o, Array.isArray(data.origins[o]) ? data.origins[o].map(e => JSON.stringify(e)).sort() : null]);
  return createHash('sha256').update(JSON.stringify([cookies, origins])).digest('hex');
}
/** How many hidden storage tabs one probe / restore keeps open at a time. Each tab is its own target with its own CDP session. */
export const ORIGIN_CONCURRENCY = 6;
/** Run `task` on every item, at most `limit` at a time. The first failure starts no new task and is thrown only after
 *  every started task has settled, so a failed save or restore never leaves a hidden tab open behind it. */
async function eachBounded(items, limit, task) {
  let next = 0, failure = null;
  const worker = async () => {
    while (!failure && next < items.length) {
      const item = items[next++];
      try { await task(item); } catch (e) { failure ??= { e }; }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  if (failure) throw failure.e;
}
/** Wall-clock per stage plus plain counts for one bind / flush. Callers may log these; they carry no stored content. */
function meter() {
  const ms = {}, counts = {};
  let stage = 'lock', mark = Date.now();
  const enter = next => { const now = Date.now(); ms[stage] = (ms[stage] || 0) + now - mark; mark = now; stage = next; };
  return { counts, enter, stage: () => stage, done: () => { enter(stage); return ms; } };
}
/** Run one bind / flush under a meter: the result carries { ms, counts }; a failure carries the same on `error.browserState`
 *  with the stage (and CDP method, when one was in flight) it died in. */
async function measured(fn) {
  const m = meter();
  try {
    const out = await fn(m);
    return { ...out, ms: m.done(), counts: m.counts };
  } catch (e) {
    const stage = m.stage();
    if (e && typeof e === 'object') e.browserState = { stage, ms: m.done(), counts: m.counts, ...(typeof e.cdpMethod === 'string' ? { method: e.cdpMethod } : {}) };
    throw e;
  }
}

/** A seat can have a different Unix uid. Studio owns the state files and talks directly
 * to CDP; this broker only returns an acknowledgement, never credentials. */
export async function brokerBrowserState({ id, browserId, restore }) {
  const base = process.env.GENKIAI_INTERNAL_ASK_URL || `http://127.0.0.1:${process.env.GENKIAI_STUDIO_PORT || process.env.STUDIO_PORT || 9800}`;
  // Skills can live on the Space's data volume outside the platform release, so there is no relative import
  // of the agent package's bin/internal-url.mjs here. Match Studio's existing TCP / unix: callback URL protocol.
  const path = '/internal/browser-state';
  const target = base.startsWith('unix:') ? { socketPath: base.slice(5), path } : (() => {const u=new URL(path,base);return {hostname:u.hostname,port:u.port,path};})();
  if ('socketPath' in target && !target.socketPath.startsWith('/')) throw Error('Browser state requires an absolute internal socket path.');
  // `reason` names the trigger of a save (step / open / tab-close / attach / close / reap). Studio uses it to tell the
  // per-step checkpoints it may debounce from the final save before a browser goes away, and prints it on its timing lines.
  const call = (action, reason) => new Promise((resolve,reject) => {
    const body=JSON.stringify({ action,id,browserId,sessionKey:process.env.GENKIAI_SESSION_KEY,turnKey:process.env.GENKIAI_TURN_KEY,...(reason?{reason}:{}) });
    // 2-1 · the seat session token (GENKIAI_SEAT_TOKEN, minted by Studio per seat session) goes in x-genkiai-seat-token;
    // Studio refuses restore without it. The platform reaper has none: its teardown save presents the platform caller key instead
    // (5-2 · <Studio data dir>/platform-caller.key, 0600 — loopback alone is not an identity; client/server/src/platform-caller.ts).
    const seatToken=process.env.GENKIAI_SEAT_TOKEN;
    const auth=seatToken?{'x-genkiai-seat-token':seatToken}:platformCallerHeader();
    const req=http.request({...target,method:'POST',headers:{'content-type':'application/json','content-length':Buffer.byteLength(body),...auth}},res=>{
      let response='';
      res.on('data',chunk=>{response+=chunk;if(response.length>1024)req.destroy(Error('Invalid browser state acknowledgement.'));});
      res.on('end',()=>{
        if(res.statusCode===502)return reject(Error('Browser login data could not be saved or restored. Please retry.'));
        if(res.statusCode!==200)return reject(Error(`Browser state service returned HTTP ${res.statusCode}; activate the current Studio version and retry.`));
        try {if(JSON.parse(response).ok===true)return resolve();}catch{}
        reject(Error('Invalid browser state acknowledgement; activate the current Studio version and retry.'));
      });
    });
    req.setTimeout(40000,()=>req.destroy(Error('Browser state service timed out.')));
    req.on('error',reject);req.end(body);
  });
  // A teardown-only attachment (close / reap) has nothing to restore: `attach` only binds this generation; the save that
  // matters is the caller's own flush right after.
  await call(restore?'restore':'save', restore?undefined:'attach');
  return {flush:opts=>call('save', typeof opts?.reason==='string'&&opts.reason?opts.reason:undefined)};
}
/**
 * Where this machine's Studio keeps its data dir — the one rule for both the state dir (`defaults`) and the platform caller key: `STUDIO_DATA_DIR`
 * (set by the caller's environment); else the classic tenant host layout when it exists (relay tenant-host-userdata.ts `tenantPaths().dataDir` —
 * the reaper unit there runs this file from the volume's skills root and carries no STUDIO_DATA_DIR, so no unit / root-helper change is needed;
 * relay provision-smoke pins the two equal); else the release tree next to this file (the mothership).
 */
export const TENANT_HOST_DATA_DIR = '/opt/genkiai-studio/data';
export function studioDataDir() {
  if (process.env.STUDIO_DATA_DIR) return process.env.STUDIO_DATA_DIR;
  return existsSync(TENANT_HOST_DATA_DIR) ? TENANT_HOST_DATA_DIR : resolve(import.meta.dirname, '../../client/server/data');
}
/** The platform caller key of this machine's Studio (only the platform's own processes can read it); none ⇒ no header (Studio answers 401). */
function platformCallerHeader() {
  try {
    const key = readFileSync(join(studioDataDir(), 'platform-caller.key'), 'utf8').trim();
    if (key) return { 'x-genkiai-platform-token': key };
  } catch {}
  return {};
}
function cookiesToRestore(cookies) {
  return cookies.filter(c => !c.partitionKeyOpaque && (c.session || c.expires < 0 || c.expires > Date.now()/1000)).map(c => {
    const out = Object.fromEntries(cookieFields.filter(k => c[k] !== undefined).map(k => [k,c[k]]));
    if (!c.session && c.expires > 0) out.expires = c.expires;
    return out;
  });
}

/** CDP adapter has send(method, params?, sessionId?) and on(method, callback) → unsubscribe. */
export async function bindBrowserState({ id, browserId, cdp, stateDir = defaults(), restore = true }) {
  if (!persistsState(id)) return { flush: async () => {} };
  const rawSend = cdp.send.bind(cdp);
  cdp = { on: cdp.on.bind(cdp), send: async (...args) => {
    let timer;
    try { return await Promise.race([rawSend(...args), new Promise((_,reject) => { timer = setTimeout(() => reject(stateError('cdp_timeout', 'Browser state CDP operation timed out.', CDP_TIMEOUT_MS)), CDP_TIMEOUT_MS); })]); }
    // Name the CDP method on the failure (a fixed vocabulary, no page or storage content) so the caller can say where a save died,
    // and give an uncoded rejection (cdp.mjs answers a CDP error frame with a plain Error) the code `cdp_error`.
    catch (e) {
      if (e && typeof e === 'object') {
        if (typeof e.cdpMethod !== 'string') e.cdpMethod = String(args[0]);
        if (typeof e.code !== 'string') e.code = 'cdp_error';
      }
      throw e;
    }
    finally { clearTimeout(timer); }
  } };
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  const path = join(stateDir, createHash('sha256').update(id).digest('hex') + '.json');
  const lockPath = path + '.lock';
  const read = async () => {
    try {
      const data = JSON.parse(await readFile(path, 'utf8'));
      if (data.version !== 1 || !Array.isArray(data.cookies) || !data.origins || typeof data.origins !== 'object') throw Error('invalid');
      return data;
    } catch (e) { if (e.code === 'ENOENT') return null; throw stateError('state_unreadable', 'Browser state is unreadable; refusing to overwrite saved login data.'); }
  };
  const write = async data => {
    const temp = path + '.' + randomUUID() + '.tmp';
    const file = await open(temp, 'wx', 0o600);
    try { await file.writeFile(JSON.stringify(data)); await file.sync(); } finally { await file.close(); }
    try { await rename(temp, path); } finally { await rm(temp, { force: true }); }
  };
  const locked = async fn => {
    const deadline = Date.now() + LOCK_WAIT_MS;
    let file;
    while (!file) {
      try { file = await open(lockPath, 'wx', 0o600); await file.writeFile(String(process.pid)); }
      catch (e) {
        if (e.code !== 'EEXIST') throw e;
        // Reclaim only a dead writer's lock, never steal from a slow live restore.
        try {
          const pid = Number(await readFile(lockPath, 'utf8'));
          if (Number.isInteger(pid) && pid > 0) {
            try { process.kill(pid, 0); } catch (err) { if (err.code === 'ESRCH') await rm(lockPath, { force: true }); }
          } else if (Date.now() - (await stat(lockPath)).mtimeMs > 30000) await rm(lockPath, { force: true });
        } catch (err) { if (err.code !== 'ENOENT') throw err; }
        if (Date.now() >= deadline) throw stateError('state_busy', 'Browser state is busy; retry after the current browser action finishes.', LOCK_WAIT_MS);
        await pause(50);
      }
    }
    try { return await fn(); } finally { await file.close(); await rm(lockPath, { force: true }); }
  };
  // The marker is also excluded by Live View's target picker. Hidden targets still
  // emit CDP discovery events, so background/hidden alone cannot prevent a takeover.
  const withOrigin = async (origin, visit) => {
    if (originOf(origin) !== origin) throw stateError('invalid_origin', 'Invalid saved browser origin.');
    const marker = stateMarker;
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' + marker, background: true, hidden: true });
    let off = () => {};
    try {
      const { sessionId: sid } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
      let interceptError;
      off = cdp.on('Fetch.requestPaused', (p, eventSid) => {
        if (eventSid !== sid) return;
        void cdp.send('Fetch.fulfillRequest', { requestId: p.requestId, responseCode: 200, responseHeaders: [{name:'Content-Type',value:'text/html'}], body: Buffer.from('<!doctype html><title></title>').toString('base64') }, sid).catch(e => { interceptError = e; });
      });
      await cdp.send('Page.enable', {}, sid);
      await cdp.send('Network.setBypassServiceWorker', { bypass: true }, sid);
      await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*' }] }, sid);
      const nav = await cdp.send('Page.navigate', { url: origin + '/__genkiai_storage_restore__' + marker }, sid);
      if (nav.errorText) throw stateError('storage_unreachable', 'Unable to access browser storage.');
      const deadline = Date.now() + STORAGE_NAV_TIMEOUT_MS;
      for (;;) {
        if (interceptError) throw stateError('storage_intercept_failed', 'Unable to access browser storage.');
        const { frameTree } = await cdp.send('Page.getFrameTree', {}, sid);
        if (originOf(frameTree.frame.securityOrigin || frameTree.frame.url) === origin) break;
        if (Date.now() >= deadline) throw stateError('storage_nav_timeout', 'Browser storage navigation timed out.', STORAGE_NAV_TIMEOUT_MS);
        await pause(50);
      }
      return await visit(sid);
    } finally { off(); await cdp.send('Target.closeTarget', { targetId }).catch(() => {}); }
  };
  const readOrigin = async (origin, sid) => {
    const { entries } = await cdp.send('DOMStorage.getDOMStorageItems', { storageId: { securityOrigin: origin, isLocalStorage: true } }, sid);
    return entries;
  };
  /** Every http(s) origin in an attached page's frame tree (the page itself and its iframes). */
  const frameOrigins = async sid => {
    const { frameTree } = await cdp.send('Page.getFrameTree', {}, sid);
    const found = new Set();
    const visit = tree => { const origin = originOf(tree.frame.securityOrigin || tree.frame.url); if (origin) found.add(origin); for (const child of tree.childFrames || []) visit(child); };
    visit(frameTree);
    return found;
  };
  /** Is any open page (or one of its frames) on an origin outside `known`? Unsure (a tab closing mid-read, a CDP error) counts as yes. */
  const untrackedOriginOpen = async known => {
    const { targetInfos } = await cdp.send('Target.getTargets');
    for (const target of targetInfos.filter(isUserPage)) {
      if (!known.has(originOf(target.url))) return true;
      let sid;
      try {
        sid = (await cdp.send('Target.attachToTarget', { targetId: target.targetId, flatten: true })).sessionId;
        for (const origin of await frameOrigins(sid)) if (!known.has(origin)) return true;
      } catch { return true; }
      finally { if (sid) await cdp.send('Target.detachFromTarget', { sessionId: sid }).catch(() => {}); }
    }
    return false;
  };
  // `m` (optional meter): `snapshot` = cookies + the pages that are open, `probe` = the hidden-tab reads of saved origins
  // no open page shows — one temporary target per such origin (ORIGIN_CONCURRENCY at a time), so that part grows with the archive.
  // Not done (T302): probing only the origins this browser generation opened. Live View, the seat CLI and the Studio broker
  // each bind on their own, and there is no shared "opened origins" record; doing it needs its own correctness review first.
  const snapshot = async (previous, m) => {
    m?.enter('snapshot');
    const { cookies } = await cdp.send('Storage.getCookies');
    const origins = { ...(previous?.origins || {}) };
    const observed = new Set();
    const { targetInfos } = await cdp.send('Target.getTargets');
    const pages = targetInfos.filter(isUserPage);
    if (m) Object.assign(m.counts, { cookies: cookies.length, pages: pages.length });
    for (const target of pages) {
      let sid;
      try {
        sid = (await cdp.send('Target.attachToTarget', { targetId: target.targetId, flatten: true })).sessionId;
        for (const origin of await frameOrigins(sid)) {
          origins[origin] = await readOrigin(origin, sid);
          observed.add(origin);
        }
      } catch (e) {
        // A tab can close during enumeration; re-read its known origins below.
        if (!/No target|No session|Session closed|Target closed|Frame not found/.test(e.message)) throw e;
      } finally { if (sid) await cdp.send('Target.detachFromTarget', { sessionId: sid }).catch(() => {}); }
    }
    // A logout can clear storage then navigate away or close its tab before flush.
    // Read known, now-invisible origins from this live browser, never from the old
    // snapshot. Empty stores persist deletion; a failed read aborts the whole write.
    // Every unseen key already exists in `origins`, so filling them in any order keeps the archive's key order.
    const unseen = Object.keys(origins).filter(origin => !observed.has(origin));
    if (m) Object.assign(m.counts, { origins: Object.keys(origins).length, probes: unseen.length });
    m?.enter('probe');
    await eachBounded(unseen, ORIGIN_CONCURRENCY, async origin => { origins[origin] = await withOrigin(origin, sid => readOrigin(origin, sid)); });
    return { version: 1, browserId, cookies, origins, savedAt: Date.now() };
  };
  const restoreOrigins = async origins => {
    const saved = Object.entries(origins);
    for (const [origin, entries] of saved) if (originOf(origin) !== origin || !Array.isArray(entries)) throw stateError('invalid_origin', 'Invalid saved browser origin.');
    await eachBounded(saved.filter(([, entries]) => entries.length), ORIGIN_CONCURRENCY, ([origin, entries]) => withOrigin(origin, async sid => {
      for (const [key, value] of entries) await cdp.send('DOMStorage.setDOMStorageItem', { storageId: { securityOrigin: origin, isLocalStorage: true }, key, value }, sid);
    }));
  };
  const matched = data => lastMatch.set(path, { browserId, at: Date.now(), origins: new Set(Object.keys(data.origins)) });
  const bound = await measured(m => locked(async () => {
    m.enter('read');
    const previous = await read();
    if (previous && previous.browserId !== browserId) {
      if (!restore) return { outcome: 'skipped' }; // Reaper must never revive an old snapshot into a replacement browser.
      m.enter('restore');
      m.counts.origins = Object.keys(previous.origins).length;
      await cdp.send('Storage.setCookies', { cookies: cookiesToRestore(previous.cookies) });
      await restoreOrigins(previous.origins);
      m.enter('write');
      await write({ ...previous, browserId });
      return { outcome: 'restored' };
    }
    if (previous) return { outcome: 'attached' };
    const first = await snapshot(null, m);
    m.enter('write');
    await write(first);
    matched(first);
    return { outcome: 'seeded' };
  }));
  /**
   * Save this generation's login state. Resolves with { outcome, ms, counts } — stage timings and plain counts only:
   *   saved     — the live state differed from the archive and was written;
   *   unchanged — a snapshot was taken and equals the archive, so nothing was rewritten;
   *   debounced — only with `debounceMs`: this generation was snapshotted less than that long ago and every open page is on
   *               an origin the archive already tracks, so no snapshot was taken ({ lastAt, dueInMs } say when one is due);
   *   stale     — the archive belongs to another generation (a late connection cannot overwrite a newer browser).
   * Without `debounceMs` (the final save before a browser is closed or reaped, and every caller that passes nothing) a
   * snapshot is always taken: the only thing ever skipped is rewriting identical content. A skipped save still resolves.
   */
  const flush = (opts = {}) => measured(async m => {
    const debounceMs = Number.isFinite(opts?.debounceMs) && opts.debounceMs > 0 ? opts.debounceMs : 0;
    const recent = async (at, known) => {
      const age = Date.now() - at;
      if (!(age >= 0 && age < debounceMs)) return null;
      // A page or frame on an origin the archive does not track yet must be captured while it is still open:
      // once the tab navigates away or closes, nothing would read that origin's storage again.
      m.enter('peek');
      if (await untrackedOriginOpen(known)) return null;
      return { outcome: 'debounced', lastAt: at, dueInMs: debounceMs - age };
    };
    if (debounceMs) {
      const seen = lastMatch.get(path);
      const skip = seen?.browserId === browserId ? await recent(seen.at, seen.origins) : null;
      if (skip) return skip;
      m.enter('lock');
    }
    return locked(async () => {
      m.enter('read');
      const previous = await read();
      if (previous && previous.browserId !== browserId) return { outcome: 'stale' }; // A late connection cannot overwrite a newer browser.
      if (debounceMs && previous) {
        // Another connection (or process) may have saved while this one waited for the lock.
        const seen = lastMatch.get(path);
        const skip = await recent(Math.max(Number(previous.savedAt) || 0, seen?.browserId === browserId ? seen.at : 0), new Set(Object.keys(previous.origins)));
        if (skip) return skip;
      }
      const next = await snapshot(previous, m);
      if (previous && digest(previous) === digest(next)) { matched(next); return { outcome: 'unchanged' }; }
      m.enter('write');
      await write(next);
      matched(next);
      return { outcome: 'saved' };
    });
  });
  return { flush, bound };
}
