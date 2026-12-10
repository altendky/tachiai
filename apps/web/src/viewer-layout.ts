import type { Rect } from './pair';
import type { TimingCore } from './player';
import type { ViewerNoticePlace, ViewerPanelSpace as CoreViewerPanelSpace } from '../../../build/core/web/tachiai_core_web.js';

// Android's ViewerOverlayLayout (#656) on the shared core (#991), in CSS
// pixels for its dp.

// Whether an open panel takes space from the video or floats over it.
export type ViewerPanelSpace = CoreViewerPanelSpace;
// The shared core decides which panels keep their own space (#991): Timing
// marks need both feeds in view and Quality is judged against the picture.
// Audio (adjusted by ear) and Status (read-only text) float over the video.
export const panelSpace = (core: TimingCore, panel: string | undefined): ViewerPanelSpace | undefined =>
  panel === undefined ? undefined : core.viewerPanelSpace(panel === 'timing' || panel === 'quality' || panel === 'audio' ? panel : 'status');

// The video stage fills the viewer. The top and bottom bars float over it;
// only a reserving panel resizes the stage, and then only while Fit is on
// (portrait always reserves). Rectangles are relative to the viewer.
export interface ViewerOverlayPlan {
  stage: Rect; topBar: Rect; bottomBar: Rect; sheet?: Rect;
  floatingTop: number; floatingRight: number; floatingBottom: number;
}

// CSS pixels are the core's dp at a density of 1. Measured sizes can be
// fractional; the core, as Android, takes whole pixels.
const CSS_DENSITY = 1;
const px = (value: number) => Math.max(0, Math.round(value));

// Landscape panels use a right side sheet at usable widths of at least 640;
// narrower landscape and portrait use a full-width bottom sheet.
export const viewerSideSheet = (core: TimingCore, width: number, landscape: boolean, panelOpen: boolean): boolean =>
  core.viewerSideSheet(px(width), landscape, panelOpen, CSS_DENSITY);

// The minimum keeps six 48 px targets and takes precedence over 45% near the
// 640 threshold; it is not a strict 45% cap.
export const viewerSheetWidth = (core: TimingCore, width: number, landscape: boolean, panelOpen: boolean,
  horizontalPadding: number): number => core.viewerSheetWidth(px(width), landscape, panelOpen, CSS_DENSITY, px(horizontalPadding));

// Panel content scrolls within 60% of the height and the space between bars.
export const viewerSheetCap = (core: TimingCore, height: number, topBarHeight: number, bottomBarHeight: number): number =>
  core.viewerSheetCap(px(height), px(topBarHeight), px(bottomBarHeight));

export function viewerOverlayPlan(core: TimingCore, width: number, height: number, landscape: boolean, controls: boolean,
  panel: ViewerPanelSpace | undefined, fit: boolean, topBarHeight: number, bottomBarHeight: number,
  sheetWidth: number, sheetHeight: number, sideSheet: boolean): ViewerOverlayPlan {
  const { sheet, stage, ...plan } = core.viewerOverlayPlan({ width: px(width), height: px(height), landscape, controls, panel: panel ?? null, fit,
    topBarHeight: px(topBarHeight), bottomBarHeight: px(bottomBarHeight), sheetWidth: px(sheetWidth), sheetHeight: px(sheetHeight), sideSheet });
  // The stage keeps the viewer's own, possibly fractional, size less what the
  // core reserves for a panel.
  const reserved = { width: px(width) - stage.width, height: px(height) - stage.height };
  return { ...plan, stage: { ...stage, width: Math.max(0, width - reserved.width), height: Math.max(0, height - reserved.height) },
    ...(sheet ? { sheet } : {}) };
}

export interface ViewerInsets { top: number; right: number; bottom: number }
// A feed pane's notice and recovery content stays inside the unobscured range
// (below the visible top bar, above the transport or a bottom panel, left of a
// side panel). The pane, and its video, keeps its own bounds.
// A status notice's top and widest, in CSS pixels (Android's measure and layout).
export const viewerNoticePlace = (core: TimingCore, stageWidth: number, topBarHeight: number): ViewerNoticePlace =>
  core.viewerNoticePlace(px(stageWidth), px(topBarHeight), 1);

export const viewerPaneInsets = (core: TimingCore, pane: Rect, clearTop: number, clearRight: number, clearBottom: number): ViewerInsets =>
  core.viewerPaneInsets(pane, clearTop, clearRight, clearBottom);
