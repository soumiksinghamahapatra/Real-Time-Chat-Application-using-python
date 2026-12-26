from __future__ import annotations

import asyncio
import json
import re
import time
import uuid
from collections import deque
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from fastapi import FastAPI, HTTPException, WebSocket, WebSocketDisconnect
from fastapi.responses import PlainTextResponse, RedirectResponse

BASE_DIR = Path(__file__).resolve().parent.parent
WEB_DIR = BASE_DIR / "web"

DEFAULT_ROOMS: dict[str, str] = {
    "general": "Main lobby — say hello and test live WebSocket broadcasting.",
    "python": "Socket programming, threading, asyncio, and FastAPI discussions.",
    "networking": "TCP/IP, handshakes, ports, WebSockets, and client-server design.",
    "random": "Off-topic hangout and quick multi-tab chat experiments.",
}

ALLOWED_EMOJIS = ("👍", "❤️", "😂", "🚀", "🎉", "👀", "🔥")
ALLOWED_SOURCE_FILES = {"server.py", "client.py"}
ALLOWED_COLOR_RE = re.compile(r"^#[0-9a-fA-F]{6}$")
ROOM_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,23}$")

MAX_NICK_LEN = 24
MAX_MESSAGE_LEN = 2000
MAX_RAW_PAYLOAD_BYTES = 8192
MAX_HISTORY_PER_ROOM = 80
MAX_ACTIVE_ROOMS = 50
MAX_CONNECTIONS = 500
MIN_CHAT_INTERVAL_S = 0.15

START_TIME = time.monotonic()

app = FastAPI(
    title="PyChat — Real-Time Chat Application",
    description="Python TCP socket CLI upgraded with a live FastAPI WebSocket web server.",
    version="1.0.0",
)


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def sanitize_room(raw: Any) -> str:
    if not isinstance(raw, str):
        return "general"
    slug = raw.strip().lower().lstrip("#")
    slug = re.sub(r"[^a-z0-9-]+", "-", slug).strip("-")[:24]
    if slug and ROOM_RE.match(slug):
        return slug
    return "general"


def sanitize_nickname(raw: Any) -> str:
    if not isinstance(raw, str):
        return "Guest"
    cleaned = "".join(ch for ch in raw.strip() if ch.isprintable())
    cleaned = re.sub(r"\s+", " ", cleaned)[:MAX_NICK_LEN].strip()
    return cleaned or "Guest"


def sanitize_color(raw: Any, fallback: str = "#10b981") -> str:
    if isinstance(raw, str) and ALLOWED_COLOR_RE.match(raw.strip()):
        return raw.strip().lower()
    return fallback


@dataclass
class ClientConnection:
    client_id: str
    websocket: WebSocket
    nickname: str
    room: str
    color: str
    joined_at: str = field(default_factory=utc_now_iso)
    last_chat_at: float = 0.0
    is_typing: bool = False

    def public_info(self) -> dict[str, Any]:
        return {
            "client_id": self.client_id,
            "nickname": self.nickname,
            "color": self.color,
            "joined_at": self.joined_at,
            "is_typing": self.is_typing,
        }


class ChatHub:
    """In-memory room manager inspired by server.py's broadcast loop."""

    def __init__(self) -> None:
        self.clients: dict[str, ClientConnection] = {}
        self.room_clients: dict[str, set[str]] = {name: set() for name in DEFAULT_ROOMS}
        self.room_topics: dict[str, str] = dict(DEFAULT_ROOMS)
        self.history: dict[str, deque[dict[str, Any]]] = {
            name: deque(maxlen=MAX_HISTORY_PER_ROOM) for name in DEFAULT_ROOMS
        }
        self.lock = asyncio.Lock()

    def _ensure_room(self, room: str) -> None:
        if room not in self.room_clients:
            if len(self.room_clients) >= MAX_ACTIVE_ROOMS:
                # Prune empty custom rooms first.
                empty_custom = [
                    r for r, members in self.room_clients.items()
                    if r not in DEFAULT_ROOMS and not members
                ]
                for r in empty_custom:
                    self.room_clients.pop(r, None)
                    self.room_topics.pop(r, None)
                    self.history.pop(r, None)
            if len(self.room_clients) < MAX_ACTIVE_ROOMS:
                self.room_clients[room] = set()
                self.room_topics[room] = f"Custom room #{room} — share the link to invite others."
                self.history[room] = deque(maxlen=MAX_HISTORY_PER_ROOM)

    def _unique_nickname(self, room: str, desired: str, exclude_id: str | None = None) -> str:
        existing = {
            self.clients[cid].nickname.lower()
            for cid in self.room_clients.get(room, set())
            if cid != exclude_id and cid in self.clients
        }
        if desired.lower() not in existing:
            return desired
        counter = 2
        while True:
            suffix = f"_{counter}"
            candidate = f"{desired[:MAX_NICK_LEN - len(suffix)]}{suffix}"
            if candidate.lower() not in existing:
                return candidate
            counter += 1

    def get_rooms_snapshot(self) -> list[dict[str, Any]]:
        ordered = list(DEFAULT_ROOMS.keys()) + sorted(
            r for r in self.room_clients if r not in DEFAULT_ROOMS
        )
        snapshot: list[dict[str, Any]] = []
        for room in ordered:
            if room not in self.room_clients:
                continue
            members = self.room_clients[room]
            snapshot.append(
                {
                    "name": room,
                    "topic": self.room_topics.get(room, ""),
                    "count": len(members),
                    "is_default": room in DEFAULT_ROOMS,
                }
            )
        return snapshot

    def get_users_snapshot(self, room: str) -> list[dict[str, Any]]:
        users = [
            self.clients[cid].public_info()
            for cid in self.room_clients.get(room, set())
            if cid in self.clients
        ]
        users.sort(key=lambda u: u["nickname"].lower())
        return users

    def _add_history(self, room: str, item: dict[str, Any]) -> None:
        self._ensure_room(room)
        if room in self.history:
            self.history[room].append(item)

    def _find_message(self, room: str, message_id: str) -> dict[str, Any] | None:
        buf = self.history.get(room)
        if not buf:
            return None
        for msg in reversed(buf):
            if msg.get("id") == message_id:
                return msg
        return None

    async def send_json(self, ws: WebSocket, payload: dict[str, Any]) -> bool:
        try:
            await ws.send_text(json.dumps(payload, ensure_ascii=False))
            return True
        except Exception:
            return False

    async def broadcast_room(
        self, room: str, payload: dict[str, Any], exclude_id: str | None = None
    ) -> None:
        async with self.lock:
            targets = [
                (cid, self.clients[cid].websocket)
                for cid in list(self.room_clients.get(room, set()))
                if cid != exclude_id and cid in self.clients
            ]
        dead_ids: list[str] = []
        encoded = json.dumps(payload, ensure_ascii=False)
        for cid, ws in targets:
            try:
                await ws.send_text(encoded)
            except Exception:
                dead_ids.append(cid)
        for cid in dead_ids:
            await self.disconnect(cid)

    async def broadcast_rooms_update(self) -> None:
        async with self.lock:
            snapshot = self.get_rooms_snapshot()
            targets = [(cid, c.websocket) for cid, c in self.clients.items()]
        encoded = json.dumps({"type": "rooms_update", "rooms": snapshot}, ensure_ascii=False)
        dead_ids: list[str] = []
        for cid, ws in targets:
            try:
                await ws.send_text(encoded)
            except Exception:
                dead_ids.append(cid)
        for cid in dead_ids:
            await self.disconnect(cid)

    async def join(
        self,
        websocket: WebSocket,
        desired_nick: str,
        requested_room: str,
        color: str,
    ) -> ClientConnection | None:
        async with self.lock:
            if len(self.clients) >= MAX_CONNECTIONS:
                return None
            room = sanitize_room(requested_room)
            self._ensure_room(room)
            if room not in self.room_clients:
                room = "general"
            client_id = uuid.uuid4().hex[:12]
            nickname = self._unique_nickname(room, sanitize_nickname(desired_nick))
            conn = ClientConnection(
                client_id=client_id,
                websocket=websocket,
                nickname=nickname,
                room=room,
                color=sanitize_color(color),
            )
            self.clients[client_id] = conn
            self.room_clients[room].add(client_id)

            system_msg = {
                "id": uuid.uuid4().hex[:12],
                "type": "system",
                "room": room,
                "text": f"{nickname} joined the chat!",
                "wire": f"{nickname} joined the chat!",
                "ts": utc_now_iso(),
            }
            self._add_history(room, system_msg)
            history_snapshot = json.loads(json.dumps(list(self.history.get(room, ()))))
            users_snapshot = self.get_users_snapshot(room)
            rooms_snapshot = self.get_rooms_snapshot()
            topic = self.room_topics.get(room, "")

        await self.send_json(
            websocket,
            {
                "type": "welcome",
                "client_id": conn.client_id,
                "nickname": conn.nickname,
                "room": room,
                "topic": topic,
                "color": conn.color,
                "users": users_snapshot,
                "rooms": rooms_snapshot,
                "history": history_snapshot,
                "wire": "Connected to the server.",
                "ts": utc_now_iso(),
            },
        )
        await self.broadcast_room(room, system_msg, exclude_id=conn.client_id)
        await self.broadcast_room(
            room,
            {"type": "presence", "room": room, "users": users_snapshot},
            exclude_id=conn.client_id,
        )
        await self.broadcast_rooms_update()
        return conn

    async def switch_room(self, client_id: str, requested_room: str) -> None:
        async with self.lock:
            conn = self.clients.get(client_id)
            if not conn:
                return
            old_room = conn.room
            new_room = sanitize_room(requested_room)
            self._ensure_room(new_room)
            if new_room not in self.room_clients or new_room == old_room:
                return

            conn.is_typing = False
            self.room_clients.get(old_room, set()).discard(client_id)
            leave_msg = {
                "id": uuid.uuid4().hex[:12],
                "type": "system",
                "room": old_room,
                "text": f"{conn.nickname} left the chat.",
                "wire": f"{conn.nickname} left the chat.",
                "ts": utc_now_iso(),
            }
            self._add_history(old_room, leave_msg)
            old_users = self.get_users_snapshot(old_room)

            # Prune empty custom rooms when leaving.
            if old_room not in DEFAULT_ROOMS and not self.room_clients.get(old_room):
                self.room_clients.pop(old_room, None)
                self.room_topics.pop(old_room, None)
                self.history.pop(old_room, None)

            old_room_exists = old_room in self.room_clients
            conn.room = new_room
            conn.nickname = self._unique_nickname(new_room, conn.nickname, exclude_id=client_id)
            self.room_clients[new_room].add(client_id)
            join_msg = {
                "id": uuid.uuid4().hex[:12],
                "type": "system",
                "room": new_room,
                "text": f"{conn.nickname} joined the chat!",
                "wire": f"{conn.nickname} joined the chat!",
                "ts": utc_now_iso(),
            }
            self._add_history(new_room, join_msg)
            new_users = self.get_users_snapshot(new_room)
            new_history = json.loads(json.dumps(list(self.history.get(new_room, ()))))
            new_topic = self.room_topics.get(new_room, "")
            rooms_snapshot = self.get_rooms_snapshot()

        if old_room_exists:
            await self.broadcast_room(old_room, leave_msg)
            await self.broadcast_room(
                old_room, {"type": "presence", "room": old_room, "users": old_users}
            )

        await self.send_json(
            conn.websocket,
            {
                "type": "room_joined",
                "room": new_room,
                "topic": new_topic,
                "nickname": conn.nickname,
                "users": new_users,
                "rooms": rooms_snapshot,
                "history": new_history,
                "ts": utc_now_iso(),
            },
        )
        await self.broadcast_room(new_room, join_msg, exclude_id=client_id)
        await self.broadcast_room(
            new_room,
            {"type": "presence", "room": new_room, "users": new_users},
            exclude_id=client_id,
        )
        await self.broadcast_rooms_update()

    async def rename(self, client_id: str, desired_nick: str) -> None:
        async with self.lock:
            conn = self.clients.get(client_id)
            if not conn:
                return
            old_nick = conn.nickname
            new_nick = self._unique_nickname(
                conn.room, sanitize_nickname(desired_nick), exclude_id=client_id
            )
            if new_nick == old_nick:
                return
            conn.nickname = new_nick
            sys_msg = {
                "id": uuid.uuid4().hex[:12],
                "type": "system",
                "room": conn.room,
                "text": f"{old_nick} is now known as {new_nick}.",
                "wire": f"NICK {old_nick} -> {new_nick}",
                "ts": utc_now_iso(),
            }
            self._add_history(conn.room, sys_msg)
            users = self.get_users_snapshot(conn.room)
            room = conn.room

        await self.send_json(
            conn.websocket,
            {"type": "nick_changed", "nickname": new_nick, "ts": utc_now_iso()},
        )
        await self.broadcast_room(room, sys_msg)
        await self.broadcast_room(room, {"type": "presence", "room": room, "users": users})

    async def handle_chat(
        self, client_id: str, raw_text: Any, reply_to_id: Any = None
    ) -> None:
        if not isinstance(raw_text, str):
            return
        text = raw_text.replace("\r\n", "\n").strip()
        if not text:
            return
        if len(text) > MAX_MESSAGE_LEN:
            text = text[:MAX_MESSAGE_LEN]

        now = time.monotonic()
        async with self.lock:
            conn = self.clients.get(client_id)
            if not conn:
                return
            if now - conn.last_chat_at < MIN_CHAT_INTERVAL_S:
                await self.send_json(
                    conn.websocket,
                    {"type": "error", "message": "You're sending messages too quickly."},
                )
                return
            conn.last_chat_at = now
            was_typing = conn.is_typing
            conn.is_typing = False

            reply_snapshot: dict[str, str] | None = None
            if isinstance(reply_to_id, str) and reply_to_id:
                parent = self._find_message(conn.room, reply_to_id)
                if parent and parent.get("type") == "chat":
                    snippet = parent["text"].replace("\n", " ")
                    if len(snippet) > 90:
                        snippet = snippet[:87] + "..."
                    reply_snapshot = {
                        "id": parent["id"],
                        "nickname": parent["nickname"],
                        "text": snippet,
                    }

            msg = {
                "id": uuid.uuid4().hex[:12],
                "type": "chat",
                "room": conn.room,
                "client_id": conn.client_id,
                "nickname": conn.nickname,
                "color": conn.color,
                "text": text,
                "reply_to": reply_snapshot,
                "reactions": {},
                "wire": f"{conn.nickname}: {text.splitlines()[0][:120]}",
                "ts": utc_now_iso(),
            }
            self._add_history(conn.room, msg)
            room = conn.room
            nickname = conn.nickname

        await self.broadcast_room(room, msg)
        if was_typing:
            await self.broadcast_room(
                room,
                {
                    "type": "typing",
                    "room": room,
                    "client_id": client_id,
                    "nickname": nickname,
                    "is_typing": False,
                },
                exclude_id=client_id,
            )

    async def handle_typing(self, client_id: str, is_typing: bool) -> None:
        async with self.lock:
            conn = self.clients.get(client_id)
            if not conn:
                return
            if conn.is_typing == is_typing:
                return
            conn.is_typing = is_typing
            room = conn.room
            nickname = conn.nickname
        await self.broadcast_room(
            room,
            {
                "type": "typing",
                "room": room,
                "client_id": client_id,
                "nickname": nickname,
                "is_typing": is_typing,
            },
            exclude_id=client_id,
        )

    async def handle_react(self, client_id: str, message_id: Any, emoji: Any) -> None:
        if not isinstance(message_id, str) or emoji not in ALLOWED_EMOJIS:
            return
        async with self.lock:
            conn = self.clients.get(client_id)
            if not conn:
                return
            msg = self._find_message(conn.room, message_id)
            if not msg or msg.get("type") != "chat":
                return
            reactions: dict[str, list[str]] = msg.setdefault("reactions", {})
            reactors = reactions.setdefault(emoji, [])
            if client_id in reactors:
                reactors.remove(client_id)
                if not reactors:
                    reactions.pop(emoji, None)
            else:
                reactors.append(client_id)
            room = conn.room
            snapshot = {k: list(v) for k, v in reactions.items()}

        await self.broadcast_room(
            room,
            {
                "type": "reaction_update",
                "room": room,
                "message_id": message_id,
                "reactions": snapshot,
            },
        )

    async def disconnect(self, client_id: str) -> None:
        async with self.lock:
            conn = self.clients.pop(client_id, None)
            if not conn:
                return
            room = conn.room
            members = self.room_clients.get(room)
            if members is not None:
                members.discard(client_id)
            leave_msg = {
                "id": uuid.uuid4().hex[:12],
                "type": "system",
                "room": room,
                "text": f"{conn.nickname} left the chat.",
                "wire": f"{conn.nickname} left the chat.",
                "ts": utc_now_iso(),
            }
            if room in DEFAULT_ROOMS or members:
                self._add_history(room, leave_msg)
                users_snapshot = self.get_users_snapshot(room)
                room_exists = True
            else:
                self.room_clients.pop(room, None)
                self.room_topics.pop(room, None)
                self.history.pop(room, None)
                users_snapshot = []
                room_exists = False

        if room_exists:
            await self.broadcast_room(room, leave_msg)
            await self.broadcast_room(
                room, {"type": "presence", "room": room, "users": users_snapshot}
            )
        await self.broadcast_rooms_update()


hub = ChatHub()


@app.get("/api/health")
async def health() -> dict[str, Any]:
    async with hub.lock:
        active_connections = len(hub.clients)
        rooms = hub.get_rooms_snapshot()
    return {
        "status": "ok",
        "service": "pychat-fastapi-websocket",
        "uptime_seconds": round(time.monotonic() - START_TIME, 1),
        "active_connections": active_connections,
        "room_count": len(rooms),
    }


@app.get("/api/rooms")
async def list_rooms() -> dict[str, Any]:
    async with hub.lock:
        return {"rooms": hub.get_rooms_snapshot()}


@app.get("/api/source/{filename}", response_class=PlainTextResponse)
async def get_original_source(filename: str) -> PlainTextResponse:
    if filename not in ALLOWED_SOURCE_FILES:
        raise HTTPException(status_code=404, detail="Source file not found")
    target = BASE_DIR / filename
    if not target.is_file():
        raise HTTPException(status_code=404, detail="Source file missing")
    return PlainTextResponse(target.read_text(encoding="utf-8"))


@app.get("/favicon.ico", include_in_schema=False)
async def favicon() -> RedirectResponse:
    return RedirectResponse("/favicon.svg", status_code=307)


@app.websocket("/api/ws")
async def websocket_chat(websocket: WebSocket) -> None:
    await websocket.accept()
    conn: ClientConnection | None = None

    # Mirror the original TCP server.py handshake by asking for NICK first.
    await hub.send_json(
        websocket,
        {"type": "nick_request", "wire": "NICK", "ts": utc_now_iso()},
    )

    try:
        while True:
            raw = await websocket.receive_text()
            if len(raw.encode("utf-8")) > MAX_RAW_PAYLOAD_BYTES:
                await hub.send_json(
                    websocket, {"type": "error", "message": "Payload too large."}
                )
                continue

            try:
                data = json.loads(raw)
            except json.JSONDecodeError:
                await hub.send_json(
                    websocket, {"type": "error", "message": "Invalid JSON message."}
                )
                continue

            if not isinstance(data, dict):
                continue

            msg_type = data.get("type")

            if msg_type == "ping":
                await hub.send_json(
                    websocket,
                    {
                        "type": "pong",
                        "t": data.get("t"),
                        "server_ts": utc_now_iso(),
                    },
                )
                continue

            if conn is None:
                if msg_type == "join":
                    conn = await hub.join(
                        websocket,
                        desired_nick=data.get("nickname", "Guest"),
                        requested_room=data.get("room", "general"),
                        color=data.get("color", "#10b981"),
                    )
                    if conn is None:
                        await hub.send_json(
                            websocket,
                            {"type": "error", "message": "Server is currently full."},
                        )
                        await websocket.close(code=1013)
                        return
                else:
                    await hub.send_json(
                        websocket,
                        {"type": "nick_request", "wire": "NICK", "ts": utc_now_iso()},
                    )
                continue

            if msg_type == "chat":
                await hub.handle_chat(
                    conn.client_id, data.get("text"), data.get("reply_to")
                )
            elif msg_type == "typing":
                await hub.handle_typing(conn.client_id, bool(data.get("is_typing")))
            elif msg_type == "react":
                await hub.handle_react(
                    conn.client_id, data.get("message_id"), data.get("emoji")
                )
            elif msg_type == "switch_room":
                await hub.switch_room(conn.client_id, data.get("room", "general"))
            elif msg_type == "nick":
                await hub.rename(conn.client_id, data.get("nickname", conn.nickname))
    except WebSocketDisconnect:
        pass
    except Exception:
        pass
    finally:
        if conn is not None:
            await hub.disconnect(conn.client_id)


# Mount the static frontend last so API and WebSocket routes always take priority.
app.frontend("/", directory=str(WEB_DIR), check_dir=False)
