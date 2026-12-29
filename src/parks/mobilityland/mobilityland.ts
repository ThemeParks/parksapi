import {decodeHtmlEntities, stripHtmlTags} from '../../htmlUtils.js';

// ── The wait pages ──────────────────────────────────────────────

/** One row of a park's wait table. */
export type MobilitylandWaitRow = {
  /** The page's own row number, from the row's class. Not an id: two rows can share a page. */
  row: number;
  /** What tells the attraction's page apart from the others: see linkKey. */
  link: string;
  nameJa: string;
  /** The Latin name the page prints in brackets after the Japanese one, when it prints one. */
  nameEn: string | null;
  /** What follows the name: how long the ride takes, or how it is booked. */
  note: string;
  /** The limit of the band ("N 分以内"), in minutes. */
  band: number | null;
};

/** A wait page as the park prints it. */
export type MobilitylandWaitPage = {
  /** The date line, as MM-DD. Null when the page carries none. */
  monthDay: string | null;
  rows: MobilitylandWaitRow[];
  /** Attractions the page lists as not running, by their Japanese names. */
  suspended: string[];
  /** Attractions the page lists as no longer admitting, by their Japanese names. */
  lastEntryEnded: string[];
};

/**
 * The part of an attraction page's address that tells it from every other one:
 * the last leg of the path, then any anchor or query. Two attractions can share
 * a page and differ only by one of those.
 */
export function linkKey(href: string): string {
  const text = href.trim();
  const hashAt = text.indexOf('#');
  const queryAt = text.indexOf('?');
  const pathEnd = [hashAt, queryAt].filter((at) => at >= 0).sort((a, b) => a - b)[0] ?? text.length;
  const path = text.slice(0, pathEnd);
  const hash = hashAt >= 0 ? text.slice(hashAt + 1) : '';
  const query = queryAt >= 0 ? text.slice(queryAt + 1, hashAt >= 0 ? hashAt : undefined) : '';
  const legs = path.split('/').filter((leg) => leg !== '' && leg !== '.' && leg !== '..');
  const last = (legs[legs.length - 1] ?? '').replace(/\.html?$/i, '');
  return [last, hash, query.replace(/=/g, '')].filter(Boolean).join('-');
}

const HAS_JAPANESE = /[\u3040-\u30FF\u4E00-\u9FFF]/;
const CIRCLED = /^[\u2460-\u2473\u3251-\u325F\u32B1-\u32BF]+/;

/** A name as the wait page prints it, split into its parts. */
function splitName(raw: string): {nameJa: string; nameEn: string | null; note: string} {
  const text = raw.replace(CIRCLED, '').trim().replace(/\s+/g, ' ');
  const groups: Array<{start: number; content: string; end: number}> = [];
  // A Latin name sits in narrow brackets or in full-width ones.
  for (const match of text.matchAll(/\((.*?)\)|（(.*?)）/g)) {
    groups.push({start: match.index ?? 0, content: (match[1] ?? match[2] ?? '').trim(), end: (match.index ?? 0) + match[0].length});
  }
  const latin = groups.find((group) => group.content !== '' && !HAS_JAPANESE.test(group.content));
  if (latin) {
    return {nameJa: text.slice(0, latin.start).trim(), nameEn: latin.content, note: text.slice(latin.end).trim()};
  }
  // No Latin name. A bracket written in the full width is part of the name, as
  // in "ene-1（エネワン）"; the first narrow one starts the note.
  const note = groups.find((group) => text[group.start] === '(');
  if (!note) return {nameJa: text, nameEn: null, note: ''};
  return {nameJa: text.slice(0, note.start).trim(), nameEn: null, note: (note.content + ' ' + text.slice(note.end)).trim()};
}

const flat = (html: string): string => decodeHtmlEntities(stripHtmlTags(html)).replace(/\s+/g, ' ').trim();

/** One wait page. Throws when the page has no wait table. */
export function parseWaitPage(html: string): MobilitylandWaitPage {
  const table = html.match(/<table class="waiting">([\s\S]*?)<\/table>/);
  if (!table) throw new Error('Mobilityland wait page has no wait table');

  const monthDay = html.match(/<h1[^>]*>[\s\S]*?<p>\s*(\d{1,2})月\s*(\d{1,2})日/);
  const rows: MobilitylandWaitRow[] = [];
  for (const match of table[1].matchAll(/<tr class="attraction(\d+)">([\s\S]*?)<\/tr>/g)) {
    const head = match[2].match(/<th>([\s\S]*?)<\/th>/)?.[1] ?? '';
    const link = head.match(/<a\b[^>]*href="([^"]*)"/)?.[1] ?? '';
    const name = splitName(flat(head));
    const bandText = match[2].match(/<span class="time[^"]*">\s*(\d+)\s*<\/span>/)?.[1];
    const band = bandText === undefined ? NaN : Number.parseInt(bandText, 10);
    rows.push({
      row: Number.parseInt(match[1], 10),
      link: linkKey(decodeHtmlEntities(link)),
      nameJa: name.nameJa,
      nameEn: name.nameEn,
      note: name.note,
      band: Number.isFinite(band) ? band : null,
    });
  }

  const list = (id: string): string[] => {
    const block = html.match(new RegExp(`<div id="${id}">([\\s\\S]*?)</div>`))?.[1] ?? '';
    const names: string[] = [];
    for (const line of block.split(/<br\s*\/?>/).map(flat)) {
      // A notice about the day comes first, in lenticular brackets.
      const name = splitName(line.replace(/^・/, '').replace(/^【[^】]*】/, ''));
      if (name.nameEn !== null) names.push(name.nameJa);
    }
    return names;
  };

  return {
    monthDay: monthDay ? `${monthDay[1].padStart(2, '0')}-${monthDay[2].padStart(2, '0')}` : null,
    rows,
    suspended: list('suspend'),
    lastEntryEnded: list('closed'),
  };
}
