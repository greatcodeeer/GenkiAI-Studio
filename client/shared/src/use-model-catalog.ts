import { useEffect, useState } from "react";
import { refreshMeta, useAuthStore } from "./stores.js";
import { assistantPinFor, MODEL_CATALOG, type ModelOption } from "./models.js";
/** New responses replace the snapshot, regardless of whether meta or settings supplied them. */
function useCatalogRefresh(active: boolean, settingsCatalog?: readonly ModelOption[]) {
  const remote = useAuthStore((s) => s.meta?.modelCatalog);
  const refresh = useAuthStore((s) => s.metaRefresh);
  const [snapshot, setSnapshot] = useState({ remote, settingsCatalog, catalog: settingsCatalog ?? remote ?? MODEL_CATALOG });
  const [loaded, setLoaded] = useState(false);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  if (snapshot.remote !== remote || snapshot.settingsCatalog !== settingsCatalog) {
    const fresh = snapshot.settingsCatalog !== settingsCatalog && settingsCatalog ? settingsCatalog : snapshot.remote !== remote ? remote : undefined;
    setSnapshot({ remote, settingsCatalog, catalog: fresh ?? snapshot.catalog });
    if (fresh) {
      setLoaded(true);
      if (snapshot.remote !== remote) setFailed(false);
    }
  }
  useEffect(() => {
    if (!active || !refresh) return;
    if (refresh.state === "loading") setLoaded(false);
    if (refresh.state === "ready") setLoaded(true);
    setFailed(refresh.state === "failed");
  }, [active, refresh]);
  useEffect(() => {
    if (!active) return;
    setLoaded(false);
    setFailed(false);
    void refreshMeta();
  }, [active, attempt]);
  return { catalog: snapshot.catalog, loaded, failed, retry: () => setAttempt((n) => n + 1) };
}
export function useModelCatalog(active = true, settingsCatalog?: readonly ModelOption[]) {
  return useCatalogRefresh(active, settingsCatalog);
}
/** The Assistant model pin for the settings editors (display only — nothing to choose, saving never waits for it).
 * Reads the Studio's catalog from server meta once loaded, so an older app still prints what this Studio runs. */
export function useAssistantPin(active = true) {
  const { catalog } = useCatalogRefresh(active);
  return assistantPinFor(catalog);
}
