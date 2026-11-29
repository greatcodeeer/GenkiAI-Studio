// Meeting bot page script (T351 Part B, Teams join mode). The host injects this file at document
// start into every frame of the meeting page (Page.addScriptToEvaluateOnNewDocument) and drives it
// over CDP. Ported from JobPilot Cue's meeting-bot.js (WKWebView) to Chromium.
//
// It makes the page a bot participant without any real device:
//   camera        -> a 1280x720 canvas with the avatar animation (avatar.svg, passed in by the host)
//   microphone    -> a MediaStreamAudioDestinationNode track, silent unless the bot speaks
//   screen share  -> a 1920x1080 canvas at 5 fps: a host-rendered HTML page, captions and a note
//   remote audio  -> tapped from RTCPeerConnection receivers, sent as 16 kHz mono Int16 PCM
// The host's role for this meeting can switch the camera and the screen share off (config: camera,
// share). Both are on when the host does not say.
// Page -> host: one CDP binding, window.__meetBotEmit(JSON string). Host -> page: window.__meetBot.
(() => {
  'use strict';
  if (window.__meetBot) return;

  // ==== UI TABLE BEGIN ===========================================================================
  // Every Teams selector and text pattern the logic uses. Teams' DOM is undocumented: entries marked
  // GUESS were never seen on a live page. Calibrate here; the logic below takes nothing else.
  const UI = {
    sel: {
      // Launcher page: "Continue on this browser".
      web: ['[data-tid="joinOnWeb"]', 'button[aria-label*="this browser" i]'],
      // Pre-join page.
      name: ['[data-tid="prejoin-display-name-input"]', 'input[placeholder*="name" i]', 'input[placeholder*="名"]'],
      join: ['[data-tid="prejoin-join-button"]', '#prejoin-join-button'],
      video: ['[data-tid="toggle-video"]'],
      mute: ['[data-tid="toggle-mute"]'],
      // Pre-join failure (source maps it to "failed"); after the meeting it is the rejoin button.
      retry: ['[data-tid="calling-retry-rejoinbutton"]'],
      // In-meeting call controls. Hang-up visible = in the meeting.
      hangup: ['#hangup-button', '[data-tid="hangup-main-btn"]', '[data-tid="call-hangup"]', '[data-tid="hangup-button"]'],
      share: ['#screenshare-button', '#share-button', '[data-tid="share-button"]', '[data-tid="call-control-share-button"]',
        'button[aria-label^="Share" i]', 'button[aria-label^="共享"]', 'button[aria-label*="共有"]'],
      screen: ['[data-tid="share-screen-window-or-tab"]', '[data-tid="share-screen"]', '[data-tid*="screenshare" i]',
        '[data-tid*="share-screen" i]', '[data-tid*="desktop" i]'],
      // GUESS: stop-sharing control.
      stopShare: ['[data-tid="stop-sharing-button"]', '#stop-sharing-button', '[data-tid*="stop-sharing" i]',
        'button[aria-label*="Stop sharing" i]', 'button[aria-label*="Stop presenting" i]', 'button[aria-label*="停止共享"]',
        'button[aria-label*="共有を停止"]'],
      // GUESS (except toggle-mute, which is the pre-join switch): in-meeting microphone button.
      mic: ['#microphone-button', '[data-tid="microphone-button"]', '[data-tid="toggle-mute"]'],
      // GUESS: lobby ("someone will let you in soon").
      lobby: ['[data-tid="lobby-screen"]', '[data-tid="prejoin-lobby-text"]', '[data-tid*="lobby-wait" i]'],
      // GUESS: denied / removed from the lobby.
      denied: ['[data-tid*="lobby-denied" i]', '[data-tid*="access-denied" i]'],
      // GUESS: post-meeting screen ("meeting ended", "you were removed", "rejoin").
      ended: ['[data-tid="calling-retry-rejoinbutton"]', '[data-tid*="rejoin" i]', '[data-tid*="call-ended" i]',
        '[data-tid*="post-call" i]'],
      // GUESS: elements marked as currently speaking.
      speaking: ['[data-tid*="voice-level"]', '[data-is-speaking="true"]', '[data-tid*="speaking-indicator" i]',
        '[aria-label*="is speaking" i]', '[aria-label*="正在讲话"]', '[aria-label*="正在说话"]', '[aria-label*="発言中"]'],
      // GUESS: a participant tile or roster row (ancestor of a speaking marker).
      tile: ['[data-tid*="video-tile"]', '[data-cid="calling-participant-stream"]', '[data-stream-type]',
        '[data-tid^="participantsInCall-"]', '[data-tid*="roster-participant" i]', '[role="listitem"]'],
      // GUESS: tiles on the stage, for counting (no roster rows here).
      stageTile: ['[data-tid*="video-tile"]', '[data-cid="calling-participant-stream"]'],
      // GUESS: the "+3" overflow tile; when present, tiles cannot be counted.
      overflowTile: ['[data-tid*="overflow" i]', '[data-tid*="more-participants" i]'],
      // GUESS: the display name inside a tile.
      tileName: ['[data-tid*="display-name" i]', '[data-tid="participant-name"]', '[data-tid*="participant-name" i]'],
      // GUESS: roster button / badge carrying the participant count (includes the bot).
      rosterCount: ['[data-tid="roster-button"] [data-tid*="count" i]', '#roster-button [data-tid*="count" i]',
        '[data-tid="roster-button"]', '#roster-button', 'button[aria-label^="People" i]', 'button[aria-label*="参与者"]',
        'button[aria-label*="参加者"]'],
      // Generic: anything clickable (text matching), media elements (playback mute).
      clickable: ['button, [role="button"], [role="menuitem"], a'],
      describe: ['button, [role="button"], [role="menuitem"], input, a[href]'],
      media: ['audio, video'],
    },
    attr: {
      // Switch state on pre-join toggles: checked = the device is on.
      checked: ['aria-checked', 'aria-pressed'],
      // GUESS: Teams v2 microphone button state ("mic" / "mic-off").
      micState: 'data-state',
    },
    text: {
      web: /continue on this browser|join on the web|在此浏览器上继续|在这个浏览器|このブラウザーで続行|このブラウザで/i,
      join: /^join now$|^立即加入$|^今すぐ参加$/i,
      screen: /screen|屏幕|画面|デスクトップ|desktop/i,
      // GUESS from here on.
      stopShare: /stop (sharing|presenting)|停止共享|停止演示|共有を停止|発表を停止/i,
      micToggle: /^(un)?mute\b|^(取消)?静音|^ミュート/i,
      // The two never both match: "unmuted" is on, although it contains "muted".
      micStateOff: /off|(?<!un)muted/i,
      micStateOn: /^mic(rophone)?(-on)?$|^on$|unmuted/i,
      micLabelOff: /\bunmute\b|取消静音|ミュート解除/i,   // the button offers "unmute": mic is off
      micLabelOn: /\bmute\b|静音|ミュート/i,             // tested after micLabelOff
      lobby: /(someone|people) in the meeting (should|will) let you in|let people in the meeting know you('re| are) waiting|waiting for (someone|others|the organi[sz]er) to let you in|会议中的某人应该很快就会让你进入|我们已告知会议中的人员你正在等待|很快就会让你进入|まもなく参加を許可します|参加を許可するまでお待ちください|待機していることを会議の参加者に通知しました/i,
      denied: /denied access|request to join (was )?(declined|denied)|no one responded to your request|removed (you )?from the lobby|拒绝了你的加入请求|你被拒绝|无人响应你的加入请求|参加リクエストが拒否|アクセスが拒否/i,
      ended: /the meeting (has )?ended|meeting ended|you('ve| have) been removed from (this|the) meeting|someone removed you|you left the meeting|会议已结束|你已被(从会议中)?(删除|移出)|你已离开会议|会議は終了しました|会議から削除されました|会議から退出しました/i,
      rejoin: /^rejoin$|^重新加入$|^再参加$|^再度参加$/i,
      // Decorations stripped from display names.
      nameNoise: [
        /\s*[(（][^)）]*[)）]/g,                           // "(Guest)", "(You)", "(外部)"
        /[,，、]?\s*(is speaking|speaking|muted|unmuted|video (is )?(on|off)|camera (is )?(on|off)|正在讲话|正在说话|已静音|発言中|ミュート中).*$/i,
      ],
      // Keyboard hints stripped before reading a count: "People (Ctrl+Shift+3)".
      countNoise: /[(（][^)）]*[)）]|ctrl\S*|shift\S*|alt\S*|cmd\S*/gi,
    },
  };
  // ==== UI TABLE END =============================================================================

  // Tuning that is not about Teams' DOM.
  const TUNE = {
    pcmRate: 16000,
    chunkSamples: 1360,        // 85 ms at 16 kHz
    speechRate: 24000,
    bargeRms: 0.02,            // remote loudness that counts as someone talking
    bargeMs: 300,
    voiceOnMs: 120,            // remote loudness for this long: someone is talking ("voice" on)
    voiceOffMs: 500,           // no remote loudness for this long: quiet again ("voice" off)
    twinHoldMs: 60000,         // a participant with the bot's own name counts as present this long after the last sign
    unmuteLeadSec: 0.35,       // delay the first chunk while Teams unmutes
    prejoinWaitMs: 15000,      // pre-join switches not in place after this: join anyway
    micConfirmMs: 5000,        // a pre-join microphone the script asked for gets this much longer to read on
    statePeriodMs: 2000,
    goneGraceMs: 20000,        // meeting UI gone without an "ended" screen: ended after this
    shareUnknownMs: 10000,     // share control still missing after this: canShare false
    missEveryMs: 60000,
    queueMax: 200,
  };

  const cfg = { name: '', muted: true, assist: true, camera: true, share: true, avatarSVG: window.__meetBotAvatarSVG || '' };
  const isTop = (() => { try { return window.top === window; } catch (e) { return false; } })();
  const FONT = '-apple-system, "Segoe UI", "PingFang SC", "Hiragino Sans", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif';

  // ---------------------------------------------------------------- transport

  const pending = [];
  let flushTimer = 0;
  const binding = () => (typeof window.__meetBotEmit === 'function' ? window.__meetBotEmit : null);
  function flush() {
    const fn = binding();
    if (!fn) return false;
    while (pending.length) { try { fn(pending.shift()); } catch (e) { /* host gone */ } }
    if (flushTimer) { clearInterval(flushTimer); flushTimer = 0; }
    return true;
  }
  // Non-audio messages wait (up to queueMax, oldest dropped) until the binding exists; audio is dropped.
  function emit(msg) {
    const fn = binding();
    if (fn) {
      if (pending.length) flush();
      try { fn(JSON.stringify(msg)); } catch (e) { /* host gone */ }
      return;
    }
    if (msg.t === 'audio') return;
    if (pending.length >= TUNE.queueMax) pending.shift();
    pending.push(JSON.stringify(msg));
    if (!flushTimer) flushTimer = setInterval(flush, 250);
  }
  const log = (event, detail) => emit(Object.assign({ t: 'log', event }, detail || {}));
  const missed = {};
  function logMiss(key, detail) {
    const now = Date.now();
    if (missed[key] && now - missed[key] < TUNE.missEveryMs) return;
    missed[key] = now;
    log('miss', Object.assign({ key }, detail || {}));
  }
  const errText = (e) => String((e && e.message) || e);

  // Intervals owned by the script; all cleared when the meeting ends.
  const timers = new Set();
  function every(fn, ms) {
    const id = setInterval(() => { try { fn(); } catch (e) { logMiss('timer', { message: errText(e) }); } }, ms);
    timers.add(id);
    return id;
  }
  function cancel(id) { clearInterval(id); timers.delete(id); }

  // Teams may enforce Trusted Types; DOMParser and srcdoc are HTML sinks.
  let ttPolicy = null;
  try {
    if (window.trustedTypes && window.trustedTypes.createPolicy) {
      ttPolicy = window.trustedTypes.createPolicy('meetbot', { createHTML: (s) => s });
    }
  } catch (e) { ttPolicy = null; }
  const trusted = (html) => (ttPolicy ? ttPolicy.createHTML(html) : html);

  // ---------------------------------------------------------------- state

  const state = {
    stage: '',
    recognised: false,  // this frame shows the meeting UI; only then does it emit "state"
    sharing: false,
    canShare: null,
    mic: null,          // true / false / null (unknown)
    others: null,
    speaker: null,
    twin: false,        // another participant carries the bot's own display name
    level: 0,           // smoothed loudness of the call, drives the fallback avatar
    tapped: 0,
    dead: false,        // stage "ended": timers stopped, tap closed
    avatarFrames: 0,
    avatarDistinct: 0,
  };

  // ---------------------------------------------------------------- canvases

  const avatar = document.createElement('canvas');
  avatar.width = 1280;
  avatar.height = 720;
  const screen = document.createElement('canvas');
  screen.width = 1920;
  screen.height = 1080;

  function roundRect(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }
  const white = (alpha) => 'rgba(255, 255, 255, ' + alpha.toFixed(3) + ')';

  // ---- avatar (ported unchanged, except the SVG comes from config)

  let avatarFrame = null, avatarBackground = 'rgb(22, 28, 40)';
  let avatarBusy = false, avatarErrors = 0;
  const avatarSeen = new Set();

  // The avatar SVG animates with CSS, and an SVG image on a canvas does not advance. So each frame
  // is the same SVG with every animation paused at the current time (negative delay = that offset).
  function frozenAvatar(seconds) {
    const freeze = '*{animation-play-state:paused!important;animation-delay:-' + seconds.toFixed(3) + 's!important}';
    let svg = cfg.avatarSVG.replace(/@media\s*\(prefers-reduced-motion:\s*no-preference\)/g, '@media all');
    svg = svg.includes('</style>')
      ? svg.replace('</style>', freeze + '</style>')
      : svg.replace('</svg>', '<style>' + freeze + '</style></svg>');
    // Widen the square view box to 16:9 and drop the clip, so the figure runs to the picture's edge.
    return svg
      .replace('viewBox="0 0 100 100"', 'viewBox="-38.89 0 177.78 100"')
      .replace(/ clip-path="url\(#[^)]*\)"/, '')
      .replace('<svg ', '<svg width="1280" height="720" ');
  }

  function renderAvatarFrame(now) {
    if (!cfg.avatarSVG || avatarBusy || avatarErrors >= 3 || typeof Image !== 'function') return;
    avatarBusy = true;
    const image = new Image();
    image.onload = () => {
      avatarBusy = false;
      try {
        const frame = avatarFrame || Object.assign(document.createElement('canvas'), { width: 1280, height: 720 });
        const ctx = frame.getContext('2d');
        ctx.clearRect(0, 0, 1280, 720);
        ctx.drawImage(image, 0, 0, 1280, 720);
        // The avatar's own background, read just inside its square. Throws if the canvas is tainted.
        const corner = ctx.getImageData(300, 6, 1, 1).data;
        if (corner[3] > 0) avatarBackground = 'rgb(' + corner[0] + ', ' + corner[1] + ', ' + corner[2] + ')';
        let sum = 0;
        for (const y of [250, 330, 420]) {
          const row = ctx.getImageData(280, y, 720, 1).data;
          for (let k = 0; k < row.length; k += 4) sum = (sum * 31 + row[k] + row[k + 1] * 3 + row[k + 2] * 7) % 1000000007;
        }
        if (avatarSeen.size < 64) avatarSeen.add(sum);
        avatarFrame = frame;
        state.avatarFrames += 1;
        state.avatarDistinct = avatarSeen.size;
      } catch (e) {
        avatarErrors = 3;
        avatarFrame = null;
        log('avatarFailed', { message: errText(e) });
      }
    };
    image.onerror = () => {
      avatarBusy = false;
      avatarErrors += 1;
      if (avatarErrors >= 3) { avatarFrame = null; log('avatarFailed', { message: 'the image did not load' }); }
    };
    image.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(frozenAvatar(now / 1000));
  }

  // The camera picture: the avatar on its background; until it is ready (or if it fails), five bars
  // that follow the call's loudness.
  function drawAvatar(now) {
    const ctx = avatar.getContext('2d');
    const w = avatar.width, h = avatar.height;
    if (avatarFrame) {
      ctx.fillStyle = avatarBackground;
      ctx.fillRect(0, 0, w, h);
      ctx.drawImage(avatarFrame, 0, 0, w, h);
      return;
    }
    ctx.fillStyle = 'rgb(22, 28, 40)';
    ctx.fillRect(0, 0, w, h);
    const base = [0.26, 0.48, 0.70, 0.48, 0.26];
    const barW = 34, gap = 28, maxH = 300;
    const total = base.length * barW + (base.length - 1) * gap;
    const t = now / 1000;
    const voice = Math.min(1, state.level * 9);
    let x = (w - total) / 2;
    for (let i = 0; i < base.length; i++) {
      const idle = 0.82 + 0.10 * Math.sin(t * 1.6 + i * 0.9);
      const talk = 0.55 + 0.75 * voice * (0.6 + 0.4 * Math.sin(t * 9 + i * 1.7));
      const scale = voice > 0.04 ? Math.max(idle * 0.8, talk) : idle;
      const barH = Math.max(barW, base[i] * maxH * scale);
      ctx.fillStyle = i === 2 ? 'rgb(107, 163, 255)' : white(0.92);
      roundRect(ctx, x, h * 0.45 - barH / 2, barW, barH, barW / 2);
      ctx.fill();
      x += barW + gap;
    }
  }

  // ---- shared screen: page image + captions + note

  const frame = { image: null, html: null, token: 0, captions: [], note: null, lines: [] };
  const CAP = { x: 24, bottom: 24, width: 640, pad: 16, size: 28, lineH: 38, maxLines: 6, radius: 16 };

  // Tokens for wrapping: CJK / kana / Hangul / fullwidth break at any character, other text at spaces.
  const TOKEN = /[⺀-鿿가-힯豈-﫿＀-￯]|[^\s⺀-鿿가-힯豈-﫿＀-￯]+\s*|\s+/g;
  const capFont = (bold) => (bold ? '700 ' : '400 ') + CAP.size + 'px ' + FONT;

  // Wraps runs of {text, bold} into lines (arrays of runs) no wider than maxWidth.
  function wrapRuns(ctx, runs, maxWidth) {
    const lines = [];
    let line = [], width = 0;
    const measure = (text, bold) => { ctx.font = capFont(bold); return ctx.measureText(text).width; };
    const put = (text, bold) => {
      const last = line[line.length - 1];
      if (last && last.bold === bold) last.text += text; else line.push({ text, bold });
    };
    const breakLine = () => {
      const last = line[line.length - 1];
      if (last) last.text = last.text.replace(/\s+$/, '');
      lines.push(line.filter((r) => r.text));
      line = [];
      width = 0;
    };
    for (const run of runs) {
      for (let token of String(run.text).match(TOKEN) || []) {
        const w = measure(token, run.bold);
        if (width + w <= maxWidth) { put(token, run.bold); width += w; continue; }
        if (/^\s+$/.test(token)) { if (line.length) breakLine(); continue; }
        if (line.length) breakLine();
        while (token.length > 1 && measure(token, run.bold) > maxWidth) {
          let cut = token.length - 1;
          while (cut > 1 && measure(token.slice(0, cut), run.bold) > maxWidth) cut--;
          lines.push([{ text: token.slice(0, cut), bold: run.bold }]);
          token = token.slice(cut);
        }
        put(token, run.bold);
        width = measure(token, run.bold);
      }
    }
    if (line.some((r) => r.text.trim())) breakLine();
    return lines;
  }

  // All caption lines, oldest first, cut to the newest maxLines.
  function captionLines(ctx) {
    let lines = [];
    for (const c of frame.captions) {
      const runs = [];
      if (c.name) runs.push({ text: c.name + ': ', bold: true });
      runs.push({ text: c.text, bold: false });
      lines = lines.concat(wrapRuns(ctx, runs, CAP.width - 2 * CAP.pad));
      if (lines.length > CAP.maxLines * 4) lines = lines.slice(-CAP.maxLines);
    }
    return lines.slice(-CAP.maxLines);
  }

  function drawCaptions(ctx) {
    const lines = captionLines(ctx);
    frame.lines = lines.map((l) => l.map((r) => r.text).join(''));
    if (!lines.length) return;
    const h = CAP.pad * 2 + lines.length * CAP.lineH;
    const top = screen.height - CAP.bottom - h;
    ctx.fillStyle = 'rgba(0, 0, 0, 0.62)';
    roundRect(ctx, CAP.x, top, CAP.width, h, CAP.radius);
    ctx.fill();
    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
    lines.forEach((line, i) => {
      let x = CAP.x + CAP.pad;
      const y = top + CAP.pad + (i + 1) * CAP.lineH - 10;
      for (const run of line) {
        ctx.font = capFont(run.bold);
        ctx.fillStyle = white(run.bold ? 1 : 0.94);
        ctx.fillText(run.text, x, y);
        x += ctx.measureText(run.text).width;
      }
    });
  }

  function drawNote(ctx) {
    if (!frame.note) return;
    ctx.font = '500 22px ' + FONT;
    let text = frame.note;
    const maxW = 800;
    while (text.length > 1 && ctx.measureText(text).width > maxW) text = text.slice(0, -1);
    if (text !== frame.note) text += '…';
    const w = ctx.measureText(text).width + 36, h = 40;
    const x = screen.width - 24 - w, y = 24;
    ctx.fillStyle = 'rgba(0, 0, 0, 0.55)';
    roundRect(ctx, x, y, w, h, h / 2);
    ctx.fill();
    ctx.fillStyle = white(0.9);
    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
    ctx.fillText(text, x + 18, y + 28);
  }

  let lastScreenDraw = 0;
  function drawScreen() {
    lastScreenDraw = performance.now();
    const ctx = screen.getContext('2d');
    const w = screen.width, h = screen.height;
    ctx.fillStyle = 'rgb(15, 19, 28)';
    ctx.fillRect(0, 0, w, h);
    if (frame.image) {
      ctx.drawImage(frame.image, 0, 0, w, h);
    } else {
      // Idle screen: the bot's name, centred.
      ctx.font = '600 64px ' + FONT;
      ctx.fillStyle = white(0.92);
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(cfg.name || 'Assistant', w / 2, h / 2);
    }
    drawCaptions(ctx);
    drawNote(ctx);
  }

  // HTML document -> SVG foreignObject string (XHTML), drawable as an image.
  function pageSVG(html) {
    const doc = new DOMParser().parseFromString(trusted(String(html)), 'text/html');
    const ser = new XMLSerializer();
    const styles = Array.from(doc.querySelectorAll('style')).map((s) => ser.serializeToString(s)).join('');
    const body = doc.body ? ser.serializeToString(doc.body) : '';
    // The wrapper is an <html> element (XHTML namespace) holding the serialized <body>, so that the page's
    // `html { … }` and `body { … }` rules match by element name, as they do in a real document. (`:root` matches
    // the <svg> root: custom properties defined there still inherit into the page.) The host's pages set
    // `html, body { width: 1920px; height: 1080px }`, so the body background covers the whole canvas.
    return '<svg xmlns="http://www.w3.org/2000/svg" width="1920" height="1080"><foreignObject width="100%" height="100%">'
      + '<html xmlns="http://www.w3.org/1999/xhtml" style="display:block;width:1920px;height:1080px;overflow:hidden">'
      + styles + body + '</html></foreignObject></svg>';
  }

  function setPage(html) {
    const token = ++frame.token;
    if (html === null || html === undefined) { frame.html = null; frame.image = null; return; }
    let src;
    try { src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(pageSVG(html)); } catch (e) {
      log('frameFailed', { message: errText(e) });
      return;
    }
    const image = new Image();
    image.onload = () => {
      if (token !== frame.token) return;
      frame.html = html;
      frame.image = image;
      drawScreen();
    };
    // Keep the previous picture.
    image.onerror = () => { if (token === frame.token) log('frameFailed', { message: 'the page image did not load', bytes: String(html).length }); };
    image.src = src;
  }

  // ---- draw loop (started with the first camera or share track)

  let lastAvatarDraw = 0, drawLoop = 0;
  function animateAvatar() {
    const now = performance.now();
    if (now - lastAvatarDraw < 70) return;
    lastAvatarDraw = now;
    renderAvatarFrame(now);
    drawAvatar(now);
  }
  const liveTracks = (set) => Array.from(set).filter((t) => t.readyState !== 'ended');
  function drawTick() {
    if (liveTracks(cameraTracks).length) animateAvatar();
    if (state.sharing && performance.now() - lastScreenDraw >= 190) drawScreen();
  }
  function startDrawLoop() {
    if (drawLoop || state.dead) return;
    drawLoop = every(drawTick, 80);
  }

  // ---------------------------------------------------------------- fake devices

  const ownTracks = new WeakSet();
  const cameraTracks = new Set(), shareTracks = new Set();
  let micCtx = null, micDst = null;
  const AC = window.AudioContext || window.webkitAudioContext;

  function describeTrack(track, label, settings) {
    ownTracks.add(track);
    try { Object.defineProperty(track, 'label', { get: () => label, configurable: true }); } catch (e) { /* keep the native label */ }
    const realSettings = track.getSettings ? track.getSettings.bind(track) : () => ({});
    track.getSettings = () => Object.assign({}, realSettings(), settings);
    track.applyConstraints = () => Promise.resolve();
    return track;
  }

  // The microphone: one destination node; the bot's speech plays into it. A muted oscillator keeps
  // the track producing frames.
  function ensureMic() {
    if (micCtx) return;
    micCtx = new AC();
    micDst = micCtx.createMediaStreamDestination();
    const osc = micCtx.createOscillator();
    const gain = micCtx.createGain();
    gain.gain.value = 0;
    osc.connect(gain).connect(micDst);
    osc.start();
  }

  // Every microphone track handed to the page, and the clones the page makes of them. The host
  // reads the count: zero live tracks means this frame's speech has no path into the meeting.
  // Held weakly: a track the page dropped without stop() must not stay alive, or stay counted,
  // because of this list.
  const micTracks = new WeakSet();
  let micRefs = [];
  function ownMicTrack(track) {
    if (micTracks.has(track)) return track;
    micTracks.add(track);
    micRefs.push(typeof WeakRef === 'function' ? new WeakRef(track) : { deref: () => track });
    return describeTrack(track, 'Meeting Bot Microphone', { deviceId: 'bot-mic', groupId: 'bot' });
  }
  // A clone of a microphone track is a microphone track too. The page can clone the track, or
  // clone a stream that holds it (the browser then clones each track itself, in the same order).
  // Both are caught on the prototypes: that covers a call made through the prototype and a stream
  // the page built itself.
  try {
    const Track = window.MediaStreamTrack, Stream = window.MediaStream;
    if (Track && Track.prototype && typeof Track.prototype.clone === 'function') {
      const cloneTrack = Track.prototype.clone;
      Track.prototype.clone = function () {
        const copy = cloneTrack.call(this);
        if (micTracks.has(this)) ownMicTrack(copy);
        return copy;
      };
    }
    if (Stream && Stream.prototype && typeof Stream.prototype.clone === 'function') {
      const cloneStream = Stream.prototype.clone;
      Stream.prototype.clone = function () {
        const from = this.getAudioTracks();
        const copy = cloneStream.call(this);
        const to = copy.getAudioTracks();
        from.forEach((track, i) => { if (micTracks.has(track) && to[i]) ownMicTrack(to[i]); });
        return copy;
      };
    }
  } catch (e) { log('overrideFailed', { key: 'clone' }); }

  function micTrack() {
    ensureMic();
    return ownMicTrack(micDst.stream.getAudioTracks()[0].clone());
  }

  function micTrackCounts() {
    let live = 0, enabled = 0;
    micRefs = micRefs.filter((ref) => {
      const track = ref.deref();
      if (!track || track.readyState === 'ended') return false;   // collected, or stopped
      live += 1;
      if (track.enabled !== false) enabled += 1;
      return true;
    });
    return { live, enabled };
  }

  function avatarTrack() {
    const track = avatar.captureStream(12).getVideoTracks()[0];
    cameraTracks.add(track);
    drawAvatar(performance.now());
    startDrawLoop();
    return describeTrack(track, 'Meeting Bot Camera', {
      deviceId: 'bot-cam', groupId: 'bot', width: avatar.width, height: avatar.height, frameRate: 12, facingMode: 'user',
    });
  }

  function screenTrack() {
    const track = screen.captureStream(5).getVideoTracks()[0];
    describeTrack(track, 'Meeting Bot Screen', {
      deviceId: 'bot-screen', width: screen.width, height: screen.height, frameRate: 5, displaySurface: 'monitor',
    });
    shareTracks.add(track);
    const stop = track.stop.bind(track);
    track.stop = () => { stop(); shareTracks.delete(track); refreshSharing(); };
    track.addEventListener('ended', () => { shareTracks.delete(track); refreshSharing(); });
    return track;
  }

  function refreshSharing() {
    const on = liveTracks(shareTracks).length > 0;
    if (state.sharing === on) return;
    state.sharing = on;
    log('sharing', { on });
    publish();
  }

  const fakeDevices = () => [
    { deviceId: 'bot-mic', kind: 'audioinput', label: 'Meeting Bot Microphone', groupId: 'bot' },
    { deviceId: 'bot-cam', kind: 'videoinput', label: 'Meeting Bot Camera', groupId: 'bot' },
  ].map((d) => Object.assign(d, { toJSON() { return { deviceId: d.deviceId, kind: d.kind, label: d.label, groupId: d.groupId }; } }));

  const media = {
    async getUserMedia(constraints) {
      const c = constraints || {};
      const stream = new MediaStream();
      if (c.audio) stream.addTrack(micTrack());
      if (c.video) stream.addTrack(avatarTrack());
      log('getUserMedia', { audio: Boolean(c.audio), video: Boolean(c.video) });
      return stream;
    },
    async getDisplayMedia() {
      const stream = new MediaStream([screenTrack()]);
      drawScreen();
      startDrawLoop();
      refreshSharing();
      log('getDisplayMedia');
      return stream;
    },
    async enumerateDevices() { return fakeDevices(); },
    getSupportedConstraints() {
      return { width: true, height: true, frameRate: true, facingMode: true, deviceId: true, groupId: true, echoCancellation: true };
    },
  };

  let md = navigator.mediaDevices;
  if (!md) {
    md = new EventTarget();
    try { Object.defineProperty(navigator, 'mediaDevices', { value: md, configurable: true }); } catch (e) { log('noMediaDevices'); }
  }
  // On the instance and on the prototype: Teams calls MediaDevices.prototype.getUserMedia.call(...),
  // which an instance property alone does not catch.
  const mediaProto = window.MediaDevices && window.MediaDevices.prototype;
  for (const key of Object.keys(media)) {
    try { md[key] = media[key]; } catch (e) { log('overrideFailed', { key }); }
    if (mediaProto) {
      try {
        Object.defineProperty(mediaProto, key, { value: media[key], configurable: true, writable: true });
      } catch (e) { log('overrideFailed', { key, where: 'prototype' }); }
    }
  }

  if (navigator.permissions && navigator.permissions.query) {
    const realQuery = navigator.permissions.query.bind(navigator.permissions);
    const query = (descriptor) => {
      const name = descriptor && descriptor.name;
      if (name === 'camera' || name === 'microphone' || name === 'display-capture') {
        const status = new EventTarget();
        return Promise.resolve(Object.assign(status, { state: 'granted', name, onchange: null }));
      }
      return realQuery(descriptor);
    };
    navigator.permissions.query = query;
    if (window.Permissions && window.Permissions.prototype) {
      try {
        Object.defineProperty(window.Permissions.prototype, 'query', { value: query, configurable: true, writable: true });
      } catch (e) { log('overrideFailed', { key: 'permissions.query' }); }
    }
  }

  // ---------------------------------------------------------------- local playback muted

  // The bot plays nothing out loud: the host machine may sit in the same call.
  const MediaEl = window.HTMLMediaElement;
  const mutedDescriptor = MediaEl && Object.getOwnPropertyDescriptor(MediaEl.prototype, 'muted');
  if (mutedDescriptor && mutedDescriptor.set) {
    const realPlay = MediaEl.prototype.play;
    Object.defineProperty(MediaEl.prototype, 'muted', {
      configurable: true,
      get() { return mutedDescriptor.get.call(this); },
      set(value) { mutedDescriptor.set.call(this, cfg.muted ? true : value); },
    });
    MediaEl.prototype.play = function play() {
      if (cfg.muted) mutedDescriptor.set.call(this, true);
      return realPlay.apply(this, arguments);
    };
  }
  function applyMute() {
    if (!mutedDescriptor || !mutedDescriptor.set) return;
    all(UI.sel.media, true).forEach((el) => mutedDescriptor.set.call(el, Boolean(cfg.muted)));
  }

  // ---------------------------------------------------------------- remote audio tap

  // The tap reads ONLY the receiver tracks of RTCPeerConnections (remote participants) and never
  // our own tracks, so the bot's speech is not fed back into the transcript or the barge-in check.
  let tapCtx = null, tapMixer = null;
  const tapped = new WeakSet();
  const tapNodes = [];
  const pcm = { buf: new Int16Array(TUNE.chunkSamples), len: 0 };
  let bargeMs = 0;
  // Remote voice activity, for the host's turn-taking (it speaks only after a pause).
  const voice = { on: false, loudMs: 0, quietMs: 0 };

  function onAudio(event) {
    drawTick();                          // timers are throttled in background tabs; audio is not
    if (state.dead) return;
    const input = event.inputBuffer.getChannelData(0);
    const ratio = tapCtx.sampleRate / TUNE.pcmRate;
    // Box-average down to 16 kHz. Up to `ratio` samples at the end of a buffer are dropped.
    const count = Math.floor(input.length / ratio);
    let energy = 0;
    const send = state.tapped > 0 || (state.recognised && state.stage === 'inMeeting');
    for (let i = 0; i < count; i++) {
      const start = Math.floor(i * ratio), end = Math.max(start + 1, Math.floor((i + 1) * ratio));
      let sum = 0;
      for (let j = start; j < end; j++) sum += input[j];
      const value = sum / (end - start);
      energy += value * value;
      if (!send) continue;
      pcm.buf[pcm.len++] = Math.max(-32768, Math.min(32767, Math.round(value * 32767)));
      if (pcm.len === pcm.buf.length) {
        emit({ t: 'audio', pcm: toBase64(new Uint8Array(pcm.buf.buffer)) });
        pcm.len = 0;
      }
    }
    if (!send) pcm.len = 0;
    const rms = Math.sqrt(energy / Math.max(1, count));
    state.level = state.level * 0.7 + rms * 0.3;
    // "voice" on / off, only while in the meeting. heldMs = how long it was quiet before the report.
    if (send) {
      const ms = (count / TUNE.pcmRate) * 1000;
      if (rms > TUNE.bargeRms) {
        voice.quietMs = 0;
        voice.loudMs += ms;
        if (!voice.on && voice.loudMs >= TUNE.voiceOnMs) { voice.on = true; emit({ t: 'voice', on: true }); }
      } else {
        voice.loudMs = 0;
        voice.quietMs += ms;
        if (voice.on && voice.quietMs >= TUNE.voiceOffMs) {
          voice.on = false;
          emit({ t: 'voice', on: false, heldMs: Math.round(voice.quietMs) });
        }
      }
    }
    // Barge-in: remote voice for bargeMs while the bot is speaking.
    if (speech.playing && !speech.barged && rms > TUNE.bargeRms) {
      bargeMs += (count / TUNE.pcmRate) * 1000;
      if (bargeMs >= TUNE.bargeMs) {
        speech.barged = true;
        bargeMs = 0;
        emit({ t: 'bargeIn' });
        log('bargeIn');
        stopSpeaking();
      }
    } else {
      bargeMs = 0;
    }
  }

  function toBase64(bytes) {
    let binary = '';
    for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192));
    return btoa(binary);
  }

  function ensureTap() {
    if (tapCtx || state.dead) return;
    tapCtx = new AC();
    tapMixer = tapCtx.createGain();
    const processor = tapCtx.createScriptProcessor(2048, 1, 1);
    const silence = tapCtx.createGain();
    silence.gain.value = 0;
    tapMixer.connect(processor);
    processor.connect(silence).connect(tapCtx.destination);
    tapNodes.push(processor, silence);
    processor.onaudioprocess = onAudio;
  }

  function tap(track) {
    if (state.dead || !track || track.kind !== 'audio' || tapped.has(track) || ownTracks.has(track) || track.readyState === 'ended') return;
    tapped.add(track);
    try {
      ensureTap();
      const source = tapCtx.createMediaStreamSource(new MediaStream([track]));
      source.connect(tapMixer);
      tapNodes.push(source);
      track.addEventListener('ended', () => { try { source.disconnect(); } catch (e) { /* already gone */ } });
      state.tapped += 1;
      log('audioTapped', { total: state.tapped, rate: tapCtx.sampleRate, context: tapCtx.state });
    } catch (e) {
      log('audioTapFailed', { message: errText(e) });
    }
  }

  function closeTap() {
    for (const node of tapNodes) { try { node.disconnect(); } catch (e) { /* gone */ } }
    tapNodes.length = 0;
    if (tapCtx) { try { tapCtx.close(); } catch (e) { /* gone */ } }
    tapCtx = null;
    tapMixer = null;
  }

  // Every call path of a peer connection goes through one of these methods, so patching them finds
  // each connection without replacing the constructor.
  const connections = new Set();
  const PC = window.RTCPeerConnection || window.webkitRTCPeerConnection;
  if (PC) {
    const register = (pc) => {
      if (connections.has(pc)) return;
      connections.add(pc);
      pc.addEventListener('track', (event) => tap(event.track));
    };
    for (const method of ['createOffer', 'createAnswer', 'setLocalDescription', 'setRemoteDescription', 'addTrack', 'addTransceiver']) {
      const original = PC.prototype[method];
      if (typeof original !== 'function') continue;
      PC.prototype[method] = function patched() {
        register(this);
        return original.apply(this, arguments);
      };
    }
  }

  function scanAudio() {
    for (const pc of connections) {
      if (pc.connectionState === 'closed') { connections.delete(pc); continue; }
      try { pc.getReceivers().forEach((receiver) => tap(receiver.track)); } catch (e) { /* closed meanwhile */ }
    }
    if (tapCtx && tapCtx.state === 'suspended') tapCtx.resume().catch(() => {});
  }

  function resumeAll() {
    const contexts = [tapCtx, micCtx].filter((c) => c && c.state === 'suspended');
    return Promise.all(contexts.map((c) => c.resume().catch(() => {}))).then(() => undefined);
  }
  ['pointerdown', 'keydown'].forEach((type) => window.addEventListener(type, () => { resumeAll(); }, true));

  // ---------------------------------------------------------------- speech out

  // seq: the number of this playback (one playback = from the first chunk until it has drained or was stopped).
  const speech = { playing: false, ending: false, barged: false, nextAt: 0, sources: new Set(), lastAt: 0, seq: 0 };

  function fromBase64(b64) {
    const binary = atob(String(b64 || ''));
    const samples = new Float32Array(binary.length >> 1);
    for (let i = 0; i < samples.length; i++) {
      let v = binary.charCodeAt(2 * i) | (binary.charCodeAt(2 * i + 1) << 8);
      if (v >= 0x8000) v -= 0x10000;
      samples[i] = v / 32768;
    }
    return samples;
  }

  function speak(b64) {
    if (state.dead) return false;
    let samples;
    try { samples = fromBase64(b64); } catch (e) { log('speakFailed', { message: errText(e) }); return false; }
    if (!samples.length) return false;
    ensureMic();
    if (micCtx.state === 'suspended') micCtx.resume().catch(() => {});
    if (!speech.playing) {
      speech.playing = true;
      speech.seq += 1;
      speech.ending = false;
      speech.barged = false;
      wantMic = true;
      const clicked = openMic();
      speech.nextAt = micCtx.currentTime + (clicked ? TUNE.unmuteLeadSec : 0.05);
      emit({ t: 'speech', playing: true });
    }
    const buffer = micCtx.createBuffer(1, samples.length, TUNE.speechRate);
    buffer.getChannelData(0).set(samples);
    const source = micCtx.createBufferSource();
    source.buffer = buffer;
    source.connect(micDst);
    const at = Math.max(speech.nextAt, micCtx.currentTime + 0.02);
    source.onended = () => {
      speech.sources.delete(source);
      try { source.disconnect(); } catch (e) { /* gone */ }
      drained();
    };
    source.start(at);
    speech.nextAt = at + buffer.duration;
    speech.sources.add(source);
    return true;
  }

  function drained() {
    if (speech.playing && speech.ending && speech.sources.size === 0) finishSpeech();
  }

  // What the host needs to tell whether the speech reached the meeting: the Teams microphone as
  // the page shows it (true / false / null = not readable), whether its button was found, the
  // microphone tracks the page holds, and the audio context.
  function voicePath() {
    const el = micButton();
    state.mic = readMic(el);
    return { mic: state.mic, micFound: Boolean(el), tracks: micTrackCounts(), ctx: micCtx ? micCtx.state : null };
  }

  function finishSpeech() {
    speech.lastAt = Date.now();
    speech.playing = false;
    speech.ending = false;
    speech.nextAt = 0;
    // The Teams microphone stays on: the track is silent between speeches, and the in-meeting
    // button may not be readable (then a microphone turned off here could not be turned on again).
    wantMic = false;
    emit(Object.assign({ t: 'speech', playing: false }, voicePath()));
  }

  function endSpeech() {
    if (!speech.playing) return;
    speech.ending = true;
    drained();
  }

  function stopSpeaking() {
    for (const source of speech.sources) {
      source.onended = null;
      try { source.stop(); } catch (e) { /* not started */ }
      try { source.disconnect(); } catch (e) { /* gone */ }
    }
    speech.sources.clear();
    if (speech.playing) finishSpeech();
  }

  // ---------------------------------------------------------------- DOM helpers

  const visible = (el) => {
    try { return Boolean(el && el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden'); } catch (e) { return false; }
  };
  // Visible elements matching any of the selectors, deduplicated, in selector order.
  function all(selectors, includeHidden) {
    const out = [];
    for (const selector of selectors) {
      try {
        document.querySelectorAll(selector).forEach((el) => {
          if ((includeHidden || visible(el)) && !out.includes(el)) out.push(el);
        });
      } catch (e) { /* selector not supported */ }
    }
    return out;
  }
  const first = (selectors) => {
    for (const selector of selectors) {
      try {
        const el = Array.from(document.querySelectorAll(selector)).find(visible);
        if (el) return el;
      } catch (e) { /* selector not supported */ }
    }
    return null;
  };
  const labelOf = (el) => ((el.getAttribute('aria-label') || '') + ' ' + (el.innerText || '')).trim();
  const byText = (pattern) => all(UI.sel.clickable).find((el) => pattern.test(labelOf(el))) || null;
  // Text matching stays off in frames that have not shown the meeting UI (top frame excepted).
  const textOk = () => isTop || state.recognised;
  const find = (selectors, pattern) => first(selectors) || (pattern && textOk() ? byText(pattern) : null);
  let textCache = null;
  const pageText = () => {
    if (textCache === null) textCache = String((document.body && document.body.innerText) || '').slice(0, 30000);
    return textCache;
  };
  const closestAny = (el, selectors) => {
    for (const s of selectors) { try { const hit = el.closest(s); if (hit) return hit; } catch (e) { /* unsupported */ } }
    return null;
  };
  const within = (root, selectors) => {
    for (const s of selectors) { try { const hit = root.querySelector(s); if (hit) return hit; } catch (e) { /* unsupported */ } }
    return null;
  };

  const clicked = {};
  function clickOnce(key, el, everyMs) {
    if (!el) return false;
    const now = Date.now();
    if (clicked[key] && now - clicked[key] < (everyMs || 8000)) return false;
    clicked[key] = now;
    el.click();
    log('assistClick', { key });
    return true;
  }

  function setInputValue(input, value) {
    const proto = window.HTMLInputElement && window.HTMLInputElement.prototype;
    const desc = proto && Object.getOwnPropertyDescriptor(proto, 'value');
    input.focus();
    if (desc && desc.set) desc.set.call(input, value); else input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }

  const isDisabled = (el) => Boolean(el.disabled) || el.getAttribute('aria-disabled') === 'true';
  const switchOn = (el) => {
    if (el.tagName === 'INPUT') return Boolean(el.checked);
    const v = UI.attr.checked.map((a) => el.getAttribute(a)).find((x) => x === 'true' || x === 'false');
    return v === undefined ? null : v === 'true';
  };
  // Puts a pre-join switch in the wanted position. True when it is there or the page has none.
  function ensureSwitch(key, el, wanted) {
    if (!el) return true;
    if (isDisabled(el)) return false;
    const on = switchOn(el);
    if (on === null) return true;
    if (on === wanted) return true;
    clickOnce(key, el, 4000);
    return false;
  }

  // ---------------------------------------------------------------- microphone, speaker, roster

  let wantMic = false;      // true while the bot speaks. Otherwise the microphone stays as it is
  const micButton = () => find(UI.sel.mic, UI.text.micToggle);
  function readMic(el) {
    if (!el) return null;
    const ds = el.getAttribute(UI.attr.micState);
    if (ds) {
      if (UI.text.micStateOn.test(ds)) return true;
      if (UI.text.micStateOff.test(ds)) return false;
    }
    const sw = switchOn(el);
    if (sw !== null) return sw;
    // Off first: the label that offers "unmute" also contains "mute".
    const label = labelOf(el);
    if (UI.text.micLabelOff.test(label)) return false;
    if (UI.text.micLabelOn.test(label)) return true;
    return null;
  }
  // Puts the pre-join microphone switch on. It reads the switch like the in-meeting button (state
  // attribute, switch value, then label), so a button that only says "Unmute" is not taken as on.
  // True when the microphone is on. Also true when the page has no switch or the state is not
  // readable, unless the script already asked for the microphone: from then on only a switch that
  // reads on counts. The switch can be disabled, unreadable or gone for a moment while Teams
  // applies the click. The caller bounds that wait (TUNE.micConfirmMs).
  let prejoinMicAsked = false;
  function ensureMicOn(el) {
    const usable = Boolean(el) && !isDisabled(el);
    const on = usable ? readMic(el) : null;
    if (on) { prejoinMicAsked = false; return true; }
    if (on === false) {
      prejoinMicAsked = true;
      clickOnce('mute', el, 4000);
      return false;
    }
    if (prejoinMicAsked || (el && !usable)) return false;
    if (el) logMiss('prejoinMic');
    return true;
  }
  // Clicks the Teams microphone toggle when the page shows the microphone off (somebody muted the
  // bot). True when it clicked. Unknown state: no click, because a click could turn a live
  // microphone off. The script never turns the microphone off.
  function openMic(everyMs) {
    const el = micButton();
    const now = readMic(el);
    state.mic = now;
    if (now === null) { logMiss('micState', { found: Boolean(el) }); return false; }
    if (now) return false;
    return clickOnce('micOn', el, everyMs || 1500);
  }

  const norm = (s) => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();
  function cleanName(raw) {
    let s = String(raw || '').split('\n')[0];
    for (const re of UI.text.nameNoise) s = s.replace(re, '');
    s = s.replace(/[\s,，、:：]+$/, '').trim();
    return s && s.length <= 80 ? s : null;
  }
  const isBot = (name) => Boolean(cfg.name) && norm(name) === norm(cfg.name);
  function tileName(tile) {
    const el = within(tile, UI.sel.tileName);
    return cleanName(el ? (el.innerText || el.textContent) : tile.getAttribute('aria-label'));
  }

  // One non-bot name marked as speaking, else null. Also notes whether the bot's own name is marked.
  let ownNameSpeaking = false;
  function readSpeaker() {
    const names = new Set();
    ownNameSpeaking = false;
    for (const el of all(UI.sel.speaking)) {
      const tile = closestAny(el, UI.sel.tile);
      const name = (tile && tileName(tile)) || cleanName(el.getAttribute('aria-label'));
      if (!name) return null;
      if (isBot(name)) ownNameSpeaking = true;
      else names.add(name);
    }
    return names.size === 1 ? Array.from(names)[0] : null;
  }

  // GUESS (built on the tile selectors above, never seen on a live page): another participant carries
  // the bot's own display name. That happens when the bot joined under a person's name and that
  // person is in the meeting too. Two signs: two stage tiles with the name, or the name is marked as
  // speaking on three ticks in a row while the bot has been silent for 3 s. Held for twinHoldMs.
  let twinStreak = 0, twinUntil = 0;
  function readTwin() {
    if (!cfg.name) return false;
    const now = Date.now();
    if (speech.playing) speech.lastAt = now;
    let same = 0;
    for (const tile of all(UI.sel.stageTile)) {
      const name = tileName(tile);
      if (name && isBot(name)) same += 1;
    }
    twinStreak = ownNameSpeaking && !speech.playing && now - speech.lastAt > 3000 ? twinStreak + 1 : 0;
    if (same >= 2 || twinStreak >= 3) twinUntil = now + TUNE.twinHoldMs;
    return now < twinUntil;
  }

  // Participants other than the bot: roster badge first, then stage tiles; null when unsure.
  function readOthers() {
    for (const el of all(UI.sel.rosterCount)) {
      const m = labelOf(el).replace(UI.text.countNoise, ' ').match(/\d+/);
      const n = m ? Number(m[0]) : 0;
      if (n >= 1 && n < 10000) return n - 1;
    }
    if (first(UI.sel.overflowTile)) return null;
    const tiles = all(UI.sel.stageTile);
    if (!tiles.length) return null;
    const names = new Set();
    for (const tile of tiles) {
      const name = tileName(tile);
      if (!name) return null;
      if (!isBot(name)) names.add(norm(name));
    }
    return names.size;
  }

  // ---------------------------------------------------------------- stage machine

  let joinClicked = false, wasInMeeting = false, autoShareAt = 0, shareAttempts = 0;
  let prejoinSince = 0, nameSeen = false, meetingSince = 0, goneSince = 0;
  let lastPublished = '', lastPublishAt = 0;

  function snapshot() {
    return {
      t: 'state', stage: state.stage, sharing: state.sharing, canShare: state.canShare,
      micOn: state.mic === true, others: state.others, speaker: state.speaker, twin: state.twin,
    };
  }
  // Emits "state" when it changed or statePeriodMs passed; never from a frame without the meeting UI.
  function publish() {
    if (!state.recognised) return;
    const msg = snapshot();
    const key = JSON.stringify(msg);
    const now = Date.now();
    if (key === lastPublished && now - lastPublishAt < TUNE.statePeriodMs) return;
    lastPublished = key;
    lastPublishAt = now;
    emit(msg);
  }

  function setStage(stage, detail) {
    state.recognised = true;
    if (stage === state.stage) return;
    log('stage', Object.assign({ from: state.stage || null, to: stage }, detail || {}));
    state.stage = stage;
    if (stage !== 'inMeeting') { state.canShare = null; state.others = null; state.speaker = null; state.twin = false; }
    if (stage === 'ended') shutdown();
    publish();
  }

  function shutdown() {
    stopSpeaking();
    state.dead = true;
    for (const id of Array.from(timers)) cancel(id);
    drawLoop = 0;
    closeTap();
  }

  function lobbyShown() {
    if (!state.recognised) return false;
    return Boolean(first(UI.sel.lobby)) || (textOk() && UI.text.lobby.test(pageText()));
  }
  function deniedShown() {
    if (!state.recognised) return false;
    return Boolean(first(UI.sel.denied)) || (textOk() && UI.text.denied.test(pageText()));
  }
  function endedShown() {
    return Boolean(first(UI.sel.ended)) || (textOk() && (Boolean(byText(UI.text.rejoin)) || UI.text.ended.test(pageText())));
  }

  function assist() {
    textCache = null;
    if (state.dead) return;
    const hangup = first(UI.sel.hangup);
    // Lobby before hang-up: the lobby screen may carry a leave button too.
    if (!wasInMeeting) {
      if (deniedShown()) { setStage('failed', { reason: 'denied' }); return; }
      if (lobbyShown()) { setStage('lobby'); return; }
    }
    if (hangup) {
      goneSince = 0;
      if (!wasInMeeting) {
        wasInMeeting = true;
        meetingSince = Date.now();
        autoShareAt = Date.now() + 4000;
      }
      setStage('inMeeting');
      inMeeting();
      return;
    }
    if (wasInMeeting) {
      if (endedShown()) { setStage('ended'); return; }
      if (!goneSince) goneSince = Date.now();
      if (Date.now() - goneSince >= TUNE.goneGraceMs) setStage('ended', { reason: 'meetingUiGone' });
      return;
    }
    if (!cfg.assist) return;
    if (first(UI.sel.retry)) { setStage('failed', { reason: 'retry' }); prejoinSince = 0; return; }

    const web = find(UI.sel.web, UI.text.web);
    if (web) { setStage('launcher'); clickOnce('web', web); return; }

    const join = find(UI.sel.join, UI.text.join);
    if (join) {
      setStage('prejoin');
      if (!prejoinSince) prejoinSince = Date.now();
      const waited = Date.now() - prejoinSince;
      if (!cfg.name) { logMiss('noName'); return; }
      const name = first(UI.sel.name);
      if (name) {
        nameSeen = true;
        if (name.value !== cfg.name) { setInputValue(name, cfg.name); return; }
      } else if (!nameSeen && waited < 6000) {
        return;                              // the name field can appear after the meeting is found
      }
      // Camera on, so the avatar shows in the bot's tile (off when the host's role has no camera).
      // Microphone on from the start and for the whole meeting: its track is silent unless the bot
      // speaks. The bot is then heard without the in-meeting microphone button (a GUESS selector).
      const camera = ensureSwitch('video', first(UI.sel.video), cfg.camera);
      const microphone = ensureMicOn(first(UI.sel.mute));
      // A microphone the script asked for gets a little longer than the rest to read on: the
      // click needs a tick to show, and Teams may take the setting at Join. The limit stays
      // bounded, so a switch that never shows on cannot keep the bot out of the meeting.
      const limit = TUNE.prejoinWaitMs + (prejoinMicAsked ? TUNE.micConfirmMs : 0);
      if (!(camera && microphone) && waited < limit) return;
      if (!isDisabled(join) && clickOnce('join', join, 15000)) joinClicked = true;
      return;
    }
    if (joinClicked) setStage('joining');
  }

  function inMeeting() {
    const share = first(UI.sel.share);
    if (state.sharing) state.canShare = true;
    else if (share) state.canShare = !isDisabled(share);
    else state.canShare = Date.now() - meetingSince >= TUNE.shareUnknownMs ? false : null;
    if (!share) logMiss('share');
    state.speaker = readSpeaker();
    state.others = readOthers();
    state.twin = readTwin();
    // While the bot speaks, the Teams microphone must be on.
    state.mic = readMic(micButton());
    if (wantMic && state.mic === false) openMic(3000);
    if (cfg.share && !state.sharing && autoShareAt && Date.now() >= autoShareAt) {
      // Two automatic attempts, 16 s apart; after that only share(true).
      shareAttempts += 1;
      autoShareAt = shareAttempts < 2 ? Date.now() + 16000 : 0;
      requestShare();
    }
  }

  // Opens the meeting's own share menu. The page then calls getDisplayMedia, which returns the canvas.
  function requestShare() {
    if (state.sharing) return 'sharing';
    if (state.dead) return 'ended';
    const share = first(UI.sel.share);
    if (!share) { log('shareButtonMissing'); return 'missing'; }
    if (isDisabled(share)) { log('shareButtonDisabled'); return 'disabled'; }
    const before = new Set(uiLines());
    share.click();
    log('assistClick', { key: 'share' });
    let tries = 0;
    const timer = every(() => {
      tries += 1;
      if (tries === 3 && !state.sharing) log('shareMenu', { ui: uiLines().filter((line) => !before.has(line)).slice(0, 25) });
      if (state.sharing || tries > 10) { cancel(timer); return; }
      const option = find(UI.sel.screen, UI.text.screen);
      if (option && option !== share) { cancel(timer); option.click(); log('assistClick', { key: 'screen' }); }
    }, 500);
    return 'clicked';
  }

  function stopShare() {
    if (!state.sharing) return 'notSharing';
    const control = find(UI.sel.stopShare, UI.text.stopShare);
    if (control) { control.click(); log('assistClick', { key: 'stopShare' }); return 'clicked'; }
    // No control found: end the track and tell the page, as the browser would.
    for (const track of Array.from(shareTracks)) {
      track.stop();
      try { track.dispatchEvent(new Event('ended')); } catch (e) { /* no listeners */ }
    }
    refreshSharing();
    return 'stopped';
  }

  // A short list of what the page offers, for diagnostics.
  function uiLines() {
    return all(UI.sel.describe).slice(0, 90)
      .map((el) => [String(el.tagName || '').toLowerCase(), el.getAttribute('data-tid') || '', el.id || '',
        (el.getAttribute('aria-label') || el.getAttribute('placeholder') || '').slice(0, 50),
        String(el.innerText || el.value || '').trim().replace(/\s+/g, ' ').slice(0, 50)].join(' | '));
  }

  function tick() {
    scanAudio();
    applyMute();
    assist();
    for (const track of Array.from(shareTracks)) if (track.readyState === 'ended') shareTracks.delete(track);
    refreshSharing();
    if (!state.dead) publish();
  }
  every(tick, 1000);

  // ---------------------------------------------------------------- measure

  function measure(html) {
    return new Promise((resolve, reject) => {
      const host = document.body || document.documentElement;
      if (!host) { reject(new Error('no document to measure in')); return; }
      const iframe = document.createElement('iframe');
      iframe.setAttribute('sandbox', 'allow-same-origin');
      iframe.setAttribute('aria-hidden', 'true');
      iframe.setAttribute('tabindex', '-1');
      iframe.style.cssText = 'position:fixed;left:-20000px;top:0;width:1920px;height:1080px;border:0;opacity:0;pointer-events:none';
      let done = false;
      const finish = (fn, value) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        try { iframe.remove(); } catch (e) { try { host.removeChild(iframe); } catch (e2) { /* gone */ } }
        fn(value);
      };
      const timer = setTimeout(() => finish(reject, new Error('measure timed out')), 5000);
      iframe.onload = () => {
        try {
          const d = iframe.contentDocument.documentElement;
          finish(resolve, { width: d.clientWidth, height: d.clientHeight, scrollWidth: d.scrollWidth, scrollHeight: d.scrollHeight });
        } catch (e) { finish(reject, e); }
      };
      iframe.srcdoc = trusted(String(html || ''));
      host.appendChild(iframe);
    });
  }

  // ---------------------------------------------------------------- host interface

  window.__meetBot = {
    config(next) {
      const n = next || {};
      if (typeof n.name === 'string') cfg.name = n.name.trim();
      if (typeof n.avatarSVG === 'string') { cfg.avatarSVG = n.avatarSVG; avatarErrors = 0; }
      if (typeof n.muted === 'boolean') { cfg.muted = n.muted; applyMute(); }
      if (typeof n.assist === 'boolean') cfg.assist = n.assist;
      if (typeof n.camera === 'boolean') cfg.camera = n.camera;
      if (typeof n.share === 'boolean') cfg.share = n.share;
      if (!frame.image) drawScreen();
    },
    kick() {
      if (!state.dead) { try { ensureTap(); ensureMic(); } catch (e) { log('kickFailed', { message: errText(e) }); } }
      return resumeAll();
    },
    setFrame(next) {
      const n = next || {};
      if ('html' in n) setPage(typeof n.html === 'string' ? n.html : null);
      if ('captions' in n) {
        frame.captions = (Array.isArray(n.captions) ? n.captions : [])
          .filter((c) => c && (c.text || c.name))
          .map((c) => ({ name: c.name ? String(c.name).trim() : null, text: String(c.text || '') }));
      }
      if ('note' in n) frame.note = n.note ? String(n.note).replace(/\s+/g, ' ').trim() || null : null;
      drawScreen();
    },
    measure,
    speak,
    endSpeech,
    stopSpeaking,
    share(on) { return on === false ? stopShare() : requestShare(); },
    leave() {
      const hangup = first(UI.sel.hangup);
      if (hangup) { hangup.click(); log('assistClick', { key: 'hangup' }); } else logMiss('hangup');
      setStage('ended', { reason: 'leave' });
      return Boolean(hangup);
    },
    describe() {
      const trackInfo = (set) => Array.from(set).map((t) => t.readyState || 'unknown');
      return {
        top: isTop,
        recognised: state.recognised,
        stage: state.stage || null,
        sharing: state.sharing,
        canShare: state.canShare,
        mic: state.mic,
        wantMic,
        others: state.others,
        speaker: state.speaker,
        twin: state.twin,
        camera: cfg.camera,
        share: cfg.share,
        voice: voice.on,
        tracks: { camera: trackInfo(cameraTracks), share: trackInfo(shareTracks), mic: Boolean(micDst), micTracks: micTrackCounts() },
        tap: { tapped: state.tapped, context: tapCtx ? tapCtx.state : null, rate: tapCtx ? tapCtx.sampleRate : null, connections: connections.size },
        speech: { playing: speech.playing, ending: speech.ending, queue: speech.sources.size, context: micCtx ? micCtx.state : null, seq: speech.seq },
        bindingReady: Boolean(binding()),
        pending: pending.length,
        frame: { html: Boolean(frame.html), image: Boolean(frame.image), captionLines: frame.lines.slice(), note: frame.note },
        avatar: { frames: state.avatarFrames, distinct: state.avatarDistinct },
        dead: state.dead,
        ui: uiLines().slice(0, 40),
      };
    },
  };
  if (isTop) log('ready', { href: String(location.href).slice(0, 120), mediaDevices: Boolean(navigator.mediaDevices), pc: Boolean(PC) });
})();
