/**
 * 设备预览 shell 页 — /preview/device/:pid/ 根路径返回的自包含 HTML。
 * 供 mobile WebView（顶级页面，cookie 已种）与「新标签页打开」使用：
 * 全屏 MJPEG 流 + 触摸→WS 手势转发 + Home/旋转按钮（REST，同源 cookie 鉴权）。
 * 资源全部相对路径（stream.mjpeg / ws），不依赖任何外部请求。
 * projectId 经 `scriptLiteral` 进脚本、页面带 nonce CSP（`../inline-page.ts`）。
 */
import { scriptLiteral } from "../inline-page.js";

export function deviceShellPage(projectId: string, nonce: string): string {
  const pid = scriptLiteral(projectId);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no" />
<title>Simulator</title>
<style>
  html, body { margin: 0; height: 100%; background: #000; overflow: hidden; }
  #stage { position: fixed; inset: 0; display: flex; align-items: center; justify-content: center; }
  #screen { max-width: 100%; max-height: 100%; object-fit: contain; touch-action: none; -webkit-user-select: none; user-select: none; }
  #bar { position: fixed; left: 50%; bottom: max(10px, env(safe-area-inset-bottom)); transform: translateX(-50%);
         display: flex; gap: 10px; opacity: 0.85; }
  #bar button { font: 500 13px system-ui; color: #e7eaee; background: rgba(30,34,40,0.9); border: 1px solid rgba(255,255,255,0.15);
                border-radius: 999px; padding: 8px 16px; }
  #msg { position: fixed; inset: 0; display: none; align-items: center; justify-content: center; flex-direction: column; gap: 12px;
         color: #8a93a0; font: 13px system-ui; background: #000; text-align: center; padding: 24px; }
  #msg button { font: 500 13px system-ui; color: #0b0d10; background: #34d3a6; border: 0; border-radius: 8px; padding: 8px 18px; }
</style>
</head>
<body>
<div id="stage"><img id="screen" alt="simulator" draggable="false" /></div>
<div id="bar">
  <button id="home">Home</button>
  <button id="rotate">Rotate</button>
</div>
<div id="msg"><div id="msg-text"></div><button id="reload">Reload</button></div>
<script nonce="${nonce}">
(function () {
  var pid = ${pid};
  // CSP 只放行带 nonce 的这段脚本，内联 onclick 不执行
  document.getElementById("reload").addEventListener("click", function () { location.reload(); });
  var img = document.getElementById("screen");
  var msg = document.getElementById("msg");
  var msgText = document.getElementById("msg-text");

  function showMsg(text) { msgText.textContent = text; msg.style.display = "flex"; }

  img.src = "stream.mjpeg";
  img.onerror = function () { showMsg("Simulator stream is not running. Start it from the Studio Preview panel, then reload."); };

  // 后台挂起会断 MJPEG 长连接；回前台只静默重接 <img>（黑底上无感），
  // 不做整页 reload —— 那会带来白屏闪动。WS 本就按需懒建，无需处理。
  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState === "visible") img.src = "stream.mjpeg?t=" + Date.now();
  });

  // ── 触摸 → serve-sim WS 帧（tag 0x03 + JSON{type,x,y}，坐标归一化 0..1）──
  var ws = null, queue = [];
  function send(type, x, y) {
    var json = new TextEncoder().encode(JSON.stringify({ type: type, x: Math.min(1, Math.max(0, x)), y: Math.min(1, Math.max(0, y)) }));
    var frame = new Uint8Array(1 + json.length);
    frame[0] = 3; frame.set(json, 1);
    if (!ws || ws.readyState > 1) {
      ws = new WebSocket((location.origin + location.pathname + "ws").replace(/^http/, "ws"));
      ws.binaryType = "arraybuffer";
      ws.onopen = function () { queue.splice(0).forEach(function (f) { ws.send(f); }); };
      ws.onclose = function () { queue = []; };
    }
    if (ws.readyState === 1) ws.send(frame); else queue.push(frame);
  }
  function norm(e) {
    var r = img.getBoundingClientRect();
    if (!r.width || !r.height) return null;
    return { x: (e.clientX - r.left) / r.width, y: (e.clientY - r.top) / r.height };
  }
  var down = false, pending = null, raf = null;
  img.addEventListener("pointerdown", function (e) {
    var p = norm(e); if (!p) return;
    e.preventDefault(); img.setPointerCapture(e.pointerId);
    down = true; send("begin", p.x, p.y);
  });
  img.addEventListener("pointermove", function (e) {
    if (!down) return;
    pending = norm(e);
    if (raf === null) raf = requestAnimationFrame(function () {
      raf = null;
      if (pending && down) send("move", pending.x, pending.y);
      pending = null;
    });
  });
  function up(e) {
    if (!down) return;
    down = false;
    var p = norm(e); if (p) send("end", p.x, p.y);
  }
  img.addEventListener("pointerup", up);
  img.addEventListener("pointercancel", up);

  // ── Home / 旋转（REST，同源 cookie 鉴权）─────────────────────────────
  var landscape = false;
  function input(kind, value) {
    fetch("/api/projects/" + encodeURIComponent(pid) + "/device-preview/input", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ kind: kind, value: value }),
      credentials: "same-origin",
    }).catch(function () {});
  }
  document.getElementById("home").addEventListener("click", function () { input("button", "home"); });
  document.getElementById("rotate").addEventListener("click", function () {
    landscape = !landscape;
    input("rotate", landscape ? "landscape_left" : "portrait");
  });
})();
</script>
</body>
</html>`;
}
