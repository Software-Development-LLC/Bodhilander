import React, { useCallback, useEffect, useRef, useState } from 'react';
import type { CrewWindowsSignInResult } from '../../../../shared/types';
import '../Crew.css';

export interface WindowsSignInProps {
  accountId: string;
  label: string;
  start?: (accountId: string) => Promise<CrewWindowsSignInResult>;
  sendCode?: (code: string) => Promise<boolean>;
  cancel?: () => Promise<void>;
  onSignedIn?: () => void;
}

export type SignInSeams = Pick<WindowsSignInProps, 'start' | 'sendCode' | 'cancel'>;

const REFUSED: Record<string, string> = {
  cancelled: 'Sign-in was cancelled.',
  'wrong-account': 'That sign-in was for a different Claude account. Sign in again with the account this hire uses.',
  'no-token': 'Sign-in finished without a token. Try again.',
  'no-encryption': 'This PC cannot store the sign-in securely.',
  'not-signed-in': 'Sign-in did not finish. Try again.',
  busy: 'Another sign-in is already running.',
  unavailable: "Crew's Windows setup is not ready. Finish setup first.",
};

export const signInRefusal = (reason: string): string => REFUSED[reason] ?? 'Sign-in did not finish.';

export const SIGN_IN_REPAIR = "Sign-in could not start because Crew's Windows setup needs repair. Run Repair in Windows setup, then try again.";

export const BUSY_RETRIES = 3;
export const BUSY_WAIT_MS = 300;

/** Sign-ins whose screen has gone and cancelled them, still winding down. Another screen's live sign-in is never in here. */
const leftovers = new Set<Promise<unknown>>();

/** A Windows sign-in that is cancelled when its screen goes away; a new one waits out such a leftover rather than reporting it busy. */
export function useWindowsSignIn({ start, sendCode, cancel }: SignInSeams = {}) {
  const doStart = start ?? ((id: string) => window.electronAPI.crewWindowsSignIn(id));
  const doSend = sendCode ?? ((c: string) => window.electronAPI.crewWindowsSignInCode(c));
  const doCancel = cancel ?? (() => window.electronAPI.crewWindowsSignInCancel());
  const [waiting, setWaiting] = useState(false);
  const live = useRef<Promise<unknown> | null>(null);
  const gone = useRef(false);
  const cancelNow = useRef(doCancel);
  cancelNow.current = doCancel;

  useEffect(() => {
    gone.current = false;
    return () => {
      gone.current = true;
      const mine = live.current;
      if (!mine) return;
      leftovers.add(mine);
      void mine.finally(() => leftovers.delete(mine));
      void cancelNow.current();
    };
  }, []);

  const run = useCallback(
    async (accountId: string): Promise<CrewWindowsSignInResult> => {
      setWaiting(true);
      const attempt = () => {
        const p = doStart(accountId);
        live.current = p;
        return p;
      };
      try {
        let r = await attempt();
        for (let i = 0; !r.ok && r.reason === 'busy' && leftovers.size > 0 && i < BUSY_RETRIES && !gone.current; i += 1) {
          const wait = new Promise((res) => setTimeout(res, BUSY_WAIT_MS));
          await Promise.race([Promise.allSettled([...leftovers]), wait]);
          await wait;
          r = await attempt();
        }
        return r;
      } finally {
        live.current = null;
        if (!gone.current) setWaiting(false);
      }
    },
    [doStart],
  );

  return { waiting, run, sendCode: doSend, cancel: doCancel, gone };
}

export interface SignInWaitingProps {
  label: string;
  onCancel: () => void;
  sendCode: (code: string) => Promise<boolean>;
}

/** The one line shown while the browser finishes a sign-in; the code box is only for a browser that shows one. */
export const SignInWaiting: React.FC<SignInWaitingProps> = ({ label, onCancel, sendCode }) => {
  const [code, setCode] = useState('');
  const send = async () => {
    const value = code.trim();
    if (value) await sendCode(value);
  };
  return (
    <div className="crew-sign-in-wait">
      <output>Finishing sign-in for {label} in your browser…</output>
      <button type="button" onClick={onCancel}>
        Cancel
      </button>
      <details>
        <summary>Browser showed a code?</summary>
        <label htmlFor="crew-sign-in-wait-code">Code</label>
        <input id="crew-sign-in-wait-code" value={code} onChange={(e) => setCode(e.target.value)} autoComplete="off" />
        <button type="button" onClick={() => void send()}>
          Send code
        </button>
      </details>
    </div>
  );
};

/** Sign in a Claude account for Crew on Windows: the browser opens, and the code it shows is pasted here. */
export const WindowsSignIn: React.FC<WindowsSignInProps> = ({ accountId, label, start, sendCode, cancel, onSignedIn }) => {
  const signIn = useWindowsSignIn({ start, sendCode, cancel });
  const [code, setCode] = useState('');
  const [note, setNote] = useState<string | null>(null);

  const begin = async () => {
    setNote(null);
    try {
      const r = await signIn.run(accountId);
      if (signIn.gone.current) return;
      setNote(r.ok ? `${label} is signed in for Crew.` : signInRefusal(r.reason));
      if (r.ok) onSignedIn?.();
    } catch {
      if (!signIn.gone.current) setNote(SIGN_IN_REPAIR);
    } finally {
      if (!signIn.gone.current) setCode('');
    }
  };
  const send = async () => {
    const value = code.trim();
    if (value) await signIn.sendCode(value);
  };

  return (
    <div className="crew-windows-sign-in">
      {!signIn.waiting && <button type="button" onClick={begin}>Sign in for Crew</button>}
      {signIn.waiting && (
        <>
          <p>Your browser opened to sign in {label}. When it shows a code, paste it here.</p>
          <label htmlFor="crew-windows-sign-in-code">Code</label>
          <input id="crew-windows-sign-in-code" value={code} onChange={(e) => setCode(e.target.value)} autoComplete="off" />
          <button type="button" onClick={send}>Send code</button>
          <button type="button" onClick={() => void signIn.cancel()}>Cancel</button>
        </>
      )}
      {note && <output>{note}</output>}
    </div>
  );
};
