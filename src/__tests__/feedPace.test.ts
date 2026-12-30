import {describe, expect, test} from 'vitest';
import {feedKeepSeconds} from '../feedPace.js';

const HOURS = [
  {openingTime: '2026-12-30T09:30:00+09:00', closingTime: '2026-12-30T17:00:00+09:00'},
  {openingTime: '2026-12-31T09:30:00+09:00', closingTime: '2026-12-31T15:00:00+09:00'},
];
const keep = (local: string, hours = HOURS) => feedKeepSeconds(hours, new Date(`${local}+09:00`), 60);

describe('feedKeepSeconds', () => {
  test('the open rate runs from half an hour before opening to the close', () => {
    expect(keep('2026-12-30T09:00:00')).toBe(60);
    expect(keep('2026-12-30T12:00:00')).toBe(60);
    expect(keep('2026-12-30T17:00:00')).toBe(60);
  });

  test('the shut rate starts right after the close', () => {
    expect(keep('2026-12-30T17:00:01')).toBe(1800);
    expect(keep('2026-12-30T23:59:00')).toBe(1800);
  });

  test('the shut rate stops where the next opening\'s open rate starts', () => {
    expect(keep('2026-12-30T08:50:00')).toBe(600);
    expect(keep('2026-12-31T08:59:59')).toBe(1);
  });

  test('no hours ahead, and hours that are not times, are a shut park', () => {
    expect(keep('2027-01-05T12:00:00')).toBe(1800);
    expect(keep('2026-12-30T12:00:00', [])).toBe(1800);
    expect(keep('2026-12-30T12:00:00', [{openingTime: 'x', closingTime: 'y'}])).toBe(1800);
  });
});
