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
/** How long the hidden storage tab may take to land on a saved origin. */
export const STORAGE_NAV_TIMEOUT_MS = 8000;
/** How long a bind / flush waits for another writer's archive lock. */
export const LOCK_WAIT_MS = 20000;
/**
 * The locked part of one bind / flush (a pass) must end within its limit, counted from the moment it holds the lock.
 * Past the limit the pass stops at its next CDP call (or cuts the one in flight) with `state_timeout`, closes its tab and writes nothing:
 * the limit is asked once more after the archive bytes are on disk and before they replace the archive.
 *   SAVE_TIMEOUT_MS     every flush, and the first-seed snapshot of a bind. Saves are frequent and must never hold the lock for long.
 *   RESTORE_TIMEOUT_MS  the restore branch of a bind (cookies, seeding the origins, writing the archive). It runs once per browser
 *                       generation and nothing useful can happen before it ends, and on a slow link to the browser host a large
 *                       archive needs more than a minute.
 * What a waiter sees: a request that waits behind a running restore can end with `state_busy` after LOCK_WAIT_MS. A retry after
 * the restore has finished binds as `attached` at once (the archive already names this generation), so retries converge.
 */
export const SAVE_TIMEOUT_MS = 30000;
export const RESTORE_TIMEOUT_MS = 120000;
/**
 * A save reads the saved origins no open page shows (the probes) one after the other, the one whose turn is oldest first. The archive
 * keeps two times per origin (epoch ms; absent = never): `readAt`, when a pass last read it from this live browser, and `triedAt`,
 * when a pass last spent its probe budget on it without finishing. An origin's turn is the later of the two (of two equal turns,
 * the origin read longer ago goes first). A pass probes until
 * its probe budget ends, then publishes what it has: cookies, the open pages and the origins it read, with the deletions it saw.
 * Origins it did not reach keep their archived entries and their times, so the next pass reads them first. The probe in flight when
 * the budget ends is one of them, unless it was the pass's first probe and its navigation had been sent: that origin had the probe
 * time of the pass to itself and did not finish, so it gets a `triedAt` (never a `readAt`) and its next turn comes after the origins
 * that are waiting. Time spent opening the hidden tab is no origin's: a budget that ends there marks nothing. A probe that fails
 * (any error other than the budget ending) fails the pass: nothing is written, no time is recorded.
 *   a checkpoint (a flush with a debounce window: another save follows) probes for at most PROBE_BUDGET_MS from the moment it holds
 *     the lock, and at most PROBE_ORIGINS_PER_PASS origins. With the archive write after it, such a pass ends inside LOCK_WAIT_MS:
 *     a request waiting for the lock is not turned away by it. The count bounds the CDP work on a fast link, however many origins
 *     the visited sites left in the archive.
 *   any other flush can be the last save before the browser goes away: it probes until PUBLISH_RESERVE_MS before its pass limit
 *     (the time kept for writing the archive), with no count limit.
 * A probe call in flight when the budget ends is abandoned, not failed.
 */
export const PROBE_BUDGET_MS = 12000;
export const PROBE_ORIGINS_PER_PASS = 128;
export const PUBLISH_RESERVE_MS = 5000;
/**
 * The `code` a bind / flush failure carries — a fixed vocabulary, so a log line can name the failure without its message
 * (Studio's `browser state request failed` prints `code` and `timeoutMs`, never the message, which can hold CDP or storage text):
 *   cdp_timeout              a CDP call did not answer within CDP_TIMEOUT_MS (also carries `timeoutMs`).
 *   cdp_error                a CDP call was rejected without a code of its own (an error frame from the browser).
 *   storage_unreachable      the hidden storage tab could not load the saved origin (`Page.navigate` reported an error).
 *   storage_intercept_failed the hidden tab's stand-in page could not be served (`Fetch.fulfillRequest` failed).
 *   storage_nav_timeout      the hidden tab did not reach the saved origin within STORAGE_NAV_TIMEOUT_MS (also `timeoutMs`).
 *   storage_write_failed     a restore write in the hidden tab threw (quota, security error), set fewer keys than sent, or found its
 *                            document on another origin (nothing is written there).
 *   state_timeout            the pass ran past SAVE_TIMEOUT_MS or RESTORE_TIMEOUT_MS (also `timeoutMs`, the limit that applied); nothing was written.
 *                            A save whose probes ran out of their budget is not a failure: what it did not reach keeps its archived value.
 *   state_unreadable         the archive file exists but is not a valid archive.
 *   state_busy               another writer held the archive lock for LOCK_WAIT_MS (also `timeoutMs`).
 *   invalid_origin           the archive names an origin that is not a plain http(s) origin.
 * A rejection that already has a string code keeps it (cdp.mjs `CloakError`, e.g. `session_gone`, and Node file errors such as `EACCES`).
 */
export const STATE_ERROR_CODES = Object.freeze(['cdp_timeout', 'cdp_error', 'storage_unreachable', 'storage_intercept_failed', 'storage_nav_timeout', 'storage_write_failed', 'state_timeout', 'state_unreadable', 'state_busy', 'invalid_origin']);
const stateError = (code, message, timeoutMs) => Object.assign(Error(message), { code }, timeoutMs ? { timeoutMs } : {});
/** Marks the rejection that ends a pass's probes when their budget is spent. It never leaves this module. */
const PROBE_BUDGET_SPENT = Symbol('probe budget spent');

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
/**
 * A restore writes one origin with one `Runtime.evaluate` per chunk of at most RESTORE_CALL_BYTES of serialized operations (UTF-8).
 * Every call races CDP_TIMEOUT_MS: at the slowest link rate measured to the browser host (about 120 KB/s), 256 KB cross in about 2 s.
 * It also stays far below every frame limit on the way (Studio's CDP adapter takes 64 MB). Most origins fit in one call.
 * An entry larger than one call travels as pieces over several calls and is set once, from the whole.
 */
export const RESTORE_CALL_BYTES = 256 * 1024;
/**
 * The function a restore runs in the hidden tab, once per call, as `(SCRIPT)(origin, before, ops)`.
 * `origin` is where the entries belong. It is compared with the document's own origin before anything else: on another document
 * the call writes nothing. `ops` is a list of [key, value] (set this item) and [keyPiece, valuePiece, 0] (a piece of an entry
 * that does not fit one call). Pieces are appended to a buffer on the document. The entry's last piece comes without the third
 * element and sets the item from the whole buffer. `before` is how many UTF-16 units the earlier calls left in that buffer: a
 * document that holds another amount (a new document holds none) is not the one the pieces went to, and the call writes nothing.
 * The result is { origin, set, held }: items set by this call and UTF-16 units still buffered, plus `error` (the exception's
 * name, never its message) when a write threw or the buffer did not match.
 */
export const RESTORE_WRITE_SCRIPT = '(origin, before, ops) => { '
  + 'if (location.origin !== origin) return { origin: location.origin, set: 0, held: 0 }; '
  + 'const hold = globalThis.__genkiaiBrowserState ??= { key: "", value: "" }; let set = 0; '
  + 'const held = () => hold.key.length + hold.value.length; '
  + 'if (held() !== before) return { origin: location.origin, set, held: held(), error: "BufferMismatch" }; '
  + 'try { for (const [key, value, more] of ops) { hold.key += key; hold.value += value; if (more === 0) continue; '
  + 'const item = [hold.key, hold.value]; hold.key = hold.value = ""; localStorage.setItem(item[0], item[1]); set++; } '
  + 'return { origin: location.origin, set, held: held() }; } '
  + 'catch (e) { return { origin: location.origin, set, held: held(), error: String(e && e.name || "Error") }; } }';
const opBytes = op => Buffer.byteLength(JSON.stringify(op)) + 1;
/** What surrounds the two string literals of a piece in a call (`[[`, the quotes, the commas, `,0]]`), rounded up. */
const PIECE_FRAME_BYTES = 32;
/** Cut `text` into slices whose JSON string literal holds at most `max` UTF-8 bytes (the first slice at most `first`). */
function slices(text, max, first = max) {
  const out = [];
  // One UTF-16 unit serializes to 1 to 6 bytes (a lone surrogate or a control character is a \u escape).
  let at = 0, budget = first;
  if (budget < 6) { out.push(''); budget = max; }
  while (at < text.length) {
    let n = Math.min(text.length - at, budget);
    for (let tries = 0; ; tries++) {
      const bytes = Buffer.byteLength(JSON.stringify(text.slice(at, at + n))) - 2;
      if (bytes <= budget) break;
      // Shrink in proportion to the overshoot. Dense text ahead of sparse text converges slowly: after a few tries take the size that always fits.
      n = tries < 8 ? Math.max(1, Math.min(n - 1, Math.floor(n * budget / bytes))) : Math.max(1, Math.floor(budget / 6));
    }
    out.push(text.slice(at, at + n));
    at += n;
    budget = max;
  }
  return out;
}
/**
 * Turn `entries` ([key, value] pairs) into the calls of one origin's restore: a list of chunks, each a list of operations for
 * RESTORE_WRITE_SCRIPT and at most RESTORE_CALL_BYTES when serialized. An entry that fits one call is one [key, value] operation.
 * A larger one becomes pieces, cut by serialized bytes: the key's pieces, then the value's (the first of them shares an operation with
 * the key's last piece), and the last piece is the one that sets the item. Entries keep their order.
 */
export function writeChunks(entries) {
  const ops = [];
  const room = RESTORE_CALL_BYTES - PIECE_FRAME_BYTES;
  for (const entry of entries) {
    const op = [String(entry[0]), String(entry[1])];
    if (opBytes(op) + 2 <= RESTORE_CALL_BYTES) { ops.push(op); continue; }
    const keys = slices(op[0], room);
    const lastKey = keys.pop() ?? '';
    const values = slices(op[1], room, room - (Buffer.byteLength(JSON.stringify(lastKey)) - 2));
    const pieces = [...keys.map(part => [part, '', 0]), [lastKey, values[0] ?? '', 0], ...values.slice(1).map(part => ['', part, 0])];
    pieces[pieces.length - 1].length = 2;
    ops.push(...pieces);
  }
  const out = [];
  let chunk = [], bytes = 2;
  for (const op of ops) {
    const size = opBytes(op);
    if (chunk.length && bytes + size > RESTORE_CALL_BYTES) { out.push(chunk); chunk = []; bytes = 2; }
    chunk.push(op);
    bytes += size;
  }
  if (chunk.length) out.push(chunk);
  return out;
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

/**
 * How long the broker client waits for Studio's answer, plus 10 s for Studio to reach the browser. A restore request is one pass
 * (the bind) after one lock wait. A save request is: Studio binds this generation (a lock wait; a bind that has to seed the archive
 * is the whole save), then flushes (the check before the lock, a lock wait, a save pass). The check is bounded by its own
 * CDP_TIMEOUT_MS plus the one detach that can be in flight when that ends.
 */
export const BROKER_RESTORE_TIMEOUT_MS = LOCK_WAIT_MS + RESTORE_TIMEOUT_MS + 10000;
export const BROKER_SAVE_TIMEOUT_MS = 2 * LOCK_WAIT_MS + SAVE_TIMEOUT_MS + 2 * CDP_TIMEOUT_MS + 10000;
/** A seat can have a different Unix uid. Studio owns the state files and talks directly
 * to CDP; this broker only returns an acknowledgement, never credentials. */
export async function brokerBrowserState({ id, browserId, restore }) {
  const base = process.env.GENKIAI_INTERNAL_ASK_URL || `http://127.0.0.1:${process.env.GENKIAI_STUDIO_PORT || process.env.STUDIO_PORT || 9800}`;
  // Skills can live on the Space's data volume outside the platform release, so there is no relative import
  // of the agent package's bin/internal-url.mjs here. Match Studio's existing TCP / unix: callback URL protocol.
  const path = '/internal/browser-state';
  const target = base.startsWith('unix:') ? { socketPath: base.slice(5), path } : (() => {const u=new URL(path,base);return {hostname:u.hostname,port:u.port,path};})();
  if ('socketPath' in target && !target.socketPath.startsWith('/')) throw Error('Browser state requires an absolute internal socket path.');
  // `reason` names the trigger of a save (step / open / tab-close / close / reap). Studio uses it to tell the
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
    req.setTimeout(action==='restore'?BROKER_RESTORE_TIMEOUT_MS:BROKER_SAVE_TIMEOUT_MS,()=>req.destroy(Error('Browser state service timed out.')));
    req.on('error',reject);req.end(body);
  });
  // A seat's connect asks for the restore. A teardown-only attachment (close / reap) has nothing to restore and sends nothing here:
  // its one request is the caller's final save, and Studio binds this generation inside that request (two lock waits, not three).
  if (restore) await call('restore');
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
  const on = cdp.on.bind(cdp);
  /**
   * A CDP `send` whose every call races CDP_TIMEOUT_MS. With `deadline` (a pass, or the probes of one, in progress) a call also
   * races the time left, and a call made after the deadline is refused: both reject with `expired()`. `raw` makes the adapter call.
   */
  const sender = (deadline = 0, expired = null, raw = rawSend) => async (...args) => {
    let timer, sent;
    try {
      const left = deadline ? deadline - Date.now() : Infinity;
      if (left <= 0) throw expired();
      const expiry = left < CDP_TIMEOUT_MS
        ? { ms: left, error: expired }
        : { ms: CDP_TIMEOUT_MS, error: () => stateError('cdp_timeout', 'Browser state CDP operation timed out.', CDP_TIMEOUT_MS) };
      sent = raw(...args);
      return await Promise.race([sent, new Promise((_,reject) => { timer = setTimeout(() => reject(expiry.error()), expiry.ms); })]);
    }
    // Name the CDP method on the failure (a fixed vocabulary, no page or storage content) so the caller can say where a save died,
    // and give an uncoded rejection (cdp.mjs answers a CDP error frame with a plain Error) the code `cdp_error`.
    catch (e) {
      // The browser can still complete an attachment this call stopped waiting for: its session is detached when the answer arrives.
      if (sent && args[0] === 'Target.attachToTarget') void sent.then(late => late?.sessionId ? unlockedSend('Target.detachFromTarget', { sessionId: late.sessionId }) : null).catch(() => {});
      if (e && typeof e === 'object') {
        if (typeof e.cdpMethod !== 'string') e.cdpMethod = String(args[0]);
        if (typeof e.code !== 'string') e.code = 'cdp_error';
      }
      throw e;
    }
    finally { clearTimeout(timer); }
  };
  /** Outside a pass (the debounce peek before the lock) and for cleanup (detach, closing the storage tab) only the per-call budget applies. */
  const unlockedSend = sender();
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
  /** Replace the archive with `data`. `inTime()` throws once the pass is past its limit. It is asked when the bytes are on disk,
   *  right before they replace the archive: a pass that ran out of time while writing publishes nothing and leaves no temp file. */
  const write = async (data, inTime) => {
    const temp = path + '.' + randomUUID() + '.tmp';
    try {
      const file = await open(temp, 'wx', 0o600);
      try { await file.writeFile(JSON.stringify(data)); await file.sync(); } finally { await file.close(); }
      inTime();
      await rename(temp, path);
    } finally { await rm(temp, { force: true }); }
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
  /** The `send` of one stage of a pass. `budget` is { deadline(), expired() }, read at each call. */
  const within = (budget, raw) => (...args) => sender(budget.deadline(), budget.expired, raw)(...args);
  /**
   * The pass's one hidden storage tab, opened the first time the pass needs an origin no open page shows, and reused for every
   * such origin one after the other. The marker is also excluded by Live View's target picker. Hidden targets still emit CDP
   * discovery events, so background/hidden alone cannot prevent a takeover. `close` runs when the pass ends, also after a failure.
   * `whole` is the budget of the pass.
   */
  const storageTab = whole => {
    let targetId = null, sid = null, opening = null, creation = null, interceptError = null, off = () => {}, navigated = null;
    const openTab = async budget => {
      const send = within(budget);
      // `creation` is the adapter's own promise for the new tab. It outlives the timed call around it: when a deadline ends that
      // call first, `close` still learns the tab's id from it.
      ({ targetId } = await within(budget, (...args) => (creation = rawSend(...args)))('Target.createTarget', { url: 'about:blank' + stateMarker, background: true, hidden: true }));
      const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
      off = on('Fetch.requestPaused', (p, eventSid) => {
        if (eventSid !== sessionId) return;
        // Answering the stand-in request is the browser's side of a navigation already sent, so it keeps only the per-call budget.
        void unlockedSend('Fetch.fulfillRequest', { requestId: p.requestId, responseCode: 200, responseHeaders: [{name:'Content-Type',value:'text/html'}], body: Buffer.from('<!doctype html><title></title>').toString('base64') }, sessionId).catch(e => { interceptError = e; });
      });
      // Sent together, awaited together: three round trips cost one.
      await Promise.all([
        send('Page.enable', {}, sessionId),
        send('Network.setBypassServiceWorker', { bypass: true }, sessionId),
        send('Fetch.enable', { patterns: [{ urlPattern: '*' }] }, sessionId),
      ]);
      sid = sessionId;
    };
    /** Navigate the tab to `origin`'s intercepted stand-in page, wait until its main frame is on that origin, then run `fn(sid)`.
     *  `budget` bounds every call the visit makes itself (the whole pass unless a stage has a tighter one). */
    const visit = async (origin, fn, budget = whole) => {
      if (originOf(origin) !== origin) throw stateError('invalid_origin', 'Invalid saved browser origin.');
      const send = within(budget);
      await (opening ??= openTab(budget));
      // `navigated` names the origin of the last navigation handed to the browser. Until then a visit has only worked on the tab.
      const nav = await within(budget, (...args) => { navigated = origin; return rawSend(...args); })('Page.navigate', { url: origin + '/__genkiai_storage_restore__' + stateMarker }, sid);
      if (nav.errorText) throw stateError('storage_unreachable', 'Unable to access browser storage.');
      const deadline = Date.now() + STORAGE_NAV_TIMEOUT_MS;
      for (;;) {
        if (interceptError) throw stateError('storage_intercept_failed', 'Unable to access browser storage.');
        const { frameTree } = await send('Page.getFrameTree', {}, sid);
        if (originOf(frameTree.frame.securityOrigin || frameTree.frame.url) === origin) break;
        if (Date.now() >= deadline) throw stateError('storage_nav_timeout', 'Browser storage navigation timed out.', STORAGE_NAV_TIMEOUT_MS);
        await pause(50);
      }
      return await fn(sid);
    };
    // Closing goes past the pass deadline on purpose: a timed-out pass must not leave its tab behind.
    const close = async () => {
      off();
      if (targetId) await unlockedSend('Target.closeTarget', { targetId }).catch(() => {});
      // The creation was sent and a deadline ended the wait for its answer: the tab it names is closed when the answer arrives.
      else if (creation) void creation.then(late => late?.targetId ? unlockedSend('Target.closeTarget', { targetId: late.targetId }) : null).catch(() => {});
    };
    return { visit, close, navigated: () => navigated };
  };
  /**
   * Run `fn(pass)` as one pass: under the archive lock, every CDP call inside `limitMs` from the moment the lock is held, and the
   * pass's storage tab closed before the lock is released. `limitMs` may be a function of the pass state, read at each call.
   * `fn` gets { send, tab, start, inTime }. `inTime()` throws `state_timeout` once the limit has passed.
   */
  const pass = (limitMs, fn) => locked(async () => {
    const start = Date.now();
    const limit = () => typeof limitMs === 'function' ? limitMs() : limitMs;
    const whole = { deadline: () => start + limit(), expired: () => stateError('state_timeout', 'Browser state pass timed out.', limit()) };
    const inTime = () => { if (Date.now() >= whole.deadline()) throw whole.expired(); };
    const tab = storageTab(whole);
    try { return await fn({ send: within(whole), tab, start, inTime }); } finally { await tab.close(); }
  });
  const readOrigin = async (send, origin, sid) => {
    const { entries } = await send('DOMStorage.getDOMStorageItems', { storageId: { securityOrigin: origin, isLocalStorage: true } }, sid);
    return entries;
  };
  /** Every http(s) origin in an attached page's frame tree (the page itself and its iframes). */
  const frameOrigins = async (send, sid) => {
    const { frameTree } = await send('Page.getFrameTree', {}, sid);
    const found = new Set();
    const visit = tree => { const origin = originOf(tree.frame.securityOrigin || tree.frame.url); if (origin) found.add(origin); for (const child of tree.childFrames || []) visit(child); };
    visit(frameTree);
    return found;
  };
  /** Is any open page (or one of its frames) on an origin outside `known`? Unsure (a tab closing mid-read, a CDP error) counts as yes. */
  const untrackedOriginOpen = async (send, known) => {
    const { targetInfos } = await send('Target.getTargets');
    for (const target of targetInfos.filter(isUserPage)) {
      if (!known.has(originOf(target.url))) return true;
      let sid;
      try {
        sid = (await send('Target.attachToTarget', { targetId: target.targetId, flatten: true })).sessionId;
        for (const origin of await frameOrigins(send, sid)) if (!known.has(origin)) return true;
      } catch { return true; }
      finally { if (sid) await unlockedSend('Target.detachFromTarget', { sessionId: sid }).catch(() => {}); }
    }
    return false;
  };
  // `m` (optional meter): `snapshot` = cookies + the pages that are open, `probe` = the reads of saved origins no open page shows,
  // one after the other in the pass's one hidden storage tab. Counts: `probes` = saved origins no open page shows, `probed` = how
  // many of them this pass read.
  // Not done (T302): probing only the origins this browser generation opened. Live View, the seat CLI and the Studio broker
  // each bind on their own, and there is no shared "opened origins" record; doing it needs its own correctness review first.
  // `checkpoint` picks the probe budget (see PROBE_BUDGET_MS). Resolves with { data, reorders }: the archive to publish, and whether
  // its times differ from the archive's in a way the next pass's probe order depends on.
  const snapshot = async ({ send, tab, start, inTime }, previous, m, checkpoint = false) => {
    m?.enter('snapshot');
    const { cookies } = await send('Storage.getCookies');
    const origins = { ...(previous?.origins || {}) };
    const observed = new Set();
    const { targetInfos } = await send('Target.getTargets');
    const pages = targetInfos.filter(isUserPage);
    if (m) Object.assign(m.counts, { cookies: cookies.length, pages: pages.length });
    for (const target of pages) {
      let sid;
      try {
        sid = (await send('Target.attachToTarget', { targetId: target.targetId, flatten: true })).sessionId;
        for (const origin of await frameOrigins(send, sid)) {
          origins[origin] = await readOrigin(send, origin, sid);
          observed.add(origin);
        }
      } catch (e) {
        // A tab can close during enumeration; re-read its known origins below.
        if (!/No target|No session|Session closed|Target closed|Frame not found/.test(e.message)) throw e;
      } finally { if (sid) await unlockedSend('Target.detachFromTarget', { sessionId: sid }).catch(() => {}); }
    }
    // A logout can clear storage then navigate away or close its tab before flush.
    // Read known, now-invisible origins from this live browser, never from the old
    // snapshot. Empty stores persist deletion; a failed read aborts the whole write.
    // Oldest turn first. A turn is the later of `readAt` and `triedAt` (absent = 0, a time later than this pass's start counts as
    // absent). Equal turns: the origin read longer ago first, then the archive's key order (the sort is stable).
    const timeIn = map => origin => { const at = Number(previous?.[map]?.[origin]); return at > 0 && at <= start ? at : 0; };
    const lastRead = timeIn('readAt'), lastTried = timeIn('triedAt');
    const turn = origin => Math.max(lastRead(origin), lastTried(origin));
    const order = Object.keys(origins);
    const due = order.filter(origin => !observed.has(origin)).sort((a, b) => turn(a) - turn(b) || lastRead(a) - lastRead(b));
    if (m) Object.assign(m.counts, { origins: order.length, probes: due.length, probed: 0 });
    m?.enter('probe');
    const budget = {
      deadline: () => start + (checkpoint ? PROBE_BUDGET_MS : SAVE_TIMEOUT_MS - PUBLISH_RESERVE_MS),
      expired: () => Object.assign(Error('Browser state probe budget spent.'), { [PROBE_BUDGET_SPENT]: true }),
    };
    const probeSend = within(budget);
    let probed = 0, tried = null;
    for (const origin of checkpoint ? due.slice(0, PROBE_ORIGINS_PER_PASS) : due) {
      try { origins[origin] = await tab.visit(origin, sid => readOrigin(probeSend, origin, sid), budget); }
      catch (e) {
        if (!e?.[PROBE_BUDGET_SPENT]) throw e;
        // A pass that is also past its own limit ends here, as a timeout.
        inTime();
        // The origin in flight is left for the next pass, where it is first. Not when it was this pass's first probe and its own
        // navigation had been sent: it had the probe time of the pass to itself and did not finish, so it is marked and the next
        // pass starts with another origin. A budget that ends before that navigation (while the hidden tab opens) marks nothing.
        if (!probed && tab.navigated() === origin) tried = origin;
        break;
      }
      probed++;
      if (m) m.counts.probed = probed;
    }
    // What this pass read (from an open page or by a probe) is stamped with its time. The rest keeps its stamp.
    const now = Date.now(), fresh = new Set([...observed, ...due.slice(0, probed)]);
    const readAt = Object.fromEntries(order.map(origin => [origin, fresh.has(origin) ? now : lastRead(origin)]).filter(([, at]) => at));
    // A mark lasts until the origin is read.
    const triedAt = Object.fromEntries(order.map(origin => [origin, origin === tried ? now : fresh.has(origin) ? 0 : lastTried(origin)]).filter(([, at]) => at));
    // The times of this pass matter to the order of the next one only while a saved origin is on no open page. With every saved
    // origin on an open page, all of them were read at this one moment: no order among them is wrong, whatever times the archive holds.
    const reorders = due.length > 0 && (fresh.size > 0 || tried !== null);
    return { reorders, data: { version: 1, browserId, cookies, origins, savedAt: now, readAt, triedAt } };
  };
  /**
   * Run one chunk of an origin's restore with ONE `Runtime.evaluate` in the hidden tab. The tab shows our own stand-in document at that
   * origin (the intercepted blank page), so no site script runs: the only script is RESTORE_WRITE_SCRIPT, which checks the document's
   * origin first and then calls `localStorage.setItem`. The origin and the operations travel as data: the expression embeds two
   * `JSON.stringify` texts and nothing else from the archive. JSON text is a valid JS literal (since ES2019 JSON is a subset of JS:
   * U+2028 / U+2029 are legal inside string literals, and JSON.stringify writes lone surrogates as \u escapes), so no key or value can
   * end the literal and become code. A thrown exception (quota, security error) comes back as data, by its name only. A wrong origin,
   * an exception, a short count of items set, or a buffer that does not hold `before` units when the call starts or `held` units when
   * it ends, fails the restore with `storage_write_failed`.
   */
  const writeChunk = async (send, origin, chunk, sid, before, held) => {
    const expression = '(' + RESTORE_WRITE_SCRIPT + ')(' + JSON.stringify(origin) + ',' + before + ',' + JSON.stringify(chunk) + ')';
    const { result, exceptionDetails } = await send('Runtime.evaluate', { expression, returnByValue: true }, sid);
    const out = result?.value;
    const set = chunk.filter(op => op.length === 2).length;
    if (exceptionDetails || !out || out.error || out.origin !== origin || out.set !== set || out.held !== held) {
      throw stateError('storage_write_failed', 'Unable to write browser storage.');
    }
  };
  const restoreOrigins = async ({ send, tab }, origins) => {
    const saved = Object.entries(origins);
    for (const [origin, entries] of saved) if (originOf(origin) !== origin || !Array.isArray(entries)) throw stateError('invalid_origin', 'Invalid saved browser origin.');
    for (const [origin, entries] of saved.filter(([, entries]) => entries.length)) {
      await tab.visit(origin, async sid => {
        // `held` follows the pieces of an entry that spans calls: the UTF-16 units the document must be holding after each call,
        // and so before the next one.
        let held = 0;
        for (const chunk of writeChunks(entries)) {
          const before = held;
          for (const op of chunk) held = op.length === 2 ? 0 : held + op[0].length + op[1].length;
          await writeChunk(send, origin, chunk, sid, before, held);
        }
      });
    }
  };
  const matched = data => lastMatch.set(path, { browserId, at: Date.now(), origins: new Set(Object.keys(data.origins)) });
  // The bind's limit is the save limit until it turns out to be a restore (no CDP call happens before that decision).
  let restoring = false;
  const bound = await measured(m => pass(() => restoring ? RESTORE_TIMEOUT_MS : SAVE_TIMEOUT_MS, async run => {
    m.enter('read');
    const previous = await read();
    if (previous && previous.browserId !== browserId) {
      if (!restore) return { outcome: 'skipped' }; // Reaper must never revive an old snapshot into a replacement browser.
      restoring = true;
      m.enter('restore');
      m.counts.origins = Object.keys(previous.origins).length;
      await run.send('Storage.setCookies', { cookies: cookiesToRestore(previous.cookies) });
      await restoreOrigins(run, previous.origins);
      m.enter('write');
      // An archive written by another version of this skill can carry a `resume` key. Nothing reads it. It is dropped here, as every snapshot drops it.
      const { resume, ...kept } = previous;
      await write({ ...kept, browserId }, run.inTime);
      return { outcome: 'restored' };
    }
    if (previous) return { outcome: 'attached' };
    const first = await snapshot(run, null, m);
    m.enter('write');
    await write(first.data, run.inTime);
    matched(first.data);
    return { outcome: 'seeded' };
  }));
  /**
   * Save this generation's login state. Resolves with { outcome, ms, counts } — stage timings and plain counts only:
   *   saved     — the live state differed from the archive and was written;
   *   unchanged — a snapshot was taken and equals the archive. The content is not rewritten. The file is, to record the pass's
   *               `readAt` / `triedAt`, when a saved origin is on no open page and the pass read or marked any origin;
   *   debounced — only with `debounceMs`: this generation was snapshotted less than that long ago and every open page is on
   *               an origin the archive already tracks, so no snapshot was taken ({ lastAt, dueInMs } say when one is due);
   *   stale     — the archive belongs to another generation (a late connection cannot overwrite a newer browser).
   * Without `debounceMs` (the final save before a browser is closed or reaped, and every caller that passes nothing) a
   * snapshot is always taken, with the longer probe budget: the only thing ever skipped is rewriting identical content.
   * A skipped save still resolves. { counts.probes, counts.probed } say how many saved origins no open page showed and how many of
   * them this pass read.
   */
  const flush = (opts = {}) => measured(async m => {
    const debounceMs = Number.isFinite(opts?.debounceMs) && opts.debounceMs > 0 ? opts.debounceMs : 0;
    const recent = async (send, at, known) => {
      const age = Date.now() - at;
      if (!(age >= 0 && age < debounceMs)) return null;
      // A page or frame on an origin the archive does not track yet must be captured while it is still open:
      // once the tab navigates away or closes, nothing would read that origin's storage again.
      m.enter('peek');
      if (await untrackedOriginOpen(send, known)) return null;
      // The check itself takes time on a slow link: what is left of the window is measured when it ends. Nothing left ⇒ a snapshot is due.
      const dueInMs = debounceMs - (Date.now() - at);
      return dueInMs > 0 ? { outcome: 'debounced', lastAt: at, dueInMs } : null;
    };
    if (debounceMs) {
      const seen = lastMatch.get(path);
      // No pass limit covers the check before the lock: all its calls together get CDP_TIMEOUT_MS. A call past that is refused,
      // the check reads that as "unsure", and the flush goes on to the lock and a snapshot. A check that fails (its first call
      // included) decides nothing either: the flush goes on, and the locked pass reports what is really wrong.
      const checking = sender(Date.now() + CDP_TIMEOUT_MS, () => stateError('cdp_timeout', 'Browser state CDP operation timed out.', CDP_TIMEOUT_MS));
      const skip = seen?.browserId === browserId ? await recent(checking, seen.at, seen.origins).catch(() => null) : null;
      if (skip) return skip;
      m.enter('lock');
    }
    return pass(SAVE_TIMEOUT_MS, async run => {
      m.enter('read');
      const previous = await read();
      if (previous && previous.browserId !== browserId) return { outcome: 'stale' }; // A late connection cannot overwrite a newer browser.
      if (debounceMs && previous) {
        // Another connection (or process) may have saved while this one waited for the lock.
        const seen = lastMatch.get(path);
        const skip = await recent(run.send, Math.max(Number(previous.savedAt) || 0, seen?.browserId === browserId ? seen.at : 0), new Set(Object.keys(previous.origins)));
        if (skip) return skip;
      }
      const { data: next, reorders } = await snapshot(run, previous, m, !!debounceMs);
      const same = !!previous && digest(previous) === digest(next);
      // Nothing to publish: the content equals the archive and the next pass's probe order does not depend on this pass's times.
      // A pass past its limit is a timeout here too.
      if (same && !reorders) { run.inTime(); matched(next); return { outcome: 'unchanged' }; }
      m.enter('write');
      await write(next, run.inTime);
      matched(next);
      return { outcome: same ? 'unchanged' : 'saved' };
    });
  });
  return { flush, bound };
}
