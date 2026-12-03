import React, { useCallback, useEffect, useState } from 'react';
import type { CrewHireAccount } from '../../../../shared/types';
import { WindowsSignIn, type WindowsSignInProps } from './WindowsSignIn';

type SignInSeams = Pick<WindowsSignInProps, 'start' | 'sendCode' | 'cancel'>;

export interface WindowsHireSignInProps extends SignInSeams {
  accountId: string | null;
  label: string;
  platform?: string;
  hireAccounts?: () => Promise<CrewHireAccount[]>;
}

/** A hire's account section on Windows: Sign in for Crew while its account still needs it. */
export const WindowsHireSignIn: React.FC<WindowsHireSignInProps> = ({ accountId, label, platform = window.electronAPI?.platform, hireAccounts, ...seams }) => {
  const onWindows = platform === 'win32';
  const [needs, setNeeds] = useState(false);
  const load = useCallback(() => {
    if (!onWindows || !accountId) return;
    const read = hireAccounts ?? (() => window.electronAPI.crewHireAccounts());
    read().then(
      (list) => setNeeds((list.find((a) => a.id === accountId)?.needs ?? null) !== null),
      () => setNeeds(false),
    );
  }, [onWindows, accountId, hireAccounts]);
  useEffect(load, [load]);

  if (!onWindows || !accountId || !needs) return null;
  return <WindowsSignIn accountId={accountId} label={label} onSignedIn={load} {...seams} />;
};
