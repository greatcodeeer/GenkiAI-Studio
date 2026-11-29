import type { KeyboardEvent } from "react";

type NativeKeyboardEventWithKeyCode = KeyboardEvent<HTMLElement>["nativeEvent"] & {
  keyCode?: number;
};

export function isImeComposing(e: KeyboardEvent<HTMLElement>): boolean {
  const nativeEvent = e.nativeEvent as NativeKeyboardEventWithKeyCode;
  return Boolean(nativeEvent.isComposing || nativeEvent.keyCode === 229);
}

export function isSubmitEnter(e: KeyboardEvent<HTMLElement>): boolean {
  return e.key === "Enter" && !isImeComposing(e);
}
