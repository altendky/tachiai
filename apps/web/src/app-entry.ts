import { bootApp } from './app-main';
import { BrowserAppAccounts } from './app-accounts';
import { BrowserAppPlayback } from './app-playback';
const accounts = new BrowserAppAccounts();
void bootApp(new BrowserAppPlayback(accounts), accounts);
