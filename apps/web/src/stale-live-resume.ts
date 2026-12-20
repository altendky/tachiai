// #895: a playing live feed that falls behind the start of its window resumes
// where the shared core's stale_live_resume says, as Android's player does,
// not where Shaka would move it. Shaka moves a playing playhead the window
// has passed on its own (to 5 s inside, or further when that is not
// buffered) and has no setting to leave it. Its move is a change of the media
// element's position, so the element refuses the changes its owner did not
// ask for while `held` says the feed is behind its window. The owner's own
// seeks, including the core's resume, go through `own`.
export interface PlayheadHold {
  own<T>(seek: () => T): T;
}

export function holdPlayhead(video: HTMLMediaElement, held: () => boolean): PlayheadHold | undefined {
  const native = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'currentTime');
  if (!native?.get || !native.set || Object.getOwnPropertyDescriptor(video, 'currentTime')) return undefined;
  const { get, set } = native;
  let owned = 0;
  Object.defineProperty(video, 'currentTime', {
    configurable: true, enumerable: native.enumerable,
    get() { return get.call(video); },
    set(value: number) {
      let refused = false;
      try { refused = owned === 0 && held(); } catch { /* An unknown window holds nothing. */ }
      if (!refused) set.call(video, value);
    },
  });
  return { own<T>(seek: () => T): T { owned++; try { return seek(); } finally { owned--; } } };
}

// Where the media loaded around `seconds` ends, as Media3's buffered
// position: `seconds` itself when none is loaded there.
export function bufferedEnd(ranges: TimeRanges, seconds: number): number {
  for (let index = 0; index < ranges.length; index++)
    if (ranges.start(index) <= seconds && seconds < ranges.end(index)) return ranges.end(index);
  return seconds;
}
