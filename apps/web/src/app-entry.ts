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
import { loadAppModel } from './app-model-loader';
import { scrubPreviewsReadable } from './scrub-preview-sources';
// The model checks ids as they arrive (#1500), so it loads before anything
// starts; if it cannot, those checks refuse and the setup read reports it.
void loadAppModel().catch(() => {}).then(() => {
  // The shared route engine: in desktop main, or on this page in a browser.
  const routes = desktopAppRoutes() ?? new PageAppRoutes();
  const accounts = new BrowserAppAccounts({ abema: desktopAbemaAccounts(), routes, twitch: desktopTwitchAccounts() });
  void bootApp(new BrowserAppPlayback(accounts, routes, desktopPairOffsets() ?? new BrowserPairOffsets(),
    desktopReplayPositions() ?? new BrowserReplayPositions(), scrubPreviewsReadable()), accounts, routes);
});
