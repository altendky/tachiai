import type { Rect } from './pair';

// Android's ViewerOverlayLayout (#656), in CSS pixels for its dp.

// Whether an open panel takes space from the video or floats over it.
export type ViewerPanelSpace = 'reserve' | 'overlay';
// Timing marks need both feeds in view and Quality is judged against the
// picture, so both keep their own space. Audio (adjusted by ear) and Status
// (read-only text) float over the video.
export const panelSpace = (panel: string | undefined): ViewerPanelSpace | undefined =>
  panel === undefined ? undefined : panel === 'timing' || panel === 'quality' ? 'reserve' : 'overlay';

// The video stage fills the viewer. The top and bottom bars float over it;
// only a reserving panel resizes the stage, and then only while Fit is on
// (portrait always reserves). Rectangles are relative to the viewer.
export interface ViewerOverlayPlan {
  stage: Rect; topBar: Rect; bottomBar: Rect; sheet?: Rect;
  floatingTop: number; floatingRight: number; floatingBottom: number;
}

const SIDE_SHEET_MIN_VIEWER = 640, SIDE_SHEET_MAX = 360, SIDE_SHEET_FRACTION = .45;
// Six 48 px targets: the Timing rows' five steps plus Mark.
const SIDE_SHEET_MIN_CELLS = 6, TARGET = 48, SHEET_HEIGHT_FRACTION = .6;
const clamp = (value: number, low: number, high: number) => Math.min(Math.max(value, low), Math.max(low, high));

// Landscape panels use a right side sheet at usable widths of at least 640;
// narrower landscape and portrait use a full-width bottom sheet.
export const viewerSideSheet = (width: number, landscape: boolean, panelOpen: boolean): boolean =>
  landscape && panelOpen && width >= SIDE_SHEET_MIN_VIEWER;

// The minimum keeps six 48 px targets and takes precedence over 45% near the
// 640 threshold; it is not a strict 45% cap.
export function viewerSheetWidth(width: number, landscape: boolean, panelOpen: boolean, horizontalPadding: number): number {
  if (!viewerSideSheet(width, landscape, panelOpen)) return width;
  const minimum = SIDE_SHEET_MIN_CELLS * TARGET + horizontalPadding;
  return Math.min(SIDE_SHEET_MAX, Math.max(Math.floor(width * SIDE_SHEET_FRACTION), minimum));
}

// Panel content scrolls within 60% of the height and the space between bars.
export const viewerSheetCap = (height: number, topBarHeight: number, bottomBarHeight: number): number =>
  Math.max(0, Math.min(Math.floor(height * SHEET_HEIGHT_FRACTION), height - topBarHeight - bottomBarHeight));

export function viewerOverlayPlan(width: number, height: number, landscape: boolean, controls: boolean,
  panel: ViewerPanelSpace | undefined, fit: boolean, topBarHeight: number, bottomBarHeight: number,
  sheetWidth: number, sheetHeight: number, sideSheet: boolean): ViewerOverlayPlan {
  const top = clamp(topBarHeight, 0, height), bottom = clamp(bottomBarHeight, 0, height - top);
  const open = controls && panel !== undefined;
  const sheetW = sideSheet ? clamp(sheetWidth, 0, width) : width;
  const sheetH = open ? clamp(sheetHeight, 0, height - top - bottom) : 0;
  const sheet = !open ? undefined : sideSheet ? { left: width - sheetW, top, width: sheetW, height: sheetH } :
    { left: 0, top: height - bottom - sheetH, width, height: sheetH };
  const reserves = open && panel === 'reserve';
  const reserveW = reserves && sideSheet && fit ? sheetW : 0;
  const reserveH = reserves && !sideSheet && (fit || !landscape) ? sheetH + bottom : 0;
  const stage = { left: 0, top: 0, width: Math.max(0, width - reserveW), height: Math.max(0, height - reserveH) };
  // The floating feed stays clear of visible controls.
  const floatingRight = clamp(open && sideSheet ? width - sheetW : width, 0, stage.width);
  const floatingBottom = clamp(controls ? height - bottom - (open && !sideSheet ? sheetH : 0) : height, 0, stage.height);
  const floatingTop = clamp(controls ? top : 0, 0, floatingBottom);
  return { stage, topBar: { left: 0, top: 0, width, height: top }, bottomBar: { left: 0, top: height - bottom, width, height: bottom },
    ...(sheet ? { sheet } : {}), floatingTop, floatingRight, floatingBottom };
}

export interface ViewerInsets { top: number; right: number; bottom: number }
// A feed pane's notice and recovery content stays inside the unobscured range
// (below the visible top bar, above the transport or a bottom panel, left of a
// side panel). The pane, and its video, keeps its own bounds.
export function viewerPaneInsets(pane: Rect, clearTop: number, clearRight: number, clearBottom: number): ViewerInsets {
  const top = clamp(clearTop - pane.top, 0, pane.height);
  const bottom = clamp(pane.top + pane.height - clearBottom, 0, pane.height - top);
  const right = clamp(pane.left + pane.width - clearRight, 0, pane.width);
  return { top, right, bottom };
}
