import React from 'react';
import { CardsInbox } from './CardsInbox';
import { HireDetail } from './HireDetail';
import { PeopleView } from './PeopleView';
import { CrewSettings } from './settings/CrewSettings';
import { WindowsSettings } from './settings/WindowsSettings';
import './Crew.css';

export type CrewSelection = { kind: 'cards' } | { kind: 'people' } | { kind: 'hire'; hireId: string };

export interface CrewViewProps {
  selection: CrewSelection;
  onLetGo: () => void;
}

/** The content area's Crew destination: one hire's page, the people, or the cards inbox. */
export const CrewView: React.FC<CrewViewProps> = ({ selection, onLetGo }) => (
  <div className="crew-view" id="view-panel-crew" role="tabpanel" aria-labelledby="view-tab-crew">
    {selection.kind === 'hire' && <HireDetail key={selection.hireId} hireId={selection.hireId} onLetGo={onLetGo} />}
    {selection.kind === 'people' && <PeopleView />}
    {selection.kind === 'cards' && <CardsInbox />}
    {selection.kind === 'cards' && <CrewSettings />}
    {selection.kind === 'cards' && <WindowsSettings />}
  </div>
);
