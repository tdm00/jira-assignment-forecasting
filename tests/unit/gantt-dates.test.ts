import { describe, expect, it } from 'vitest';
import { dragRange } from '../../src/components/GanttChart';
import { jiraChanges } from '../../src/core/jiraChanges';
import { schedule } from '../../src/core/scheduler';
import type { JiraItem, StaffMember } from '../../src/core/types';
import { coerceState } from '../../src/state/persistence';
import { reducer } from '../../src/state/store';
import { item, testSettings, testState } from '../helpers';

const ALICE: StaffMember = { id: 's-alice', name: 'Alice' };
const BOB: StaffMember = { id: 's-bob', name: 'Bob' };

function plan(items: JiraItem[], settings = testSettings()) {
  return schedule({ items, staff: [ALICE, BOB], vacations: [], closures: [], settings });
}

describe('hand-set dates in the forecast (REQ-GNT-012, REQ-GNT-015)', () => {
  it('holds pinned dates and queues later work for that architect after them', () => {
    const first = item({ architect: 'Alice', slaDays: 2 });
    const pinned = item({
      architect: 'Alice',
      slaDays: 1,
      pinStart: '2026-11-16',
      pinEnd: '2026-11-18',
      endDate: '2026-11-17',
    });
    const after = item({ architect: 'Alice', slaDays: 1 });
    const other = item({ architect: 'Bob', slaDays: 1 });
    const s = plan([first, pinned, after, other]);

    expect([s.get(first.key)!.start, s.get(first.key)!.end]).toEqual(['2026-11-09', '2026-11-10']);
    expect(s.get(pinned.key)).toMatchObject({
      start: '2026-11-16',
      end: '2026-11-18',
      workingDays: 3,
      state: 'planned',
    });
    expect(s.get(pinned.key)!.flags).not.toContain('late');
    expect(s.get(after.key)!.start).toBe('2026-11-19');
    expect(s.get(other.key)!.start).toBe('2026-11-09');
  });

  it('gives an item with no estimate a bar once dates are drawn (REQ-GNT-013)', () => {
    const drawn = item({
      architect: 'Alice',
      slaDays: null,
      pinStart: '2026-11-10',
      pinEnd: '2026-11-11',
    });
    const s = plan([drawn]).get(drawn.key)!;
    expect(s).toMatchObject({ state: 'planned', start: '2026-11-10', end: '2026-11-11' });
    expect(s.flags).not.toContain('no-estimate');
  });

  it('ignores pins on done items', () => {
    const done = item({
      status: 'Done',
      startDate: '2026-10-01',
      endDate: '2026-10-02',
      pinStart: '2026-11-10',
      pinEnd: '2026-11-11',
    });
    expect(plan([done]).get(done.key)).toMatchObject({ start: '2026-10-01', end: '2026-10-02' });
  });
});

describe('setItemDates and clearItemDates', () => {
  const base = () =>
    testState({
      staff: [ALICE],
      closures: [{ id: 'c', name: 'Shutdown', start: '2026-11-11', end: '2026-11-11' }],
      vacations: [{ id: 'v', staffId: ALICE.id, start: '2026-11-12', end: '2026-11-12', note: '' }],
      items: [item({ key: 'P-1', architect: 'Alice', slaDays: 9 })],
    });

  it('pins the dates and sets SLA to the working days in the range', () => {
    // Mon 9 to Mon 16: weekend, closure on the 11th and vacation on the 12th leave 4 days.
    const next = reducer(base(), {
      type: 'setItemDates',
      key: 'P-1',
      start: '2026-11-09',
      end: '2026-11-16',
      staffId: ALICE.id,
    });
    expect(next.items[0]).toMatchObject({
      pinStart: '2026-11-09',
      pinEnd: '2026-11-16',
      slaDays: 4,
    });
  });

  it('swaps reversed dates and never sets SLA below 1', () => {
    const next = reducer(base(), {
      type: 'setItemDates',
      key: 'P-1',
      start: '2026-11-15',
      end: '2026-11-14',
      staffId: ALICE.id,
    });
    expect(next.items[0]).toMatchObject({
      pinStart: '2026-11-14',
      pinEnd: '2026-11-15',
      slaDays: 1,
    });
  });

  it('clearItemDates returns the item to the forecast', () => {
    const pinned = reducer(base(), {
      type: 'setItemDates',
      key: 'P-1',
      start: '2026-11-09',
      end: '2026-11-10',
      staffId: null,
    });
    const cleared = reducer(pinned, { type: 'clearItemDates', key: 'P-1' });
    expect(cleared.items[0]).not.toHaveProperty('pinStart');
    expect(cleared.items[0]).not.toHaveProperty('pinEnd');
  });
});

describe('dragRange', () => {
  const from = { start: '2026-11-10', end: '2026-11-12' };
  it('moves, resizes, and creates', () => {
    expect(dragRange('move', from, '2026-11-11', '2026-11-13')).toEqual({
      start: '2026-11-12',
      end: '2026-11-14',
    });
    expect(dragRange('start', from, '2026-11-10', '2026-11-20')).toEqual({
      start: '2026-11-12',
      end: '2026-11-12',
    });
    expect(dragRange('end', from, '2026-11-12', '2026-11-15')).toEqual({
      start: '2026-11-10',
      end: '2026-11-15',
    });
    expect(dragRange('create', from, '2026-11-12', '2026-11-09')).toEqual({
      start: '2026-11-09',
      end: '2026-11-12',
    });
  });
});

describe('hand-set dates in the Jira update file (REQ-JIRA-011)', () => {
  it('exports pinned target dates and the SLA, even with forecast dates off', () => {
    const it1 = item({
      key: 'J-1',
      architect: 'Alice',
      slaDays: 3,
      jira: { storyPoints: null, slaDays: 1 },
      startDate: null,
      endDate: '2026-11-09',
      pinStart: '2026-11-10',
      pinEnd: '2026-11-12',
    });
    const it2 = item({ key: 'J-2', architect: 'Bob', slaDays: 1 });
    const settings = testSettings({ exportForecastDates: false });
    const scheduled = plan([it1, it2], settings);
    const changes = jiraChanges({ items: [it1, it2], staff: [ALICE, BOB], scheduled, settings });
    expect(changes).toEqual([
      { kind: 'slaDays', key: 'J-1', from: 1, to: 3 },
      { kind: 'targetStart', key: 'J-1', from: null, to: '2026-11-10' },
      { kind: 'targetEnd', key: 'J-1', from: '2026-11-09', to: '2026-11-12' },
    ]);
  });
});

describe('saved hand-set dates', () => {
  it('keeps a valid pair and drops malformed pins', () => {
    const raw = {
      staff: [],
      vacations: [],
      closures: [],
      items: [
        item({ key: 'OK', pinStart: '2026-11-10', pinEnd: '2026-11-12' }),
        { ...item({ key: 'BAD' }), pinStart: 'soon', pinEnd: '2026-11-12' },
        { ...item({ key: 'HALF' }), pinStart: '2026-11-10' },
      ],
    };
    const [ok, bad, half] = coerceState(raw).items;
    expect(ok).toMatchObject({ pinStart: '2026-11-10', pinEnd: '2026-11-12' });
    expect(bad).not.toHaveProperty('pinStart');
    expect(bad).not.toHaveProperty('pinEnd');
    expect(half).not.toHaveProperty('pinStart');
  });
});
