import type { FailureRoute, RouteNotice, RouteStartupStatus, RouteStatusLine } from '../../../build/core/web/tachiai_core_web.js';

// The English for the route engine's structured values, as Android renders
// them (providerStartupStatus, routeSwitchMessage, routeSwitchNotice,
// feedRouteLabel and viewerRouteStatus), until the shared text catalog
// replaces these tables. Route names are the user's own display names.

export const routeName = (route: FailureRoute): string => route.kind === 'systemNetwork' ? 'System network' : route.title;

// A provider's startup status line on the picker while Watch starts.
export function routeStartupStatusText(status: RouteStartupStatus): string {
  const named = (route: FailureRoute | null) => route ? routeName(route) : '';
  switch (status.kind) {
    case 'waitingForRoute': return 'Waiting for route';
    case 'trying': return `Trying ${status.ordinal} of ${status.count} · ${named(status.route)}`;
    case 'closing': return `Closing route ${status.ordinal}`;
    case 'using': return `Using ${named(status.route)}`;
    case 'usingSignIn': return `Using ${named(status.route)} · sign-in`;
    case 'cancelled': return 'Connection cancelled';
    case 'timedOut': return 'Connection timed out';
    case 'routesChanged': return 'Routes changed · retry';
    case 'cleanupUnconfirmed': return 'Connection cleanup unconfirmed';
    case 'allFailed': return 'All configured routes failed';
    case 'stopped': return 'Connection stopped';
  }
}

// A feed's route in Status: the route being tried, switching, its route, or
// none working after exhaustion.
export function routeStatusLineText(line: RouteStatusLine): string {
  switch (line.kind) {
    case 'trying': return `trying ${routeName(line.route)}…`;
    case 'switching': return 'switching…';
    case 'route': return routeName(line.route);
    case 'noneWorking': return 'none working';
  }
}

// The pane during a route switch, and the brief notice once a moved feed
// plays again. The two settings-change wordings are the user's (2026-12-03).
export function routeNoticeText(notice: RouteNotice): string {
  switch (notice.kind) {
    case 'trying': {
      const next = notice.trying ? `Trying ${routeName(notice.trying)}…` : notice.from ? 'Trying another configured route…' : 'Trying configured routes…';
      return notice.from ? `${routeName(notice.from)} isn't responding. ${next}` : next;
    }
    case 'routeChanged': return `The route ${routeName(notice.route)} changed. Reconnecting…`;
    case 'routeRemoved': return `The route ${routeName(notice.route)} was removed. Trying ${routeName(notice.trying)}…`;
    case 'nowUsing': return `Now using ${routeName(notice.route)}`;
  }
}

// Status's per-feed route lines, in feed order ("A route: Tokyo 2").
export const routeStatusLines = (lines: readonly [string, string | undefined][]) =>
  lines.flatMap(([feed, line]) => line === undefined ? [] : [`${feed} route: ${line}`]).join('\n');
