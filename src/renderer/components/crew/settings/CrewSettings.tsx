import React, { useState } from 'react';
import { GithubAuthorization, windowGithubAuthApi, type GithubAuthApi } from './GithubAuthorization';
import { SettingsList, windowSettingsApi, type LiveSettingsApi } from './LiveSettings';

/** Crew → settings: the owner's GitHub link and the org's live settings, each shown only when the Hub serves it. */
export const CrewSettings: React.FC<{ githubApi?: GithubAuthApi; settingsApi?: LiveSettingsApi }> = ({ githubApi, settingsApi }) => {
  const [github] = useState(() => githubApi ?? windowGithubAuthApi());
  const [settings] = useState(() => settingsApi ?? windowSettingsApi());
  return (
    <div className="crew-detail crew-settings">
      <GithubAuthorization api={github} />
      <SettingsList
        scope="org"
        title="Org settings"
        hint="Apply to every hire in the org, from the next call. Only a Crew admin can change them."
        empty="Crew Hub has no org settings yet."
        api={settings}
        adminOnly
      />
    </div>
  );
};
