import type { RolesSection } from './config.js';

/**
 * The section detector and validator, pure. `detectSections` is the
 * READ-ONLY bootstrap: it proposes a section layout from the live
 * role stack and writes nothing — the owner turns proposals into
 * ops config. `validateSections` checks a declared layout against
 * the live stack (EX7 frames, order, existence).
 */

export interface LiveRoleInfo {
  id: string;
  name: string;
  color: string;
  position: number;
  managed: boolean;
  permissions: string[];
}

export interface SectionProposal {
  divider_id: string;
  divider_name: string;
  role_ids: string[];
  role_names: string[];
  /** EX7 at detection: false when the divider carries permissions. */
  frame_clean: boolean;
}

export interface DetectReport {
  proposals: SectionProposal[];
  /** Roles ABOVE the first divider, listed so nothing hides. */
  unsectioned: string[];
}

function byPositionDesc(roles: LiveRoleInfo[]): LiveRoleInfo[] {
  return [...roles].sort(
    (a: LiveRoleInfo, b: LiveRoleInfo): number => {
      return b.position - a.position;
    }
  );
}

export function detectSections(
  roles: LiveRoleInfo[],
  divider_color: string
): DetectReport {
  const WANTED = divider_color.toLowerCase();
  const PROPOSALS: SectionProposal[] = [];
  const UNSECTIONED: string[] = [];

  let current: SectionProposal | null = null;

  for (const _role of byPositionDesc(roles)) {
    const IS_DIVIDER = !_role.managed &&
      _role.color.toLowerCase() === WANTED;

    if (IS_DIVIDER) {
      current = {
        divider_id: _role.id,
        divider_name: _role.name,
        role_ids: [],
        role_names: [],
        frame_clean: _role.permissions.length === 0,
      };
      PROPOSALS.push(current);
      continue;
    }

    if (current) {
      current.role_ids.push(_role.id);
      current.role_names.push(_role.name);
    } else {
      UNSECTIONED.push(_role.name);
    }
  }
  return { proposals: PROPOSALS, unsectioned: UNSECTIONED };
}

/**
 * Violations of a declared layout against the live stack, prose
 * sentences ready for the card. Empty means the layout passes.
 */
export function validateSections(
  sections: RolesSection[],
  live: Map<string, LiveRoleInfo>
): string[] {
  const VIOLATIONS: string[] = [];

  let previous_divider_position: number | null = null;
  let previous_name: string | null = null;

  for (const _section of sections) {
    for (const _role_id of _section.role_ids) {
      if (!live.has(_role_id)) {
        VIOLATIONS.push(
          `Section ${_section.name} lists a role that no longer ` +
          'exists.'
        );
        break;
      }
    }

    if (!_section.divider_role_id) {
      continue;
    }

    const DIVIDER = live.get(_section.divider_role_id);

    if (!DIVIDER) {
      VIOLATIONS.push(
        `Section ${_section.name} names a divider that no longer ` +
        'exists.'
      );
      continue;
    }

    if (DIVIDER.permissions.length > 0) {
      /* EX7: a held divider with permissions mass-grants. */
      VIOLATIONS.push(
        `Section ${_section.name} divider carries permissions.`
      );
    }

    for (const _role_id of _section.role_ids) {
      const ROLE = live.get(_role_id);

      if (ROLE && ROLE.position >= DIVIDER.position) {
        VIOLATIONS.push(
          `Section ${_section.name} divider sits below its roles.`
        );
        break;
      }
    }

    if (
      previous_divider_position !== null &&
      DIVIDER.position >= previous_divider_position
    ) {
      VIOLATIONS.push(
        `Sections ${previous_name} and ${_section.name} are out ` +
        'of order against the live stack.'
      );
    }

    previous_divider_position = DIVIDER.position;
    previous_name = _section.name;
  }
  return VIOLATIONS;
}
