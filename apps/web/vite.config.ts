import { defineConfig } from 'vite';
import { fileURLToPath } from 'node:url';
import { safeShakaAliases } from './scripts/prepare-safe-shaka.mjs';
import { bundleNotices } from './scripts/bundle-notices.mjs';

export default defineConfig({
  resolve: { alias: safeShakaAliases() },
  // The notices of the npm packages the build bundles (#879). The alias
  // above bundles a copy of Shaka Player from node_modules/.cache.
  plugins: [bundleNotices({ root: fileURLToPath(new URL('.', import.meta.url)), derived: { '.cache/tachiai-shaka': 'shaka-player' } })],
  // Exercise a non-root production deployment, including the generated Wasm.
  base: '/harness/',
  publicDir: 'build/public',
  build: {
    outDir: 'build/dist', emptyOutDir: true,
    rollupOptions: {
      input: {
        app: fileURLToPath(new URL('app.html', import.meta.url)),
        abemaAppWorker: fileURLToPath(new URL('abema-app-worker-host.html', import.meta.url)),
        abemaAppPlayer: fileURLToPath(new URL('abema-app-player.html', import.meta.url)),
        harness: fileURLToPath(new URL('index.html', import.meta.url)),
        pair: fileURLToPath(new URL('pair.html', import.meta.url)),
        ownedMixedPair: fileURLToPath(new URL('pair-owned-mixed.html', import.meta.url)),
        ownedProtectedFrame: fileURLToPath(new URL('owned-protected-frame.html', import.meta.url)),
        providerPairProof: fileURLToPath(new URL('provider-pair-proof.html', import.meta.url)),
        abemaProviderFrame: fileURLToPath(new URL('abema-provider-frame.html', import.meta.url)),
        twitchProof: fileURLToPath(new URL('twitch-proof.html', import.meta.url)),
        twitchPairProof: fileURLToPath(new URL('twitch-pair-proof.html', import.meta.url)),
        twitchNativeProof: fileURLToPath(new URL('twitch-native-proof.html', import.meta.url)),
        abemaProof: fileURLToPath(new URL('abema-proof.html', import.meta.url)),
        abemaProtectedProof: fileURLToPath(new URL('abema-protected-proof.html', import.meta.url)),
      },
    },
  },
});
