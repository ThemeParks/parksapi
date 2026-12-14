/**
 * The opening-hours calendar of a park's pages on the Plopsa website, which
 * every Plopsa park reads for its hours:
 *
 *   {schedule: {month: {date: {sold_out, slots: [{type, start_time, end_time}]}}}}
 *
 * A slot's times are full ISO timestamps with the park's own offset, so they
 * are published as they arrive.
 */
import {ScheduleTypeEnum, type EntitySchedule} from '@themeparks/typelib';

export interface CalendarDaySlot {
  type: string;
  /** Full ISO datetime string, e.g. '2026-04-01T10:00:00+02:00' */
  start_time: string;
  end_time: string | null;
}

export interface CalendarDay {
  sold_out?: boolean;
  slots?: CalendarDaySlot[];
}

export interface PlopsaCalendarResponse {
  schedule: Record<
    string,  // month key e.g. "2026-04"
    Record<string, CalendarDay>  // day key e.g. "2026-04-01" -> day data
  >;
}

/**
 * Operating hours from one calendar: every `open` slot of every day that is
 * not sold out and has both a start and an end. A shut day has no slots and
 * so yields nothing. A calendar with no schedule yields nothing either.
 */
export function plopsaCalendarSchedule(calendar: PlopsaCalendarResponse | null | undefined): EntitySchedule['schedule'] {
  const schedule: EntitySchedule['schedule'] = [];

  for (const monthData of Object.values(calendar?.schedule ?? {})) {
    if (!monthData || typeof monthData !== 'object') continue;
    for (const [dateKey, dayData] of Object.entries(monthData)) {
      if (!dayData || typeof dayData !== 'object') continue;
      if (dayData.sold_out) continue;
      if (!dayData.slots?.length) continue;

      for (const slot of dayData.slots) {
        if (slot.type !== 'open') continue;
        if (!slot.start_time || !slot.end_time) continue;

        schedule.push({
          date: dateKey,
          type: ScheduleTypeEnum.OPERATING,
          openingTime: slot.start_time,
          closingTime: slot.end_time,
        });
      }
    }
  }

  return schedule;
}
