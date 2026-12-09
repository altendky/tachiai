// The shared core's dash_manifest_load (#1373, from Android's
// DashManifestLoads), for the provider frame, which cannot compile the core:
// a replay's (static) manifest loads at most staticLoads times in all, a
// refused load still counted; a live (dynamic) one at most
// liveLoadsPerMinute times in any minute, a refused load not recorded.
// tests/abema-protected-media-rules.spec.ts runs every one of the core's
// vectors (conformance/feed/dash-manifest-load.json) against it.
export interface DashManifestLoadHistory { loads: number; recentMs: number[] }
export interface DashManifestLoadStep { admitted: boolean; loads: DashManifestLoadHistory }
export function dashManifestLoad(loads: DashManifestLoadHistory | null, dynamic: boolean, nowMs: number,
  limits: { staticLoads: number; liveLoadsPerMinute: number }): DashManifestLoadStep {
  const next = { loads: loads?.loads ?? 0, recentMs: [...(loads?.recentMs ?? [])] };
  if (!dynamic) {
    next.loads = Math.min(next.loads + 1, 2147483647);
    return { admitted: next.loads <= limits.staticLoads, loads: next };
  }
  next.recentMs = next.recentMs.filter(at => at > nowMs - 60000);
  const admitted = next.recentMs.length < limits.liveLoadsPerMinute;
  if (admitted) next.recentMs.push(nowMs);
  return { admitted, loads: next };
}
