import type { RolesSection } from './config.js';

/**
 * DIVIDER LAW v22, pure: a member holds the divider of every
 * section they belong to EXCEPT the topmost one — a held top
 * divider would sit above the member's highest tag role and steal
 * the name colour. The skipped section is the first held TAG
 * section (simple sections never claim the colour); a member
 * holding only simple sections still skips their topmost held
 * section, so the count is always N-1. Membership COUNTS managed
 * roles (N9 — the live fixture is a managed booster role inside a
 * sponsor section).
 */

export interface DividerDelta {
  add: string[];
  remove: string[];
}

function sectionHeld(
  section: RolesSection,
  held_ids: string[]
): boolean {
  return section.role_ids.some((role_id: string): boolean => {
    return held_ids.includes(role_id);
  });
}

/** Every divider id the config declares, section order. */
export function allDividerIds(sections: RolesSection[]): string[] {
  const IDS: string[] = [];

  for (const _section of sections) {
    if (_section.divider_role_id) {
      IDS.push(_section.divider_role_id);
    }
  }
  return IDS;
}

/** The dividers this member SHOULD hold under v22. */
export function desiredDividers(
  sections: RolesSection[],
  held_ids: string[]
): string[] {
  const HELD_SECTIONS = sections.filter(
    (section: RolesSection): boolean => {
      return sectionHeld(section, held_ids);
    }
  );

  if (HELD_SECTIONS.length === 0) {
    return [];
  }

  const TOP = HELD_SECTIONS.find(
    (section: RolesSection): boolean => {
      return section.class === 'tag';
    }
  ) ?? HELD_SECTIONS[0];

  const DESIRED: string[] = [];

  for (const _section of HELD_SECTIONS) {
    if (_section !== TOP && _section.divider_role_id) {
      DESIRED.push(_section.divider_role_id);
    }
  }
  return DESIRED;
}

/**
 * The corrective delta: dividers to grant and declared dividers
 * held without a claim (including the topmost) to remove.
 */
export function dividerDelta(
  sections: RolesSection[],
  held_ids: string[]
): DividerDelta {
  const DESIRED = desiredDividers(sections, held_ids);
  const DECLARED = allDividerIds(sections);
  const ADD = DESIRED.filter((role_id: string): boolean => {
    return !held_ids.includes(role_id);
  });
  const REMOVE = DECLARED.filter((role_id: string): boolean => {
    return held_ids.includes(role_id) && !DESIRED.includes(role_id);
  });
  return { add: ADD, remove: REMOVE };
}
