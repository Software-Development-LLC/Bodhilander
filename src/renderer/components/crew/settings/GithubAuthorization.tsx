import React, { useCallback, useEffect, useState } from 'react';
import type { CrewGithubAuth } from '../../../../shared/types';

export interface GithubAuthApi {
  getGithubAuth(): Promise<CrewGithubAuth | null>;
  authorizeGithub(): Promise<boolean>;
  onChanged(fn: () => void): () => void;
}

export const windowGithubAuthApi = (): GithubAuthApi => ({
  getGithubAuth: () => window.electronAPI.crewGetGithubAuth(),
  authorizeGithub: () => window.electronAPI.crewAuthorizeGithub(),
  onChanged: (fn) => window.electronAPI.onCrewChanged(fn),
});

export type GithubAuthState = 'linked' | 'not-linked' | 'lost';

export function githubAuthState(auth: CrewGithubAuth): GithubAuthState {
  if (auth.lostAt !== null && (auth.authorizedAt === null || auth.lostAt >= auth.authorizedAt)) return 'lost';
  return auth.authorizedAt !== null && auth.login ? 'linked' : 'not-linked';
}

const NO_PAGE = "Crew Hub hasn't sent an authorize page yet. Try again in a moment.";

/** The owner's GitHub link, which every hire's GitHub work runs as; nothing when the Hub does not use it. */
export const GithubAuthorization: React.FC<{ api: GithubAuthApi }> = ({ api }) => {
  const [auth, setAuth] = useState<CrewGithubAuth | null | undefined>(undefined);
  const [readError, setReadError] = useState<string | null>(null);
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const read = useCallback(async () => {
    try {
      setAuth(await api.getGithubAuth());
      setReadError(null);
    } catch (err) {
      setReadError(err instanceof Error ? err.message : String(err));
    }
  }, [api]);
  useEffect(() => {
    void read();
    return api.onChanged(() => void read());
  }, [api, read]);

  const authorize = async () => {
    setOpening(true);
    setError(null);
    try {
      if (!(await api.authorizeGithub())) setError(NO_PAGE);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setOpening(false);
    }
  };

  if (readError) {
    return (
      <section aria-label="GitHub">
        <h3>GitHub</h3>
        <div className="crew-detail__error" role="alert">
          Couldn't read the GitHub link: {readError}
        </div>
      </section>
    );
  }
  if (!auth) return null;
  const state = githubAuthState(auth);
  const status = { linked: `Linked as ${auth.login}`, 'not-linked': 'Not linked', lost: 'Lost — re-authorize' }[state];
  const action = state === 'lost' ? 'Re-authorize' : 'Authorize';
  return (
    <section aria-label="GitHub">
      <h3>GitHub</h3>
      <div className="crew-detail__row">
        <span className={state === 'linked' ? undefined : 'crew-detail__na'}>{status}</span>
        {state !== 'linked' && (
          <button type="button" disabled={opening} onClick={() => void authorize()}>
            {opening ? 'Opening…' : action}
          </button>
        )}
      </div>
      <span className="crew-detail__hint">
        {state === 'linked'
          ? 'Your hires work on GitHub as you, within what you can do yourself.'
          : 'Your hires work on GitHub as you. Until you authorize, they cannot read or write GitHub.'}
      </span>
      {error && (
        <div className="crew-detail__error" role="alert">
          {error}
        </div>
      )}
    </section>
  );
};
