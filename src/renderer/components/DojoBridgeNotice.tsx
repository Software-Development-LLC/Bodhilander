import React, { useEffect, useState } from 'react';
import { Notice } from './Notice';

/** What the bridge release says (#514), the same in the window and in the update area. */
export const DOJO_REPLACES = 'Bodhilander is replaced by Bodhi Dojo';
export const DOJO_BRINGS =
  'Bodhi Dojo brings your accounts, projects, sessions and hires over from "From Bodhilander" on its Accounts view. Running both on the same Claude sign-ins can sign each other out.';
export const DOJO_BUTTON = 'Download Bodhi Dojo';

const download = () => {
  window.electronAPI.openDojoDownload().catch(() => {});
};

/** Whether the button opens the installer or Dojo's download page, once the core has found out. */
function useInstaller(): boolean | null {
  const [installer, setInstaller] = useState<boolean | null>(null);
  useEffect(() => {
    let live = true;
    window.electronAPI.getDojoLink().then(
      (link) => live && setInstaller(link.installer),
      () => live && setInstaller(false),
    );
    return () => {
      live = false;
    };
  }, []);
  return installer;
}

/** The banner shown on start, above the sessions. It comes back at the next start. */
export const DojoBridgeNotice: React.FC = () => {
  const [open, setOpen] = useState(true);
  if (!open) return null;
  return (
    <Notice icon="➜" action={{ label: DOJO_BUTTON, onClick: download }} onDismiss={() => setOpen(false)}>
      <strong>{DOJO_REPLACES}.</strong> {DOJO_BRINGS}
    </Notice>
  );
};

/** The same banner in Settings → Updates, where it stays. */
export const DojoBridgeSettings: React.FC = () => {
  const installer = useInstaller();
  return (
    <div className="settings-group">
      <h4>{DOJO_REPLACES}</h4>
      <p className="settings-description">{DOJO_BRINGS}</p>
      <button className="settings-button" onClick={download}>{DOJO_BUTTON}</button>
      {installer === false && (
        <p className="settings-hint" style={{ marginTop: 8 }}>
          This opens Bodhi Dojo's download page: the installer for this system could not be found just now.
        </p>
      )}
    </div>
  );
};
