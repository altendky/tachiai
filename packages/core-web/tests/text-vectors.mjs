// The English that conformance vectors pin in `text`. A suite's `text` names
// the core's text function that renders each case's `expected` value, or its
// field named by `textOf` (null or a missing field: no text); further
// parameters of that function are host text, given as `{parameter}`. A
// platform's test renders the result with `tokenFormats` and compares it with
// `text`. Android's equivalent is TextConformanceTest in :core.

const DAY_MS = 86_400_000;

// Times stay native, so vectors name them as tokens; the local day is UTC and
// tenths use a full stop.
export const tokenFormats = Object.freeze({
  time: epochMs => `{time:${epochMs}}`,
  timeWithSeconds: epochMs => `{timeSeconds:${epochMs}}`,
  weekday: epochMs => `{weekday:${epochMs}}`,
  date: epochMs => `{date:${epochMs}}`,
  dateTime: epochMs => `{dateTime:${epochMs}}`,
  sameDay: (epochMs, nowEpochMs) => Math.floor(epochMs / DAY_MS) === Math.floor(nowEpochMs / DAY_MS),
  tenths: tenths => `${Math.floor(tenths / 10)}.${tenths % 10}`,
});

// Every text-bearing case of the given suites (from loadSuites), with the
// value its suite's text function renders.
export function textCases(suites) {
  return suites.filter(suite => suite.text !== undefined).flatMap(suite =>
    suite.cases.map(testCase => ({
      file: suite.file, function: suite.text, name: testCase.name, text: testCase.text,
      value: suite.textOf === undefined ? testCase.expected : testCase.expected?.[suite.textOf] ?? null,
    })));
}

// The text function's further parameters, as the vectors write host text.
export const hostText = parameters => parameters.slice(1)
  .map(parameter => `{${parameter.replace(/_([a-z])/g, (_, letter) => letter.toUpperCase())}}`);
