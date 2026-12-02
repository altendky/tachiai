import { bootApp } from './app-main';
import { BrowserAppAccounts } from './app-accounts';
import { BrowserAppPlayback } from './app-playback';
import { desktopAppRoutes } from './app-route-desktop';
import { desktopPairOffsets } from './app-pair-offsets-desktop';
import { BrowserPairOffsets } from './app-pair-offset-store';
import { desktopAbemaAccounts } from './app-abema-account-desktop';
const accounts = new BrowserAppAccounts({ abema: desktopAbemaAccounts(), routes: desktopAppRoutes() });
void bootApp(new BrowserAppPlayback(accounts, desktopAppRoutes(), desktopPairOffsets() ?? new BrowserPairOffsets()), accounts);
