// The app suite's server origin; playwright.app.config.ts chooses the port.
export const APP_ORIGIN = `http://127.0.0.1:${process.env.TACHIAI_APP_PORT ?? '4204'}`;
