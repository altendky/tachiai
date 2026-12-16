import type { Text, TextDayPart } from '../../../build/core/web/tachiai_core_web.js';

// The shared core writes the English for its own messages once (#991) and
// leaves holes for what follows the device's locale. This fills them
// natively; tests substitute fixed formats.

export type { Text };

// Lines shown before the core module has loaded, or when it could not load,
// in its English; a test checks that they equal the core's.
export const BEFORE_CORE = Object.freeze({
  // route_startup_status_text of WaitingForRoute.
  waitingForRoute: 'Waiting for route',
  // picker_status_lines of a setup that could not be read.
  setupUnread: 'Provider setup must be read successfully before playback.',
  // playback_notice_text of SetupUnreadable.
  setupUnreadable: 'Provider, stream setup or quality preferences could not be read. Nothing was replaced or routed through a fallback. Close and reopen to retry.',
  // playback_notice_text of RouteStoppingWait.
  routeStoppingWait: 'The previous route is still stopping. Please wait.',
  // catalog_notice_text of StreamsSaveFailed, which a write may report first.
  streamsSaveFailed: 'Configured streams could not be saved. Retry; the list was not replaced.',
  // twitch_account_status_text of Reading.
  twitchAccountReading: 'Reading Twitch account…',
  // catalog_failure_text of a temporary failure, when Find streams' core
  // could not load.
  catalogUnloaded: 'The catalog could not be loaded. Retry; your configured streams are retained.',
  // collection_episodes_failure_text of a listing that could not be loaded,
  // when the core could not load.
  episodesUnloaded: 'Episodes could not be loaded.',
  // route_settings_text of SavedRoutesUnreadable, when saved routes are read first.
  savedRoutesUnreadable: 'Saved connections could not be read. Nothing was replaced; close and reopen to retry.',
  // route_settings_text of SavedRoutesUnavailable, the same reading's Saved routes section.
  savedRoutesUnavailable: 'Saved routes unavailable.',
  // settings_text of SavedRouteUnavailable, a route the app's routes name first.
  savedRouteUnavailable: 'Saved route unavailable',
  // settings_text of ReadingStreams, while Find streams' core loads.
  readingStreams: 'Reading streams',
  // settings_text of ChooseRoute, a provider's status without routes.
  chooseRoute: 'Choose a route',
});

export interface TextFormats {
  // A short local time, e.g. "9:30 PM".
  time(epochMs: number): string;
  // A local time with seconds.
  timeWithSeconds(epochMs: number): string;
  // A short weekday, e.g. "Sat".
  weekday(epochMs: number): string;
  // A short month and day without the year, in the locale's order, e.g. "Dec 5".
  date(epochMs: number): string;
  // A local date and time with seconds in the medium style, e.g. "Dec 5, 2026, 9:30:15 PM".
  dateTime(epochMs: number): string;
  // Whether both fall on the same local day.
  sameDay(epochMs: number, nowEpochMs: number): boolean;
  // A nonnegative number of tenths with one fraction digit, e.g. "1.3" or "1,3".
  tenths(tenths: number): string;
}

export interface TextFormatOptions { timeZone?: string; locale?: Intl.LocalesArgument }

// The device's zone and locale, or the given ones.
export function localTextFormats({ timeZone, locale }: TextFormatOptions = {}): TextFormats {
  const short = new Intl.DateTimeFormat(locale, { timeStyle: 'short', timeZone });
  const medium = new Intl.DateTimeFormat(locale, { timeStyle: 'medium', timeZone });
  const weekday = new Intl.DateTimeFormat(locale, { weekday: 'short', timeZone });
  const date = new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric', timeZone });
  // As Android's DateFormat.getDateTimeInstance(): medium date and time.
  const dateTime = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'medium', timeZone });
  const day = new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit', timeZone });
  // As Android's "%.1f": the locale's decimal separator and no digit grouping.
  const decimal = new Intl.NumberFormat(locale, { minimumFractionDigits: 1, maximumFractionDigits: 1, useGrouping: false });
  return {
    time: epochMs => short.format(epochMs),
    timeWithSeconds: epochMs => medium.format(epochMs),
    weekday: epochMs => weekday.format(epochMs),
    date: epochMs => date.format(epochMs),
    dateTime: epochMs => dateTime.format(epochMs),
    sameDay: (epochMs, nowEpochMs) => day.format(epochMs) === day.format(nowEpochMs),
    tenths: tenths => decimal.format(tenths / 10),
  };
}

// The text with its holes formatted natively. Without `formats`, the device's
// formats are made only when a hole needs them.
export function renderText(text: Text, formats?: TextFormats): string {
  let local = formats;
  const use = () => local ??= localTextFormats();
  const day = (part: TextDayPart) => {
    switch (part.kind) {
      case 'literal': return part.text;
      case 'time': return use().time(part.epochMs);
      case 'weekday': return use().weekday(part.epochMs);
      case 'date': return use().date(part.epochMs);
    }
  };
  return text.parts.map(part => {
    switch (part.kind) {
      case 'literal': return part.text;
      case 'time': return use().time(part.epochMs);
      case 'timeWithSeconds': return use().timeWithSeconds(part.epochMs);
      case 'weekday': return use().weekday(part.epochMs);
      case 'dateTime': return use().dateTime(part.epochMs);
      case 'tenths': return use().tenths(part.tenths);
      case 'localDay': return (use().sameDay(part.epochMs, part.nowEpochMs) ? part.sameDay : part.otherDay).map(day).join('');
    }
  }).join('');
}
