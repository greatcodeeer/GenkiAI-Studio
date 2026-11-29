import type { ReactNode } from "react";

/** Status 页的一张卡（标题 + 内容）：RunStatusPanel 的各块共用这一份。 */
export function StatusCard({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="status-card">
      <div className="status-card-title">{title}</div>
      {children}
    </div>
  );
}
