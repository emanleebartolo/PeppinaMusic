# PeppinaMusic 1.0

A mobile-first personal music player (PWA) with local IndexedDB storage and an optional Cloudflare R2 library.

## What's working in this first version
- Import multiple audio files from a device.
- Store imported audio in IndexedDB for playback on that browser/device.
- Play, pause, seek, skip, shuffle and repeat.
- Like songs, search the library and create playlists.
- Installable PWA shell with basic offline caching.
- Optional Cloudflare Worker + R2 API for uploading, listing and streaming your own tracks.

## Run locally
For the best PWA experience, serve this folder over HTTPS or localhost. For example:

```bash
npx serve .
```

Open the local URL on your phone (for phone testing, use a LAN HTTPS host or deploy it to Cloudflare Pages). Use **Add your music** to import audio files. Browsers may restrict background playback and file access differently on iOS and Android.

## Deploy the frontend to Cloudflare Pages
1. Push the contents of this folder (excluding or including `worker/`) to a GitHub repository.
2. In Cloudflare, create a Pages project connected to that repository.
3. Set the build command to blank and the output directory to `/` (or the project root, depending on the Pages setup).
4. Deploy. Open the deployed URL on your phone and use the browser's Add to Home Screen / Install option.

## Set up private cloud storage (Cloudflare R2)
The Worker API is in `worker/`.

1. Create an R2 bucket named `peppinamusic-library` (or update `worker/wrangler.toml`).
2. From the `worker` folder, install Wrangler if needed: `npm install -D wrangler`.
3. Authenticate: `npx wrangler login`.
4. Deploy: `npx wrangler deploy`.
5. Copy the Worker URL into PeppinaMusic → Settings → Cloud Worker URL.
6. Test the connection, then upload tracks.

**Important privacy note:** this starter Worker is intended for a personal prototype and currently has no user authentication. Do not upload private music to a publicly reachable Worker until you protect it. Before real use, put Cloudflare Access in front of the Worker or add proper per-user authentication and authorization. The current CORS policy is permissive for development and should be restricted to your Pages origin before production.

## Current limitations
- The first version uses file names as track titles; it does not yet read embedded ID3/FLAC tags or extract album artwork.
- Playlists and likes are currently stored per browser/device; cloud playlist sync is a next step.
- Local music is stored in browser-managed storage. Clearing browser data may remove it; keep your original audio files backed up.
- Cloud uploads are limited to 100 MB per track in this starter Worker.
- The PWA provides basic offline app-shell caching. For dependable offline listening, save cloud tracks onto the device first.
- iOS background audio and PWA behavior depend on iOS version and installation mode.
