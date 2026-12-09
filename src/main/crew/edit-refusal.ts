import { EDIT_REFUSALS, MAX_HIRE_REPOS, MAX_LEAD_CHAIN, type EditRefusalCode, type EditResultFrame } from './protocol';

const PLAIN: Record<EditRefusalCode, string> = {
  'repos-invalid': `Pick up to ${MAX_HIRE_REPOS} repos, each once, as owner/name.`,
  'repo-outside-org': "One of those repos isn't in your organization.",
  'repos-unchecked': "Crew Hub can't check repos yet because its GitHub access isn't set up.",
  'owner-no-github': 'Link your GitHub account first, so Crew Hub can check which repos you can read.',
  'repo-unreadable': "You don't have access to one of those repos.",
  'scope-empty': 'Give the hire at least one product or repo.',
  'products-invalid': 'Pick products from the list, or Everything on its own.',
  'scope-widened-by-run': "A hire can't widen its own scope or change its own lead.",
  'lead-invalid': 'The lead has to be another of your hires who is still on the team.',
  'lead-cycle': 'That lead would put the hire under itself.',
  'lead-too-deep': `A chain of leads can be at most ${MAX_LEAD_CHAIN} hires long.`,
  'manager-invalid': 'A hire reports to one of your hires or to a person in the directory, not both.',
  'setting-unknown': "Crew Hub doesn't have a setting by that name.",
  'setting-invalid': "That value doesn't fit the setting.",
  'setting-admin-only': 'Only a Crew admin can change an org-wide setting.',
};

/** Refusals the Hub sends without a code, known by their words. */
const PLAIN_WHY = new Map<string, string>([[EDIT_REFUSALS.nameTaken, 'You already have a hire with that name. Pick another.']]);

/** What to tell the owner about a refused edit: the code's sentence, else the Hub's why, else the fallback. */
export function editRefusalText(answer: Pick<EditResultFrame, 'code' | 'why'>, fallback: string): string {
  const coded = answer.code !== undefined && Object.hasOwn(PLAIN, answer.code) ? PLAIN[answer.code] : undefined;
  return coded ?? (answer.why === undefined ? undefined : (PLAIN_WHY.get(answer.why) ?? answer.why)) ?? fallback;
}
