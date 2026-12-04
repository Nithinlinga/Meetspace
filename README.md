# Meetspace

A browser-based meeting app with WebRTC video calls, screen sharing, optional system-audio capture, and synchronized YouTube playback.

## Run locally

Requirements: Node.js 20.9 or newer.

```sh
npm install
npm run dev
```

Open the Next.js URL shown in the terminal (normally `http://localhost:3000`). The local signaling service runs on port `3001`; the app uses it automatically in development. Copy `.env.example` to `.env.local` and add your YouTube Data API key to enable YouTube search. Share a room code or use **Copy invite** to send a link to another participant.

Vercel's WebSocket upgrade API is only available in deployed Functions, so local development uses the small signaling server in `server/index.ts`.
To use a different local signaling port, set both `SIGNAL_PORT` and `NEXT_PUBLIC_SIGNAL_SERVER_URL`, for example `SIGNAL_PORT=3311 NEXT_PUBLIC_SIGNAL_SERVER_URL=ws://localhost:3311 npm run dev`.

## Deploy the full app to Vercel

The Next.js app includes the website, YouTube search API, and WebSocket signaling endpoint at `/signal`; a separate signaling-server deployment is not needed. Connect an Upstash Redis integration to the Vercel project so it provides `REDIS_URL`. Redis shares room membership and playback state across Vercel Function instances. Also set `YOUTUBE_API_KEY` in the Vercel project environment variables, then redeploy. Enable Fluid Compute for the project to use WebSockets.

In the existing Vercel project, use the **Next.js** framework preset and remove any Vite-specific output-directory override before redeploying.

Configure `NEXT_PUBLIC_TURN_URL`, `NEXT_PUBLIC_TURN_USERNAME`, and `NEXT_PUBLIC_TURN_CREDENTIAL` at build time when deploying with a TURN service. These client-side settings are exposed in the browser bundle, so use short-lived TURN credentials rather than a permanent secret.

## Screen and system audio

Choose **Include system audio** before starting screen sharing. The browser asks which screen, window, or tab to share and whether to include audio where supported. Availability depends on browser, operating system, and the selected source; screen video can still be shared without an audio track. Browser capture APIs require a secure context (HTTPS, or localhost for development). Sharing ends when the browser's share control is stopped.

## YouTube playback

Search YouTube from the room panel and select a result to load it into the shared player. Use **Show more videos** to browse additional results. Search uses the official YouTube Data API v3. Keep the API key server-side, enable the YouTube Data API v3 for it, and restrict it to that API. Anyone can use their local player controls; video changes, play/pause, and seeking are synchronized across the room, and new participants join at the current playback position. Each participant still has a separate official embed, so YouTube embed permissions, autoplay policies, advertisements, regional restrictions, and video availability can affect playback. This app does not extract or relay YouTube audio.

## Connectivity

WebRTC uses the configured public STUN server for peer discovery. Some NATs and firewalls require a TURN relay. Configure the `NEXT_PUBLIC_TURN_*` variables above when deploying with a TURN service.

The app has no accounts or room authorization and is intended for prototyping rather than public production use.

## Checks

```sh
npm test
npm run typecheck
npm run build
```
