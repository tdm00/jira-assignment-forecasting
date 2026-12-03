import {
  memo,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type Dispatch,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { addDays, dayOfWeek, diffDays, maxDate, minDate, toUtc } from '../core/calendar';
import type { ReferenceEntry } from '../core/compare';
import type { Closure, IsoDate, JiraItem, ScheduledItem, Vacation } from '../core/types';
import type { Action } from '../state/store';
import { formatMedium, monthName } from '../utils/format';
import type { Zoom } from './FilterBar';

export const DAY_WIDTH: Record<Zoom, number> = { day: 28, week: 12, month: 4 };
const MAX_DAYS = 1500;

export interface Timeline {
  start: IsoDate;
  end: IsoDate;
  days: number;
  dayWidth: number;
  width: number;
}

export interface Block {
  left: number;
  width: number;
  title: string;
}

/** Builds a Monday-aligned timeline covering every date plus some padding. */
export function buildTimeline(dates: IsoDate[], forecastStart: IsoDate, zoom: Zoom): Timeline {
  let lo = forecastStart;
  let hi = addDays(forecastStart, 28);
  for (const d of dates) {
    lo = minDate(lo, d);
    hi = maxDate(hi, d);
  }
  // Old history (for example long-finished Done items) should not push the forecast off screen.
  lo = maxDate(addDays(lo, -7), addDays(forecastStart, -14));
  lo = addDays(lo, -((dayOfWeek(lo) + 6) % 7));
  hi = addDays(hi, 14);
  let days = diffDays(lo, hi) + 1;
  if (days > MAX_DAYS) {
    days = MAX_DAYS;
    hi = addDays(lo, days - 1);
  }
  const dayWidth = DAY_WIDTH[zoom];
  return { start: lo, end: hi, days, dayWidth, width: days * dayWidth };
}

export function xOf(t: Timeline, date: IsoDate): number {
  return diffDays(t.start, date) * t.dayWidth;
}

function rangeBlock(t: Timeline, start: IsoDate, end: IsoDate, title: string): Block | null {
  const s = maxDate(start, t.start);
  const e = minDate(end, t.end);
  if (e < s) return null;
  return { left: xOf(t, s), width: (diffDays(s, e) + 1) * t.dayWidth, title };
}

export function closureBlocks(t: Timeline, closures: Closure[]): Block[] {
  return closures.flatMap((c) => {
    const b = rangeBlock(t, c.start, c.end, `Closed: ${c.name}`);
    return b ? [b] : [];
  });
}

export function vacationBlocks(
  t: Timeline,
  vacations: Vacation[],
  nameOf: (staffId: string) => string,
): Map<string, Block[]> {
  const out = new Map<string, Block[]>();
  for (const v of vacations) {
    const b = rangeBlock(
      t,
      v.start,
      v.end,
      `${nameOf(v.staffId)} on vacation${v.note ? `: ${v.note}` : ''}`,
    );
    if (!b) continue;
    const list = out.get(v.staffId) ?? [];
    list.push(b);
    out.set(v.staffId, list);
  }
  return out;
}

export function gridBackground(t: Timeline): CSSProperties {
  const w = t.dayWidth;
  const week = `${7 * w}px 100%`;
  return {
    width: t.width,
    backgroundImage: [
      'linear-gradient(to right, var(--grid-line) 1px, transparent 1px)',
      `linear-gradient(to right, transparent ${5 * w}px, var(--weekend) ${5 * w}px)`,
    ].join(', '),
    backgroundSize: `${week}, ${week}`,
  };
}

export function GanttHeader({ t, closures }: { t: Timeline; closures: Block[] }) {
  const months: { left: number; width: number; label: string }[] = [];
  let cursor = t.start;
  while (cursor <= t.end) {
    const d = new Date(toUtc(cursor));
    const next = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1))
      .toISOString()
      .slice(0, 10);
    const last = minDate(addDays(next, -1), t.end);
    const width = (diffDays(cursor, last) + 1) * t.dayWidth;
    const label =
      width > 70
        ? `${monthName(d.getUTCMonth())} ${d.getUTCFullYear()}`
        : width > 28
          ? monthName(d.getUTCMonth())
          : '';
    months.push({ left: xOf(t, cursor), width, label });
    cursor = next;
  }

  const ticks: { left: number; label: string; weekend: boolean }[] = [];
  if (t.dayWidth >= 20) {
    for (let i = 0; i < t.days; i++) {
      const d = addDays(t.start, i);
      const dow = dayOfWeek(d);
      ticks.push({
        left: i * t.dayWidth,
        label: String(Number(d.slice(8))),
        weekend: dow === 0 || dow === 6,
      });
    }
  } else {
    for (let i = 0; i < t.days; i += 7) {
      const d = addDays(t.start, i);
      ticks.push({
        left: i * t.dayWidth,
        label: t.dayWidth >= 8 ? String(Number(d.slice(8))) : '',
        weekend: false,
      });
    }
  }

  return (
    <div className="gantt-header" style={{ width: t.width }} data-testid="gantt-header">
      <div className="gantt-header__months">
        {months.map((m) => (
          <div
            key={m.left}
            className="gantt-header__month"
            style={{ left: m.left, width: m.width }}
          >
            {m.label}
          </div>
        ))}
      </div>
      <div className="gantt-header__ticks">
        {ticks.map((tk) => (
          <div
            key={tk.left}
            className={`gantt-header__tick${tk.weekend ? ' is-weekend' : ''}`}
            style={{ left: tk.left, width: t.dayWidth >= 20 ? t.dayWidth : 7 * t.dayWidth }}
          >
            {tk.label}
          </div>
        ))}
        {closures.map((c) => (
          <div
            key={`${c.left}-${c.title}`}
            className="gantt-header__closure"
            style={{ left: c.left, width: c.width }}
            title={c.title}
          />
        ))}
      </div>
    </div>
  );
}

interface CellProps {
  t: Timeline;
  item: JiraItem;
  s: ScheduledItem | undefined;
  color: string;
  closures: Block[];
  vacations: Block[] | undefined;
  forecastStart: IsoDate;
  /** Where the item sat in the comparison forecast, drawn as a thin ghost bar. */
  ghost?: ReferenceEntry;
  /** Open items can have their dates dragged, resized, or drawn on the timeline. */
  editable?: boolean;
  /** Architect whose calendar the SLA of dragged dates is counted on. */
  staffId?: string | null;
  dispatch?: Dispatch<Action>;
}

type DragMode = 'move' | 'start' | 'end' | 'create';

interface DragState {
  mode: DragMode;
  anchor: IsoDate;
  start: IsoDate;
  end: IsoDate;
  moved: boolean;
}

interface Range {
  start: IsoDate;
  end: IsoDate;
}

function tooltip(item: JiraItem, s: ScheduledItem, editable: boolean): string {
  const lines = [
    `${item.key}: ${item.summary}`,
    `Architect: ${s.architect}${s.suggested ? ' (suggested)' : ''}`,
    `Forecast: ${formatMedium(s.start)} - ${formatMedium(s.end)}`,
    `Working days: ${s.workingDays}`,
  ];
  if (item.endDate) lines.push(`Jira due: ${formatMedium(item.endDate)}`);
  if (item.pinStart && item.pinEnd) {
    lines.push('Dates set by hand: drag to change, double-click to return to the forecast.');
  } else if (editable) {
    lines.push('Drag to move, or drag an edge to change the length.');
  }
  return lines.join('\n');
}

/** New dates for a drag that moved `delta` days from where it began. */
export function dragRange(mode: DragMode, from: Range, anchor: IsoDate, day: IsoDate): Range {
  const delta = diffDays(anchor, day);
  switch (mode) {
    case 'move':
      return { start: addDays(from.start, delta), end: addDays(from.end, delta) };
    case 'start':
      return { start: minDate(addDays(from.start, delta), from.end), end: from.end };
    case 'end':
      return { start: from.start, end: maxDate(addDays(from.end, delta), from.start) };
    case 'create':
      return { start: minDate(anchor, day), end: maxDate(anchor, day) };
  }
}

export const GanttCell = memo(function GanttCell({
  t,
  item,
  s,
  color,
  closures,
  vacations,
  forecastStart,
  ghost,
  editable = false,
  staffId = null,
  dispatch,
}: CellProps) {
  const cellRef = useRef<HTMLDivElement>(null);
  const drag = useRef<DragState | null>(null);
  const [draft, setDraft] = useState<Range | null>(null);
  const canEdit = editable && !!dispatch && s?.state !== 'done';
  const pinned = !!(item.pinStart && item.pinEnd);

  const cancel = () => {
    drag.current = null;
    setDraft(null);
  };

  // Escape abandons a drag in progress.
  useEffect(() => {
    if (!draft) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      drag.current = null;
      setDraft(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [draft]);

  const commit = (range: Range) =>
    dispatch?.({ type: 'setItemDates', key: item.key, ...range, staffId });

  const dayAt = (clientX: number): IsoDate => {
    const left = cellRef.current?.getBoundingClientRect().left ?? 0;
    const n = Math.floor((clientX - left) / t.dayWidth);
    return addDays(t.start, Math.min(Math.max(n, 0), t.days - 1));
  };

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!canEdit || e.button !== 0) return;
    const target = e.target as HTMLElement;
    const handle = target.closest<HTMLElement>('[data-handle]')?.dataset.handle as
      'start' | 'end' | undefined;
    const onBar = !!target.closest('.gantt-bar');
    const day = dayAt(e.clientX);
    let state: DragState;
    if (s?.start && s.end) {
      if (!handle && !onBar) return;
      state = { mode: handle ?? 'move', anchor: day, start: s.start, end: s.end, moved: false };
    } else {
      state = { mode: 'create', anchor: day, start: day, end: day, moved: false };
    }
    e.preventDefault();
    e.stopPropagation();
    drag.current = state;
  };

  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d) return;
    if (e.buttons === 0) {
      // The button was released outside the cell before the drag began.
      cancel();
      return;
    }
    const day = dayAt(e.clientX);
    if (!d.moved && day === d.anchor) return;
    if (!d.moved) {
      // Capture only once the pointer really drags, so a plain click or double-click
      // still lands on the bar.
      d.moved = true;
      cellRef.current?.setPointerCapture?.(e.pointerId);
    }
    const next = dragRange(d.mode, d, d.anchor, day);
    setDraft((prev) => (prev?.start === next.start && prev.end === next.end ? prev : next));
  };

  const onPointerUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d) return;
    if (d.moved) {
      const range = dragRange(d.mode, d, d.anchor, dayAt(e.clientX));
      if (range.start !== s?.start || range.end !== s?.end) commit(range);
    }
    cancel();
  };

  const onBarKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!canEdit || !s?.start || !s.end) return;
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault();
      const step = e.key === 'ArrowRight' ? 1 : -1;
      const anchor = s.start;
      commit(dragRange(e.shiftKey ? 'end' : 'move', s as Range, anchor, addDays(anchor, step)));
    } else if ((e.key === 'Delete' || e.key === 'Backspace') && pinned) {
      e.preventDefault();
      dispatch?.({ type: 'clearItemDates', key: item.key });
    }
  };

  const shown: Range | null = draft ?? (s?.start && s.end ? { start: s.start, end: s.end } : null);
  const classes = ['gantt-bar', `gantt-bar--${s?.state ?? 'planned'}`];
  if (s?.suggested) classes.push('is-suggested');
  if (s?.flags.includes('late') && !draft) classes.push('is-late');
  if (pinned) classes.push('is-pinned');
  if (canEdit) classes.push('is-editable');
  if (draft) classes.push('is-dragging');
  const left = shown ? xOf(t, shown.start) : 0;
  const width = shown ? (diffDays(shown.start, shown.end) + 1) * t.dayWidth : 0;
  const showGhost =
    !!ghost?.start &&
    !!ghost.end &&
    s?.state !== 'done' &&
    (ghost.start !== s?.start || ghost.end !== s?.end);

  const cellClasses = ['gantt-cell'];
  if (canEdit) cellClasses.push('is-editable');
  if (canEdit && !shown) cellClasses.push('is-empty');

  return (
    <div
      ref={cellRef}
      className={cellClasses.join(' ')}
      style={gridBackground(t)}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={cancel}
      title={canEdit && !shown ? `Drag to set dates for ${item.key}` : undefined}
      data-testid={`gantt-${item.key}`}
    >
      {closures.map((c) => (
        <div
          key={`${c.left}-${c.title}`}
          className="gantt-closure"
          style={{ left: c.left, width: c.width }}
          title={c.title}
        />
      ))}
      {vacations?.map((v) => (
        <div
          key={`${v.left}-${v.title}`}
          className="gantt-vacation"
          style={{ left: v.left, width: v.width }}
          title={v.title}
        />
      ))}
      <div className="gantt-today" style={{ left: xOf(t, forecastStart) }} />
      {shown && (
        <div
          className={classes.join(' ')}
          style={{ left, width: Math.max(width, 3), ['--bar-color' as string]: color }}
          title={s && !draft ? tooltip(item, s, canEdit) : undefined}
          data-testid={`bar-${item.key}`}
          data-start={shown.start}
          data-end={shown.end}
          {...(canEdit && s?.start
            ? {
                tabIndex: 0,
                role: 'slider',
                'aria-label': `${item.key} dates ${formatMedium(shown.start)} to ${formatMedium(shown.end)}. Arrow keys move, Shift+Arrow changes the end${pinned ? ', Delete returns to the forecast' : ''}.`,
                'aria-valuemin': 0,
                'aria-valuemax': t.days - 1,
                'aria-valuenow': diffDays(t.start, shown.start),
                'aria-valuetext': `${shown.start} to ${shown.end}`,
                onKeyDown: onBarKeyDown,
                onDoubleClick: () =>
                  pinned && dispatch?.({ type: 'clearItemDates', key: item.key }),
              }
            : {})}
        >
          {canEdit && (
            <span className="gantt-bar__handle gantt-bar__handle--start" data-handle="start" />
          )}
          {width > 48 && <span className="gantt-bar__label">{item.key}</span>}
          {canEdit && (
            <span className="gantt-bar__handle gantt-bar__handle--end" data-handle="end" />
          )}
        </div>
      )}
      {showGhost && (
        <div
          className="gantt-ghost"
          style={{
            left: xOf(t, ghost!.start!),
            width: (diffDays(ghost!.start!, ghost!.end!) + 1) * t.dayWidth,
          }}
          title={`Comparison forecast: ${formatMedium(ghost!.start)} - ${formatMedium(ghost!.end)}`}
          data-testid={`ghost-${item.key}`}
        />
      )}
      {item.endDate && item.endDate >= t.start && item.endDate <= t.end && (
        <div
          className="gantt-due"
          style={{ left: xOf(t, item.endDate) + t.dayWidth / 2 }}
          title={`Jira due ${formatMedium(item.endDate)}`}
        />
      )}
    </div>
  );
});
