import { WorkCalendar, addDays, maxDate } from './calendar';
import {
  AUTO_ASSIGN,
  type AssignedVia,
  type Closure,
  type CrewAssignment,
  type FlagCode,
  type IsoDate,
  type JiraItem,
  type PoolRole,
  type ScheduledItem,
  type Settings,
  type StaffMember,
  type Vacation,
} from './types';

export const UNASSIGNED = '(Unassigned)';

export function normalizeName(name: string): string {
  return name.trim().replace(/\s+/g, ' ').toLowerCase();
}

/** Staff member named by a Jira architect value: display name, or Jira username such as PK17152. */
export function findStaffMember(staff: StaffMember[], value: string): StaffMember | undefined {
  const key = normalizeName(value);
  if (!key) return undefined;
  return (
    staff.find((x) => normalizeName(x.name) === key) ??
    staff.find((x) => x.jiraUsername !== undefined && normalizeName(x.jiraUsername) === key)
  );
}

/** Staff lookups by id, display name and Jira username, built once per forecast. */
interface StaffIndex {
  byId: Map<string, StaffMember>;
  find: (value: string) => StaffMember | undefined;
}

function indexStaff(staff: StaffMember[]): StaffIndex {
  const byId = new Map<string, StaffMember>();
  const byName = new Map<string, StaffMember>();
  const byUsername = new Map<string, StaffMember>();
  // First match wins, as in findStaffMember.
  for (const s of staff) {
    if (!byId.has(s.id)) byId.set(s.id, s);
    const name = normalizeName(s.name);
    if (!byName.has(name)) byName.set(name, s);
    if (s.jiraUsername !== undefined) {
      const user = normalizeName(s.jiraUsername);
      if (!byUsername.has(user)) byUsername.set(user, s);
    }
  }
  return {
    byId,
    find: (value) => {
      const key = normalizeName(value);
      return key ? (byName.get(key) ?? byUsername.get(key)) : undefined;
    },
  };
}

/** Default grid label for the architect stored on the Jira item. */
export function architectLabel(architect: string, staff: StaffMember[]): string {
  const value = architect.trim();
  if (!value) return 'Unassigned';
  const match = findStaffMember(staff, value);
  return match ? match.name : `${value} (not in staff)`;
}

export function estimateDays(item: JiraItem, daysPerPoint: number): number | null {
  if (item.slaDays !== null && item.slaDays > 0) return Math.ceil(item.slaDays);
  if (item.storyPoints !== null && item.storyPoints > 0 && daysPerPoint > 0) {
    return Math.max(1, Math.ceil(item.storyPoints * daysPerPoint));
  }
  return null;
}

type Resolved =
  | { kind: 'staff'; staff: StaffMember }
  | { kind: 'unknown'; name: string }
  | { kind: 'auto' }
  | { kind: 'none' };

export function resolveArchitect(
  item: JiraItem,
  staff: StaffMember[] | StaffIndex,
  autoAssign: boolean,
): Resolved {
  const index = Array.isArray(staff) ? indexStaff(staff) : staff;
  if (item.architectOverride === AUTO_ASSIGN) return { kind: 'auto' };
  if (item.architectOverride) {
    const s = index.byId.get(item.architectOverride);
    if (s) return { kind: 'staff', staff: s };
  }
  const name = item.architect.trim();
  if (!name) return autoAssign ? { kind: 'auto' } : { kind: 'none' };
  const s = index.find(name);
  return s ? { kind: 'staff', staff: s } : { kind: 'unknown', name };
}

export interface ScheduleScope {
  staffId: string;
  /** Normalized crew names (see `crewKey`). */
  crews: string[];
}

export interface ScheduleInput {
  items: JiraItem[];
  staff: StaffMember[];
  vacations: Vacation[];
  closures: Closure[];
  settings: Settings;
  crewAssignments?: CrewAssignment[];
  /**
   * Forecast one architect as if they only worked these crews. Assignments are
   * decided by the team-wide plan first, then that architect's items are
   * scheduled on their own calendar.
   */
  scope?: ScheduleScope;
  /** Earliest start per item key; used to keep pool `availableFrom` dates when scoping. */
  notBefore?: Record<string, IsoDate>;
  /**
   * The team-wide forecast for the same input without `scope`, when the caller
   * already has it. A scoped forecast then skips computing it again.
   */
  teamPlan?: Map<string, ScheduledItem>;
}

/** Normalized crew name. Items without a crew use the empty string. */
export function crewKey(crew: string): string {
  return normalizeName(crew);
}

export function poolFor(
  crew: string,
  assignments: CrewAssignment[],
  staff: StaffMember[],
): { staff: StaffMember; assignment: CrewAssignment }[] {
  const key = crewKey(crew);
  if (!key) return [];
  const byId = new Map<string, StaffMember>();
  for (const s of staff) if (!byId.has(s.id)) byId.set(s.id, s);
  return assignments
    .filter((a) => a.enabled && crewKey(a.crew) === key)
    .sort((a, b) => a.role - b.role)
    .flatMap((assignment) => {
      const member = byId.get(assignment.staffId);
      return member ? [{ staff: member, assignment }] : [];
    });
}

/**
 * Forecasts start/end dates for every item. Items are worked in array order,
 * each architect works one item at a time, and only working days count.
 */
export function schedule(input: ScheduleInput): Map<string, ScheduledItem> {
  if (input.scope) return scheduleScoped(input, input.scope);
  const { items, staff, vacations, closures, settings } = input;
  const assignments = input.crewAssignments ?? [];
  const cal = new WorkCalendar(closures, vacations);
  const forecastStart = settings.forecastStart;
  const index = indexStaff(staff);
  const doneStatuses = new Set(settings.doneStatuses.map(normalizeName));
  const inProgressStatuses = new Set(settings.inProgressStatuses.map(normalizeName));
  const pools = new Map<string, ReturnType<typeof poolFor>>();
  const poolOf = (crew: string) => {
    const key = crewKey(crew);
    let pool = pools.get(key);
    if (!pool) {
      pool = poolFor(crew, assignments, staff);
      pools.set(key, pool);
    }
    return pool;
  };
  /** Next free calendar day for each capacity bucket (staff id or unknown name). */
  const free = new Map<string, IsoDate>();
  const result = new Map<string, ScheduledItem>();

  const capKey = (r: Resolved): string =>
    r.kind === 'staff' ? r.staff.id : r.kind === 'unknown' ? `?${normalizeName(r.name)}` : '';

  const earliestStart = (key: string, staffId: string | null, base: IsoDate): IsoDate => {
    const busy = free.get(key);
    return cal.nextWorkingDay(busy ? maxDate(base, busy) : base, staffId);
  };

  const businessDaysBetween = (from: IsoDate, to: IsoDate): number =>
    from >= to ? 0 : cal.countWorkingDays(from, addDays(to, -1));

  interface Candidate {
    staff: StaffMember;
    role?: PoolRole;
    start: IsoDate;
    floor?: IsoDate;
  }

  const earliestOf = (cands: Candidate[]): Candidate | null =>
    cands.reduce<Candidate | null>((best, c) => (!best || c.start < best.start ? c : best), null);

  const pickFromPool = (cands: Candidate[]): Candidate | null => {
    const primary = cands[0];
    if (!primary) return null;
    if (settings.poolPolicy === 'earliest') return earliestOf(cands);
    if (settings.poolPolicy === 'primary-preferred') {
      const backup = earliestOf(cands.slice(1));
      if (backup) {
        const gap = businessDaysBetween(backup.start, primary.start);
        if (gap > 0 && gap >= settings.backupThresholdDays) return backup;
      }
    }
    return primary;
  };

  interface Choice {
    resolved: Resolved;
    via: AssignedVia;
    role?: PoolRole;
    suggested: boolean;
    extraFlags: FlagCode[];
    floor?: IsoDate;
  }

  const choose = (item: JiraItem, isInProgress: boolean, base: IsoDate): Choice => {
    const jira = resolveArchitect(item, index, settings.autoAssign);
    const staffOnly = (): Candidate[] =>
      staff.map((s) => ({ staff: s, start: earliestStart(s.id, s.id, base) }));
    const auto = (extraFlags: FlagCode[] = []): Choice => {
      const best = earliestOf(staffOnly());
      return best
        ? {
            resolved: { kind: 'staff', staff: best.staff },
            via: 'auto',
            suggested: true,
            extraFlags,
          }
        : { resolved: { kind: 'none' }, via: 'none', suggested: false, extraFlags };
    };

    const override = item.architectOverride;
    if (override === AUTO_ASSIGN) return auto();
    if (override && jira.kind === 'staff') {
      return { resolved: jira, via: 'override', suggested: false, extraFlags: [] };
    }

    if (settings.assignmentMode === 'crew-pool') {
      const keepsJiraArchitect = isInProgress && (jira.kind === 'staff' || jira.kind === 'unknown');
      if (!keepsJiraArchitect) {
        const pool = poolOf(item.crew);
        if (pool.length) {
          const cands = pool.map(({ staff: member, assignment }) => ({
            staff: member,
            role: assignment.role,
            ...(assignment.availableFrom ? { floor: assignment.availableFrom } : {}),
            start: earliestStart(
              member.id,
              member.id,
              assignment.availableFrom ? maxDate(base, assignment.availableFrom) : base,
            ),
          }));
          const chosen = pickFromPool(cands)!;
          return {
            resolved: { kind: 'staff', staff: chosen.staff },
            via: chosen === cands[0] ? 'primary' : 'backup',
            role: chosen.role,
            suggested: false,
            extraFlags: [],
            ...(chosen.floor ? { floor: chosen.floor } : {}),
          };
        }
        if (jira.kind === 'auto') return auto(['no-crew-pool']);
      }
    }

    if (jira.kind === 'auto') return auto();
    if (jira.kind === 'none')
      return { resolved: jira, via: 'none', suggested: false, extraFlags: [] };
    return { resolved: jira, via: 'jira', suggested: false, extraFlags: [] };
  };

  const nameOf = (r: Resolved): string =>
    r.kind === 'staff' ? r.staff.name : r.kind === 'unknown' ? r.name : UNASSIGNED;

  const inProgress: JiraItem[] = [];
  const planned: JiraItem[] = [];

  for (const item of items) {
    const resolved = resolveArchitect(item, index, settings.autoAssign);
    const status = normalizeName(item.status);
    if (doneStatuses.has(status)) {
      const start = item.startDate ?? item.endDate;
      const end = item.endDate ?? item.startDate;
      const staffId = resolved.kind === 'staff' ? resolved.staff.id : null;
      result.set(item.key, {
        key: item.key,
        architect: nameOf(resolved),
        staffId,
        suggested: false,
        assignedVia: item.architectOverride && resolved.kind === 'staff' ? 'override' : 'jira',
        state: 'done',
        start,
        end,
        workingDays: start && end && start <= end ? cal.countWorkingDays(start, end, staffId) : 0,
        flags: [],
      });
    } else if (inProgressStatuses.has(status)) {
      inProgress.push(item);
    } else {
      planned.push(item);
    }
  }

  const place = (item: JiraItem, isInProgress: boolean) => {
    const days = estimateDays(item, settings.daysPerPoint);
    const itemFloor = input.notBefore?.[item.key];
    const base = isInProgress
      ? (item.startDate ?? forecastStart)
      : itemFloor
        ? maxDate(forecastStart, itemFloor)
        : forecastStart;
    const choice = choose(item, isInProgress, base);
    const { resolved, via, role, suggested, extraFlags } = choice;
    const placeBase = choice.floor ? maxDate(base, choice.floor) : base;
    const flags: FlagCode[] = [...extraFlags];
    if (resolved.kind === 'unknown') flags.push('unknown-architect');
    if (resolved.kind === 'none') flags.push('no-architect');
    if (days === null) flags.push('no-estimate');

    const architect = nameOf(resolved);
    const staffId = resolved.kind === 'staff' ? resolved.staff.id : null;
    const common = { key: item.key, architect, staffId, suggested, assignedVia: via, role };
    const state = isInProgress ? 'in-progress' : 'planned';

    // Dates set by hand hold as-is; the architect is busy through the pinned end.
    if (item.pinStart && item.pinEnd) {
      const start = item.pinStart;
      const end = item.pinEnd;
      const key = capKey(resolved);
      if (key) {
        free.set(key, maxDate(free.get(key) ?? forecastStart, addDays(end, 1)));
      }
      result.set(item.key, {
        ...common,
        state,
        start,
        end,
        workingDays: cal.countWorkingDays(start, end, staffId),
        flags: flags.filter((f) => f !== 'no-estimate'),
      });
      return;
    }

    if (resolved.kind === 'none' || days === null) {
      result.set(item.key, {
        ...common,
        state: 'unscheduled',
        start: null,
        end: null,
        workingDays: 0,
        flags,
      });
      return;
    }

    const key = capKey(resolved);
    const start = earliestStart(key, staffId, placeBase);
    let end = cal.addWorkingDays(start, days, staffId);
    if (isInProgress && end < forecastStart) end = cal.nextWorkingDay(forecastStart, staffId);
    free.set(key, maxDate(forecastStart, addDays(end, 1)));

    if (item.endDate && end > item.endDate) flags.push('late');

    result.set(item.key, {
      ...common,
      state,
      start,
      end,
      workingDays: cal.countWorkingDays(start, end, staffId),
      flags,
    });
  };

  for (const item of inProgress) place(item, true);
  for (const item of planned) place(item, false);

  return result;
}

function scheduleScoped(input: ScheduleInput, scope: ScheduleScope): Map<string, ScheduledItem> {
  const rest: ScheduleInput = { ...input, scope: undefined, teamPlan: undefined };
  const full = input.teamPlan ?? schedule(rest);
  const crews = new Set(scope.crews.map(crewKey));
  const mine = input.items.filter(
    (i) => full.get(i.key)?.staffId === scope.staffId && crews.has(crewKey(i.crew)),
  );
  const forced = mine.map((i) => ({ ...i, architectOverride: scope.staffId }));
  const notBefore: Record<string, IsoDate> = { ...input.notBefore };
  for (const i of mine) {
    const via = full.get(i.key)?.assignedVia;
    if (via !== 'primary' && via !== 'backup') continue;
    const from = poolFor(i.crew, input.crewAssignments ?? [], input.staff).find(
      (p) => p.staff.id === scope.staffId,
    )?.assignment.availableFrom;
    if (from) notBefore[i.key] = from;
  }
  const scoped = schedule({ ...rest, items: forced, notBefore });
  for (const [key, s] of scoped) {
    const f = full.get(key)!;
    const poolFlag: FlagCode[] = f.flags.includes('no-crew-pool') ? ['no-crew-pool'] : [];
    scoped.set(key, {
      ...s,
      suggested: f.suggested,
      assignedVia: f.assignedVia,
      role: f.role,
      flags: [...s.flags, ...poolFlag],
    });
  }
  return scoped;
}

export interface ArchitectSummary {
  architect: string;
  staffId: string | null;
  items: number;
  workingDays: number;
  finish: IsoDate | null;
}

export interface ForecastSummary {
  totalItems: number;
  openItems: number;
  totalPoints: number;
  openPoints: number;
  finish: IsoDate | null;
  lateCount: number;
  flaggedCount: number;
  byArchitect: ArchitectSummary[];
}

export function summarize(
  items: JiraItem[],
  scheduled: Map<string, ScheduledItem>,
  staff: StaffMember[],
): ForecastSummary {
  const by = new Map<string, ArchitectSummary>();
  for (const s of staff) {
    by.set(s.name, { architect: s.name, staffId: s.id, items: 0, workingDays: 0, finish: null });
  }
  let totalPoints = 0;
  let openPoints = 0;
  let openItems = 0;
  let finish: IsoDate | null = null;
  let lateCount = 0;
  let flaggedCount = 0;

  for (const item of items) {
    const s = scheduled.get(item.key);
    const sp = item.storyPoints ?? 0;
    totalPoints += sp;
    if (!s) continue;
    if (s.flags.includes('late')) lateCount++;
    if (s.flags.length > 0) flaggedCount++;
    if (s.state === 'done') continue;
    openItems++;
    openPoints += sp;
    if (s.end && (!finish || s.end > finish)) finish = s.end;
    if (s.state === 'unscheduled') continue;
    let row = by.get(s.architect);
    if (!row) {
      row = { architect: s.architect, staffId: s.staffId, items: 0, workingDays: 0, finish: null };
      by.set(s.architect, row);
    }
    row.items++;
    row.workingDays += s.workingDays;
    if (s.end && (!row.finish || s.end > row.finish)) row.finish = s.end;
  }

  return {
    totalItems: items.length,
    openItems,
    totalPoints,
    openPoints,
    finish,
    lateCount,
    flaggedCount,
    byArchitect: [...by.values()],
  };
}
