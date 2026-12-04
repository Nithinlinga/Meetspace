# Meetspace

A browser-based meeting MVP with WebRTC video calls, screen sharing, optional system-audio capture, and a synchronized YouTube embed.

## Run locally

Requirements: Node.js 20 or newer.

```sh
npm install
npm run dev
```

Open the Vite URL shown in the terminal (normally `http://localhost:5173`). The signaling service runs on port `3001` by default. To use a different local signaling port, set `PORT` and `SIGNAL_SERVER_URL` to the same value, for example `PORT=3311 SIGNAL_SERVER_URL=ws://localhost:3311 npm run dev`. Share a room code or use **Copy invite** to send a link to another participant.

For production, deploy the frontend and signaling server separately. The signaling server must run on a host that supports persistent WebSocket connections; a static Vercel frontend does not run this server. Configure `VITE_SIGNAL_SERVER_URL` in the frontend build environment with the backend's secure WebSocket origin (for example, `wss://your-signaling-service.example.com`). On the backend, set `WEB_ORIGIN` to the exact frontend origin (for example, `https://meetspace-rho.vercel.app`) and set `YOUTUBE_API_KEY` in the backend's environment. Redeploy the frontend after setting `VITE_SIGNAL_SERVER_URL`.

## Screen and system audio

Choose **Include system audio** before starting screen sharing. The browser asks which screen, window, or tab to share and whether to include audio where supported. Availability depends on browser, operating system, and the selected source; screen video can still be shared without an audio track. Browser capture APIs require a secure context (HTTPS, or localhost for development). Sharing ends when the browser's share control is stopped.

## YouTube playback

Search YouTube from the room panel and select a result to load it into the shared player. Use **Show more videos** to browse additional results. Search uses the official YouTube Data API v3; for local development, put `YOUTUBE_API_KEY=your_api_key` in `server/.env` and restart the app. In production, set it as a backend environment variable. Keep the key server-side, enable the YouTube Data API v3 for it, and restrict it to that API. Anyone can use their local player controls; video changes, play/pause, and seeking are synchronized across the room, and new participants join at the current playback position. Each participant still has a separate official embed, so YouTube embed permissions, autoplay policies, advertisements, regional restrictions, and video availability can affect playback. This app does not extract or relay YouTube audio.

## Connectivity

WebRTC uses the configured public STUN server for peer discovery. Some NATs and firewalls require a TURN relay. Configure `VITE_TURN_URL`, `VITE_TURN_USERNAME`, and `VITE_TURN_CREDENTIAL` at build time when deploying with a TURN service. These client-side settings are exposed in the browser bundle, so use short-lived TURN credentials rather than a permanent secret.

The starter signaling service keeps room membership in memory, has no accounts or authorization, and is intended for local development and prototyping rather than public production use.

## Checks

```sh
npm test
npm run typecheck
npm run build
```
