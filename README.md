# BuzzStage — Real-Time Multiplayer Buzzer

**Live Web App:** https://navneet066.github.io/buzzer-app/

A fast, zero-setup multiplayer buzzer web application for trivia nights, quiz bowls, and party games. An organizer creates a room for `N` players, enters player names, shares a join link or QR code, activates buzzers in real time, and gets instant millisecond-accurate rankings (`#1`, `#2`, `#3`…).

Runs in two modes automatically:
- **Public Web (GitHub Pages)**: Uses secure MQTT-over-WSS cloud relay (works reliably across 5G mobile networks, Wi-Fi, and firewalls) — zero backend needed.
- **Self-Hosted Node.js Server**: Uses a low-latency WebSocket server (`npm start`, Render, or Docker) for local Wi-Fi or dedicated server hosting.

## Features

- **Room Creation for N Players**: Set capacity (`1–50` players) and pre-populate player names individually or via bulk paste. Any blank slots stay open so latecomers can type their own name.
- **Tap-Your-Name Joining**: Players open the shared link, scan the local QR code, or enter the 6-character room code, then tap their name from the organizer's roster to claim their seat.
- **Fair Server-Side Millisecond Timing**: Buzz order and reaction deltas (`+0.142s` behind `#1`) are computed on the server using high-resolution monotonic timestamps (`process.hrtime.bigint()`), preventing clock drift between phones.
- **Two Buzzer Modes**:
  - **Rank All Buzzes** (default): Announces `#1` immediately and keeps ranking `#2`, `#3`, … `#N` as players buzz in.
  - **First Buzz Locks All**: Locks out everyone else the instant the first player hits their buzzer.
- **Organizer Controls**:
  - Instant **Activate Buzzers** (`Spacebar`) or **3-2-1 Go** countdown
  - **Lock** and **Reset** round controls with automatic **Round History**
  - Live roster management: add, rename, remove players, adjust capacity `N`, release a claimed seat, and track optional `+1` / `-1` scores
- **Mobile-Ready Tactile Buzzer**: Zero-delay `pointerdown` response, haptic vibration on mobile, `Space` / `Enter` support on desktop, Web Audio synthesized sound cues (works completely offline), and automatic reconnection on page refresh.

## Quick Start (Local / Same Wi-Fi)

Requirements: **Node.js 20+**

```bash
git clone https://github.com/navneet066/buzzer-app.git
cd buzzer-app
npm install
npm start
```

Open `http://localhost:3000` on the organizer's laptop. When you create a room, the host console automatically detects your local Wi-Fi IP address and generates a scannable QR code so everyone on the same Wi-Fi can join straight from their phones.

## Deploying to the Web (Free)

### Render (Blueprint)
This repository includes a `render.yaml` blueprint:
1. Go to [Render](https://render.com) → **New +** → **Blueprint**.
2. Connect this GitHub repository (`navneet066/buzzer-app`).
3. Deploy — Render automatically runs `npm install` and `npm start` with WebSockets enabled.

### Railway / Fly.io / Docker
A production `Dockerfile` is included:
```bash
docker build -t buzzer-app .
docker run -p 3000:3000 buzzer-app
```

## Running Tests

```bash
npm test
```

## Project Structure

```text
├── server/
│   ├── index.js        # Express HTTP server, REST endpoints, QR SVG generator, WebSocket hub
│   └── roomManager.js  # Room, N-player roster, seat claiming, and monotonic buzz ranking engine
├── public/
│   ├── index.html      # Landing, Host Console, Seat Picker, and Player Buzzer views
│   ├── styles.css      # Tactile broadcast studio design system
│   └── js/
│       ├── app.js      # Client WebSocket state, keyboard shortcuts, and view rendering
│       └── audio.js    # Zero-dependency Web Audio API sound effects
├── test/
│   ├── roomManager.test.js
│   └── integration.test.js
├── Dockerfile
└── render.yaml
```
