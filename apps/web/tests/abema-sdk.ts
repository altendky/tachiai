// Vite resolves the same pinned SDK module used by the diagnostic under test.
export { default } from 'shaka-player/dist/shaka-player.compiled.debug';

// The shared core's limits on one manifest, as the policy takes them (#1276).
export async function declaredLimits() {
  const core = await import(/* @vite-ignore */ `${import.meta.env.BASE_URL}core/tachiai_core_web.js`); await core.default();
  return { ...core.dashAdmissionLimits(), ...core.dashManifestLimits() } as Record<string, number> as any;
}

export function declaredModel(uri: () => string, start = 0, end: number | null = null) {
  const stream = { encrypted: false, drmInfos: [], keyIds: new Set(), createSegmentIndex: async () => {}, segmentIndex: {
    getIteratorForTime: () => { let done = false; return { next: () => done ? { done: true } : (done = true, { done: false,
      value: { getUris: () => [uri()], getStartByte: () => start, getEndByte: () => end,
        getStartTime: () => 0, getEndTime: () => 2 } }) }; } } };
  return { stream, model: { variants: [{ video: stream }],
    presentationTimeline: { getSegmentAvailabilityStart: () => 0, getSegmentAvailabilityEnd: () => 2 } } };
}
