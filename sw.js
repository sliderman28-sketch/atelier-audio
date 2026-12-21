// Service worker : met l'application en cache pour qu'elle marche hors ligne.
// Changer VERSION à chaque mise à jour publiée.
const VERSION = 'atelier-audio-v7';
const FILES = [
  './',
  'index.html',
  'css/app.css',
  'js/app.js',
  'js/track.js',
  'js/waveform.js',
  'js/player.js',
  'js/encoders.js',
  'js/mp4audio.js',
  'js/fx.js',
  'js/fx-worker.js',
  'js/panels.js',
  'js/dsp/fft.js',
  'js/dsp/voice.js',
  'js/dsp/psola.js',
  'js/dsp/silence.js',
  'js/dsp/denoise.js',
  'js/storage.js',
  'js/recorder.js',
  'js/rec-worklet.js',
  'js/m4a.js',
  'js/suno.js',
  'js/suno-tags.js',
  'js/suno-page.js',
  'js/analyze-worker.js',
  'js/dsp/analyze.js',
  'js/mp3-worker.js',
  'vendor/lamejs/lame.min.js',
  'manifest.webmanifest',
  'icons/icon-192.png',
  'icons/icon-512.png',
  'icons/apple-touch-icon.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(FILES)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

// Réseau d'abord (pour recevoir les mises à jour), cache si hors ligne.
self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET' || new URL(e.request.url).origin !== location.origin) return;
  e.respondWith(
    fetch(e.request)
      .then((res) => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(VERSION).then((c) => c.put(e.request, copy));
        }
        return res;
      })
      .catch(() => caches.match(e.request, { ignoreSearch: true })),
  );
});
