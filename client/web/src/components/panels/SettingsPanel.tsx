import { useState } from "react";
import { useAuthStore } from "@genkiai-studio/shared";
import { AccountHud, SpaceActions, type SpaceActionsProps } from "../rail/AccountHud.js";
import { Avatar } from "../common/ui.js";
import { RunStatusPanel } from "./RunStatusPanel.js";

export function SettingsPanel(props: SpaceActionsProps) {
  const user = useAuthStore(s => s.user);
  const [account, setAccount] = useState(false);
  return <div className="settings-panel">
    <button className="settings-account" aria-expanded={account} onClick={() => setAccount(value => !value)}>
      <Avatar name={user?.name ?? "?"} url={user?.avatarUrl} />
      <span><strong>{user?.name}</strong><small>{user?.email}</small></span>
      <svg className="settings-account-chevron" width="24" height="24" viewBox="0 0 24 24" aria-hidden="true">
        <path fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.5"
          d={account ? "M18 15s-4.42-6-6-6s-6 6-6 6" : "M18 9s-4.419 6-6 6s-6-6-6-6"} />
      </svg>
    </button>
    {account && <div className="settings-account-body"><AccountHud /></div>}
    <SpaceActions {...props} />
    <RunStatusPanel />
  </div>;
}
