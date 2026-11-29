import { IcoSpinner } from "./icons.js";

// 实现挪进 shared（mobile 同用）；这里 re-export 保住既有 import 路径。
export { useMinLoading } from "@genkiai-studio/shared";

/** 统一加载过渡：默认只显示 spinner；较慢操作可显式传入说明文案。 */
export function Loading({ text, size = 16, className = "" }: { text?: string; size?: number; className?: string }) {
  return (
    <div className={`load-hint ${className}`}>
      <IcoSpinner size={size} />
      {text ? ` ${text}` : null}
    </div>
  );
}
