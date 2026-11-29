import { useEffect, useRef, type ReactNode } from "react";
import { Modal } from "./ui.js";
import { t } from "../../i18n.js";

/**
 * Remains below the connection overlay; Tab is contained and focus returns to the trigger; focus opens on Close.
 * `heading` replaces the plain title in the header row (the dialog is still named by `title`); `className` adds a size / layout variant.
 */
export function WorkspaceDialog({ title, onClose, children, wide = false, className, heading }: {
  title: string;
  onClose: () => void;
  children: ReactNode;
  wide?: boolean;
  className?: string;
  heading?: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    closeRef.current?.focus();
    return () => { if (previous?.isConnected) previous.focus(); };
  }, []);
  return <Modal onClose={onClose}>
    <div ref={ref} className={`workspace-dialog${wide ? " wide" : ""}${className ? ` ${className}` : ""}`} role="dialog" aria-modal="true" aria-label={title}
      onKeyDown={event => {
        if (event.key !== "Tab") return;
        const elements = Array.from(ref.current?.querySelectorAll<HTMLElement>('button:not(:disabled), a[href], input:not(:disabled), textarea:not(:disabled), select:not(:disabled), [tabindex="0"]') ?? [])
          .filter(element => element.getClientRects().length > 0);
        const first = elements[0]; const last = elements.at(-1);
        if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
      }}>
      <header className="workspace-dialog-head">{heading ?? <h2>{title}</h2>}<button ref={closeRef} className="ghost" aria-label={t("common.close")} onClick={onClose}>×</button></header>
      {children}
    </div>
  </Modal>;
}
