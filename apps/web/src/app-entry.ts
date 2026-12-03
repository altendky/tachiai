import { bootApp } from './app-main';
import { BrowserAppAccounts } from './app-accounts';
import { BrowserAppPlayback } from './app-playback';
import { desktopAppRoutes } from './app-route-desktop';
import { PageAppRoutes } from './app-route-page';
import { desktopPairOffsets } from './app-pair-offsets-desktop';
import { BrowserPairOffsets } from './app-pair-offset-store';
import { desktopReplayPositions } from './app-replay-positions-desktop';
import { BrowserReplayPositions } from './app-replay-position-store';
import { desktopAbemaAccounts } from './app-abema-account-desktop';
import { desktopTwitchAccounts } from './app-twitch-account-desktop';
// The shared route engine: in desktop main, or on this page in a browser.
const routes = desktopAppRoutes() ?? new PageAppRoutes();
const accounts = new BrowserAppAccounts({ abema: desktopAbemaAccounts(), routes, twitch: desktopTwitchAccounts() });
void bootApp(new BrowserAppPlayback(accounts, routes, desktopPairOffsets() ?? new BrowserPairOffsets(),
  desktopReplayPositions() ?? new BrowserReplayPositions()), accounts, routes);
