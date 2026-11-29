import { useEffect, useRef, useState } from "react";

/**
 * 加载态最小停留时长：即便数据秒回，加载指示也至少展示 minMs（默认 600ms），
 * 避免闪一下就消失造成的"跳一下"。传入的 loading 由外部真实加载态驱动。
 */
export function useMinLoading(loading: boolean, minMs = 600): boolean {
  const [shown, setShown] = useState(loading);
  const startRef = useRef(0);
  useEffect(() => {
    if (loading) {
      startRef.current = Date.now();
      setShown(true);
      return;
    }
    const remain = Math.max(0, minMs - (Date.now() - startRef.current));
    const t = setTimeout(() => setShown(false), remain);
    return () => clearTimeout(t);
  }, [loading, minMs]);
  // `loading ||` 不能省（review #2 finding 1）：`shown` 是在 **effect** 里置位的，所以
  // loading 从 false 翻到 true 的那一次 render 会先返回上一轮的 false，下一帧才补成 true。
  // 调用方普遍拿返回值当"要不要渲染加载态"的门 —— 那一帧的 false 就是一帧放行，
  // 在 ProjectSettingsSheet 里表现为「Retry 瞬间闪出一张每档都停在 Default 的错误表单」。
  // 取并集只会让加载态**更早**出现、绝不会更晚，对所有调用点都是安全的收紧。
  return loading || shown;
}
