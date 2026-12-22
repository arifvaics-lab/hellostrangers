# HelloStrangers — Anonymous Random Chat, Voice & Video Calling Platform

A complete, real-time anonymous social communication platform built with **HTML5, CSS3, Vanilla JavaScript**, **Node.js, Express.js, Socket.IO**, **WebRTC (STUN/TURN)**, and dual-mode persistence (**PostgreSQL** for production + zero-config persistent local JSON store for instant local runs).

---

## Features

- **Zero Registration Anonymous Identity**: Every visitor automatically receives a unique Anonymous ID (e.g. `USER-829451`), hashed session token, customizable alias, avatar icon, and shareable direct link (`/?to=USER-829451`).
- **Random Matchmaking**: Real-time queues for **Text Chat**, **Voice Chat**, and **Video Chat**, with **Next Stranger**, **Disconnect**, **Reconnect**, **Auto-next** on partner disconnect, and **Direct Connect by Anonymous ID**.
- **Real WebRTC Video Calling**: Peer-to-peer video with camera/mic toggles, front/back camera switching, video quality adaptation (`720p`, `480p`, `240p`), fullscreen, Picture-in-Picture, local preview before connecting, permission error handling, and automatic ICE restart.
- **Real WebRTC Voice Chat**: HelloStrangers-inspired call card with mute/unmute, microphone device selection, browser noise suppression / echo cancellation / auto gain control, live timer, and optional in-call quick chat.
- **Private Messaging**: Search any Anonymous ID, send real-time direct messages, view conversation history, online/offline/last-seen status, delivery & read receipts, typing indicators, emoji picker, image sharing (validated PNG/JPEG/WEBP/GIF up to 2 MB), block/unblock, and report.
- **Safety & Moderation**: 18+ age verification gate, instant blocking (disconnects active rooms & prevents future matching/PMs in both directions), rate limiting, duplicate spam detection, configurable phrase filter, and report submission.
- **Protected Admin Dashboard (`/admin`)**: Separate JWT-authenticated admin panel with live online counts, active text/voice/video rooms, anonymous session management (ban/unban with immediate kick), report moderation queue, live platform settings, and server health monitoring.
- **Honest Live Metrics**: All online counts and active room indicators come strictly from live WebSocket connections.

---

## Quick Start (Local)

```bash
npm install
copy .env.example .env
npm start
```

- Main site: `http://localhost:3000`
- Admin dashboard: `http://localhost:3000/admin`
- Default dev admin credentials (override in `.env`): `admin` / `ChangeMeStrongAdminPass123!` (or `admin` / `admin12345` if no `.env` file is present).

Without `DATABASE_URL`, the app automatically stores data in `./data/db.json`.

---

## Environment Configuration (`.env`)

| Variable | Description |
| --- | --- |
| `PORT` | HTTP/WebSocket port (default `3000`) |
| `NODE_ENV` | Set to `production` in deployment |
| `CORS_ORIGIN` | Allowed origins (set to your domain in production) |
| `SESSION_SECRET` | Long random secret used to hash anonymous session tokens |
| `ADMIN_USERNAME` | Admin dashboard username |
| `ADMIN_PASSWORD` | Strong admin password (required when `NODE_ENV=production`) |
| `ADMIN_JWT_SECRET` | Long random secret for signing admin JWTs |
| `DATABASE_URL` | PostgreSQL connection URI (optional; enables Postgres mode) |
| `DATABASE_SSL` | `true` for managed Postgres with SSL |
| `STUN_URLS` | Comma-separated STUN server URLs |
| `TURN_URLS` | Comma-separated TURN/TURNS URLs for reliable NAT traversal |
| `TURN_USERNAME` | TURN server username |
| `TURN_CREDENTIAL` | TURN server password/credential |
| `MAX_MESSAGE_LENGTH` | Max characters per message (default `1200`) |
| `MAX_IMAGE_SIZE_BYTES` | Max image size in bytes (default `2097152` = 2 MB) |
| `MIN_AGE_YEARS` | Minimum age for gate (default `18`) |
| `RATE_LIMIT_WINDOW_MS` | Sliding window in ms (default `10000`) |
| `RATE_LIMIT_MAX_MESSAGES` | Max messages per window (default `12`) |
| `SPAM_DUPLICATE_LIMIT` | Max repeated identical messages per 20s (default `3`) |

---

## PostgreSQL Setup (Production)

1. Provision a PostgreSQL database (Railway, Render, Supabase, Neon, RDS, or self-hosted).
2. Set `DATABASE_URL` in your environment.
3. On server startup, `database/store.js` automatically runs `database/schema.sql` to create all required tables (`anonymous_users`, `blocks`, `private_messages`, `reports`, `platform_settings`, `stats_counters`).

---

## TURN Server Setup (Recommended for Production Video/Voice)

Public STUN servers work for most networks, but strict mobile/corporate NATs require a TURN server (such as **coturn** or managed services like Metered / Twilio / Cloudflare Calls).

Example `coturn` configuration snippets:
- Open ports `3478/udp`, `3478/tcp`, `5349/tcp` (TLS), and relay range `49152-65535/udp`.
- Configure in `.env`:
  ```env
  TURN_URLS=turn:turn.yourdomain.com:3478,turns:turn.yourdomain.com:5349
  TURN_USERNAME=your-turn-user
  TURN_CREDENTIAL=your-turn-password
  ```

---

## Deployment Checklist

1. Deploy this Node.js app to a host with **WebSocket support** and **HTTPS** (e.g. Render, Railway, Fly.io, DigitalOcean App Platform, or VPS + Nginx + Let's Encrypt).
   > **Note:** Browsers require **HTTPS** (except `localhost`) for `navigator.mediaDevices.getUserMedia` (camera & microphone).
2. Set `NODE_ENV=production`, `SESSION_SECRET`, `ADMIN_PASSWORD`, `ADMIN_JWT_SECRET`, `CORS_ORIGIN`, `DATABASE_URL`, and `TURN_*`.
3. Start command: `npm start`.
4. Verify `/api/health` returns `{"status":"ok"}`.
5. Test with two separate browser windows or devices on different networks.

---

## Project Structure

```
HelloStrangers/
├── package.json
├── .env.example
├── .gitignore
├── README.md
├── database/
│   ├── schema.sql          # PostgreSQL schema
│   └── store.js            # Dual-mode store (Postgres + JSON fallback)
├── server/
│   ├── config.js           # Env & WebRTC ICE config
│   ├── moderation.js       # Filtering, rate limiting & image validation
│   ├── matchmaking.js      # Random queues, direct connect & room lifecycle
│   └── index.js            # Express + Socket.IO signaling + Admin API
└── public/
    ├── index.html          # Main SPA
    ├── admin.html          # Protected Admin Dashboard
    ├── css/
    │   ├── styles.css      # Dark glassmorphism UI design system
    │   └── admin.css       # Admin dashboard styles
    └── js/
        ├── webrtc.js       # WebRTC peer manager
        ├── app.js          # Client SPA & Socket.IO logic
        └── admin.js        # Admin dashboard logic
```
