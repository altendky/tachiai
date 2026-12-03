# Browser and Node bindings

This crate links `tachiai-core`, built with its `wasm` feature, into one
WebAssembly module. The exported functions and their TypeScript types are the
core's own `#[export]` items; this crate has no code of its own and no mirror
types. It contains no player, provider session, networking or DOM code. Run
`bash scripts/build-web-core.sh` (or `mise run core`) with the pinned tools to
generate:

- `build/core/web`: an ES module for browsers, its Wasm binary and TypeScript
  declarations;
- `build/core/node`: a CommonJS module of the same Wasm for Node and Electron's
  main process, which loads its binary synchronously from beside it.

The data model (`tachiai-model`) is a separate module, `tachiai_model_web`
(`packages/model-web`), generated the same way into the same directories. A
page that only plays media loads this module alone.

```javascript
import init, { planRelativeSeek } from './tachiai_core_web.js';

await init();
const plan = planRelativeSeek({
  positionMs: 5000, durationMs: 10000, windowStartMs: null, defaultPositionMs: null,
  live: false, seekable: true, canSeekDefault: false, playingAd: false,
}, 1000);
if (plan.kind === 'requested') {
  // The host may request the seek on its own player. A plan is not execution.
  console.log(plan.targetMs);
}
```

Records and results are plain JavaScript objects, so nothing needs to be
freed. Data-carrying enums such as `SeekPlan` are unions discriminated by
`kind`. Integers are `number`s: arguments must be safe integers and results
outside that range throw `RangeError` instead of being rounded. A missing or
mistyped argument throws `TypeError` naming the function and parameter, never
the value. Absent values may be passed as `null` or `undefined` and are
returned as `null`. The generated declarations describe the interface.

`tests/bindings.test.mjs` loads the browser and Node forms of both modules
under Node, checks that every export listed in `build/core/exports.json` is
reachable from its own crate's module and runs the shared conformance vectors
through each (`tests/conformance.mjs`). Passing it is not a
claim of browser, provider or media compatibility. Serve the generated files
over HTTP with the appropriate Wasm MIME type when using a browser.

`example.html` is a provider-free browser smoke consumer. Serve the repository
root over local HTTP and open `/packages/core-web/example.html`; a successful
load displays PASS after actual API assertions. It uses only the generated
local ES module and Wasm binary, without a provider or playback request.
