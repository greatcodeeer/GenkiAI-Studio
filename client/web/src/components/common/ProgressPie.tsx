/**
 * 进度圆圈（Library 上传占位行那颗「饼」的通用版；2026-09-08 Ethan：Chat 的附件上传也要用它，不只转圈）。
 * 外圈淡环 = 轨道，内圈粗描边 = 已完成扇形；起步给一丝弧，纯空环看着像卡死。
 */
export function ProgressPie({ frac, size = 13, className = "upload-pie", title }: { frac: number; size?: number; className?: string; title?: string }) {
  const r = 3.5;
  const c = 2 * Math.PI * r;
  const f = Math.max(0.04, Math.min(1, Number.isFinite(frac) ? frac : 0));
  return (
    <svg className={className} width={size} height={size} viewBox="0 0 20 20" aria-hidden={title ? undefined : true} role={title ? "img" : undefined} data-frac={f.toFixed(2)}>
      {title ? <title>{title}</title> : null}
      <circle cx="10" cy="10" r="8.6" fill="none" stroke="currentColor" strokeWidth="1.8" opacity="0.35" />
      <circle cx="10" cy="10" r={r} fill="none" stroke="currentColor" strokeWidth={r * 2} strokeDasharray={`${f * c} ${c}`} transform="rotate(-90 10 10)" />
    </svg>
  );
}
