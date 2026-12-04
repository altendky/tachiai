// The English that conformance vectors pin in `text`, for the web's own text
// tables until it renders the core's text. A test renders each case's
// `expected` structured message with its table and `tokenClock`, then
// compares the result with `text` (null: no text). Android renders the
// core's text (TextConformanceTest in :core).

// Functions whose every vector case carries `text`.
export const TEXT_FUNCTIONS = Object.freeze([
  'feed_failure_message', 'feed_recovery_action', 'feed_waiting_message', 'waiting_remaining',
  // Timing; a pair offset message the host gave itself reads `{reason}`.
  'behind_live_position', 'delay_build_countdown', 'event_mark_notice', 'live_notice', 'oldest_resume_notice', 'pair_offset_session_view',
  'playback_clock', 'replay_resume_notice', 'skip_amount', 'skip_refusal', 'start_over_notice', 'transport_position',
]);

const DAY_MS = 86_400_000;

// Times stay native, so vectors name them as tokens; the local day is UTC.
export const tokenClock = Object.freeze({
  time: epochMs => `{time:${epochMs}}`,
  timeWithSeconds: epochMs => `{timeSeconds:${epochMs}}`,
  weekday: epochMs => `{weekday:${epochMs}}`,
  sameDay: (epochMs, nowEpochMs) => Math.floor(epochMs / DAY_MS) === Math.floor(nowEpochMs / DAY_MS),
});

// The title a host adds to a waiting channel's program line.
export const TITLE_TOKEN = '{title}';

// Every text-bearing case of the given suites (from loadSuites). The spoken
// position (`transport_position_description`) is the core's own English.
export function textCases(suites) {
  return suites.filter(suite => TEXT_FUNCTIONS.includes(suite.function) && suite.text !== 'transport_position_description').flatMap(suite =>
    suite.cases.map(testCase => ({
      file: suite.file, function: suite.function, name: testCase.name, expected: testCase.expected, text: testCase.text,
    })));
}
