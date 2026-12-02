import { bootApp } from './app-main';
import { BrowserAppAccounts } from './app-accounts';
import { BrowserAppPlayback } from './app-playback';
import { desktopAppRoutes } from './app-route-desktop';
import { desktopPairOffsets } from './app-pair-offsets-desktop';
const accounts = new BrowserAppAccounts();
void bootApp(new BrowserAppPlayback(accounts, desktopAppRoutes(), desktopPairOffsets()), accounts);
