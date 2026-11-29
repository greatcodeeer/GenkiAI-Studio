import { useState } from "react";
import { useAuthStore } from "@genkiai-studio/shared";
import { signOutActiveAccount } from "../../lib/sign-out.js";
import { t } from "../../i18n.js";

/** 2026-10-28 · App Review 演示账号：Studio 据 relay 身份断言记下 `User.demo`。服务端会拒的入口（Auto-Run 起跑、定时任务、新建 Assistant、
 *  会议 / 语音通话、Library 写、远程主机、独立 review、改资料、门户充值）这端直接不画 —— 判据只认这一位，各处不另拼。 */
export function useIsDemo(): boolean {
  return useAuthStore((s) => s.user?.demo === true);
}

/** 页面顶上的细带：一句「Demo account」+ 文字链接 Sign out（与 Settings 里退出当前账号同一条 `signOutActiveAccount`）。 */
export function DemoBand() {
  const token = useAuthStore((s) => s.token);
  const [busy, setBusy] = useState(false);
  const signOut = () => {
    if (busy) return;
    setBusy(true);
    void signOutActiveAccount(token).finally(() => setBusy(false));
  };
  return (
    <div className="demo-band" role="note" data-testid="demo-band">
      <span className="demo-band-label">{t("demo.label")}</span>
      <span className="demo-band-hint">{t("demo.hint")}</span>
      <button type="button" className="demo-band-link" disabled={busy} onClick={signOut}>
        {t("demo.signOut")}
      </button>
    </div>
  );
}
