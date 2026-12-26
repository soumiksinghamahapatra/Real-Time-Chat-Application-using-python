# Real-Time Chat Application using Python

A real-time multi-user chat application in Python featuring **both**:
1. The **original TCP `socket` + `threading` CLI** (`server.py` & `client.py`) developed during the Oasis Infobyte internship.
2. A **live FastAPI WebSocket web workspace** (`app/main.py` & `web/`) deployed on Vercel with rooms, presence, typing indicators, reactions, replies, slash commands, classic CLI terminal mode, and a live Protocol Trace inspector.

![Original Python CLI chat demo running server.py and three clients](web/assets/cli-demo.png)

## Features

### Original TCP Socket CLI (`server.py` & `client.py`)
- Stdlib-only networking using Python's `socket` (`AF_INET`, `SOCK_STREAM`) and `threading`.
- Simple `NICK` handshake on `127.0.0.1:12345`.
- Concurrent client handling with real-time UTF-8 broadcast of join, chat, and disconnect events.

### Live WebSocket Web App (`app/main.py` & `web/`)
- Native **FastAPI WebSockets** at `/api/ws` mirroring the `NICK` handshake.
- Default rooms (`#general`, `#python`, `#networking`, `#random`) plus custom rooms and shareable `?room=` invite links.
- Online member list, live typing indicators, message replies, emoji reactions, in-room search, and automatic exponential-backoff reconnect with RTT ping measurement.
- **Classic CLI mode** (`>_ CLI`) rendering messages in classic terminal format.
- **Protocol Trace inspector** displaying live wire/JSON frames as they travel over the WebSocket.
- **Slash commands**: `/help`, `/nick <name>`, `/join <room>`, `/whoami`, `/rooms`, `/ping`, `/cli`, `/clear`.
- **CLI & Architecture showcase** tab loading the live repository source files via `/api/source/{name}`.

## Project Structure

```text
.
├── app/
│   ├── __init__.py
│   └── main.py          # FastAPI WebSocket server + REST API + static frontend
├── web/
│   ├── assets/
│   │   └── cli-demo.png # Captured CLI output (from outputs/img7.png)
│   ├── index.html       # Live Chat + CLI & Architecture SPA
│   ├── styles.css       # Dark/light responsive styling
│   ├── app.js           # WebSocket client, UI, trace inspector
│   └── favicon.svg
├── outputs/             # Original captured screenshots (img1.png–img7.png)
├── outputs.zip          # Original screenshot archive
├── server.py            # Original Python TCP socket server
├── client.py            # Original Python TCP socket client
├── pyproject.toml       # Python 3.12+ / FastAPI / Uvicorn dependencies
├── requirements.txt
└── vercel.json          # Fluid Compute + maxDuration config for WebSockets
```

## Quick Start

### Option 1: Run the original CLI (stdlib only)
```bash
# Terminal 1: start the TCP server on 127.0.0.1:12345
python server.py

# Terminal 2, 3, ...: connect clients
python client.py
```

### Option 2: Run the live WebSocket web app locally
```bash
pip install -r requirements.txt
uvicorn app.main:app --reload --port 8000
```
Then open `http://localhost:8000` in two browser tabs to test real-time broadcasting.

## Deploying on Vercel

This repository is configured for **Vercel Python Functions on Fluid Compute** (`vercel.json`) with native WebSocket support (`maxDuration: 300`). Push to GitHub and link the repository in Vercel—no extra build step is required.

> **Scaling note:** Room state and history are kept in memory per Fluid Compute instance (suitable for demos and single-instance traffic). Connections reconnect automatically with exponential backoff when the 300s duration limit is reached. For multi-region/multi-instance horizontal scale, back `ChatHub` with a shared Redis pub/sub store.

## Acknowledgements

Thank you to **Oasis Infobyte** for the internship project that inspired the original socket programming and multithreading implementation.
