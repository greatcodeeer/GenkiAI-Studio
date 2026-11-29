/**
 * 预览链接失效页（母舰代理 `rejectCapabilityPath` 与 Space 接入端 `PreviewGate` 共用同一张，改一处两边同步）：两句话（预览重建过或链接过期了，
 * 回 GenkiAI Studio 从项目的地球菜单点 Open URL 重新打开；Open URL 又回到本页 ⇒ 先 Restart Dev Server 再 Open URL —— Open URL 只开现成链接、
 * 不续签，token 续签只在 Start/Restart、接入端重连、开机认领三处）+ 一组指引 —— 顶栏的小地球、展开的菜单、光标飞到 Open URL 一行点一下的
 * 循环动画（prefers-reduced-motion ⇒ 静态高亮）。自含（无外链、无脚本、跟随系统明暗），不透露会话 / 项目是否存在。
 * 高度：页面等于浏览器可视高度（`100dvh`，不出滚动条，手机 / 母舰 / Space 一致）；矮屏先收紧间距，再矮（< 560px，横屏手机）只留文字、藏指引图。
 */
export const PREVIEW_EXPIRED_PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Preview link expired</title>
<style>
:root{color-scheme:dark light;--bg:#0e0f12;--fg:#e7e9ee;--mute:#8d95a3;--card:#15171c;--line:rgba(255,255,255,.09);--hot:#6ea8ff;--wash:rgba(110,168,255,.2);--ring:rgba(0,0,0,.45)}
@media (prefers-color-scheme:light){:root{--bg:#f6f7f9;--fg:#1a1c20;--mute:#6b7280;--card:#fff;--line:rgba(0,0,0,.08);--wash:rgba(110,168,255,.22);--ring:rgba(15,23,42,.08)}}
html{height:100%}
body{margin:0;height:100%;height:100dvh;overflow:hidden;display:flex;align-items:center;justify-content:center;background:var(--bg);color:var(--fg);font:15px/1.6 ui-sans-serif,-apple-system,"Segoe UI",system-ui,sans-serif;-webkit-font-smoothing:antialiased}
main{box-sizing:border-box;max-width:440px;max-height:100%;padding:40px 24px;text-align:center;overflow:hidden}
.mark{width:44px;height:44px;color:var(--mute)}
h1{margin:14px 0 8px;font-size:21px;font-weight:600;letter-spacing:-.01em}
p{margin:0 auto;max-width:34em;font-size:14px;color:var(--mute)}
p b{color:var(--fg);font-weight:600}
.guide{margin:34px auto 0;width:228px;text-align:left}
.bar{display:flex;align-items:center;padding:5px;border:1px solid var(--line);border-radius:12px;background:var(--card)}
.pill{flex:1;max-width:84px;height:8px;margin:0 auto 0 8px;border-radius:4px;background:var(--line)}
.globe{position:relative;width:30px;height:30px;display:grid;place-items:center;border-radius:9px;color:var(--fg)}
.globe::after{content:"";position:absolute;inset:-3px;border-radius:12px;border:1.5px solid var(--hot);opacity:0;animation:ring 3.6s ease-out infinite}
.menu{margin:8px 0 0;padding:6px;border:1px solid var(--line);border-radius:12px;background:var(--card);box-shadow:0 0 0 1px var(--ring),0 1px 2px var(--ring)}
.item{padding:9px 10px;border-radius:8px;font-size:13px;line-height:1.3;color:var(--mute)}
.item.hot{position:relative;color:var(--fg);animation:glow 3.6s ease-in-out infinite}
.item.stop{margin-top:2px;border-top:1px solid var(--line);border-radius:0}
.foot{margin:6px 8px 2px;padding-top:7px;border-top:1px solid var(--line);font-size:11px;color:var(--mute)}
.hand{position:absolute;left:76px;top:8px;width:20px;height:20px;color:var(--fg);filter:drop-shadow(0 2px 4px rgba(0,0,0,.35));animation:tap 3.6s ease-in-out infinite}
.ripple{position:absolute;left:69px;top:1px;width:20px;height:20px;border-radius:50%;border:1.5px solid var(--hot);opacity:0;animation:ripple 3.6s ease-out infinite}
@keyframes ring{0%,12%{opacity:0;transform:scale(.9)}22%{opacity:.9;transform:scale(1)}42%,100%{opacity:0;transform:scale(1.25)}}
@keyframes tap{0%,30%{opacity:0;transform:translate(42px,34px)}42%{opacity:1;transform:translate(0,0)}52%{transform:translate(0,0) scale(.82)}60%{transform:translate(0,0) scale(1)}88%{opacity:1;transform:translate(0,0)}100%{opacity:0;transform:translate(0,0)}}
@keyframes glow{0%,50%{background:transparent}56%,82%{background:var(--wash)}100%{background:transparent}}
@keyframes ripple{0%,52%{opacity:0;transform:scale(.4)}58%{opacity:.8}80%,100%{opacity:0;transform:scale(2.2)}}
@media (max-height:700px){main{padding:20px}.mark{width:36px;height:36px}h1{margin:10px 0 6px;font-size:19px}.guide{margin-top:22px}}
@media (max-height:560px){.guide{display:none}}
@media (prefers-reduced-motion:reduce){.globe::after,.hand,.ripple,.item.hot{animation:none}.globe::after{opacity:.9}.hand{opacity:1;transform:none}.ripple{display:none}.item.hot{background:var(--wash)}}
</style></head><body><main>
<svg class="mark" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.25" aria-hidden="true"><circle cx="8" cy="8" r="6.25"/><line x1="4.25" x2="12.25" y1="11.75" y2="3.75"/></svg>
<h1>This preview needs a fresh link</h1>
<p>The preview was rebuilt or its link expired. In GenkiAI Studio, open the project's globe menu and choose <b>Open URL</b>. If that brings you back here, choose <b>Restart Dev Server</b> first, then <b>Open URL</b>.</p>
<figure class="guide" aria-hidden="true">
<div class="bar"><span class="pill"></span><span class="globe"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><circle cx="12" cy="12" r="9"/><ellipse cx="12" cy="12" rx="4" ry="9"/><path d="M3 12h18"/></svg></span></div>
<div class="menu">
<div class="item hot">Open URL<span class="ripple"></span><svg class="hand" viewBox="0 0 24 24" fill="var(--card)" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"><path d="m4 4 7.07 17 2.51-7.39L21 11.07z"/></svg></div>
<div class="item">Share URL</div>
<div class="item">Restart Dev Server</div>
<div class="item stop">Stop Dev Server</div>
<div class="foot">Dev server ready · vite</div>
</div>
</figure>
</main></body></html>
`;
