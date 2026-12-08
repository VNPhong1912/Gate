#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
CỔNG (Zero-Storage Ephemeral File & Text Portal)
Không tài khoản · Không cài đặt · Không lưu trữ 1 byte file nào trên ổ cứng server.
Hỗ trợ cả mạng Wi-Fi/LAN nội bộ lẫn Internet/4G toàn cầu qua Cloudflare Quick Tunnel (--tunnel).
"""

import atexit
import json
import mimetypes
import os
import queue
import random
import re
import socket
import subprocess
import sys
import threading
import time
import urllib.parse
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

PORT = int(os.environ.get("PORT", "3000"))
BASE_DIR = Path(__file__).resolve().parent
PUBLIC_DIR = BASE_DIR / "public"

state_lock = threading.RLock()
rooms = {}             # room_id -> dict
active_transfers = {}  # transfer_id -> dict
tunnel_state = {
    "publicUrl": os.environ.get("PUBLIC_URL") or None,
    "process": None,
}


def get_lan_ips():
    """Tìm địa chỉ IP mạng nội bộ (Wi-Fi/LAN) chính xác nhất để tạo mã QR cho điện thoại."""
    ips = []
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("8.8.8.8", 80))
        primary = s.getsockname()[0]
        s.close()
        if primary and not primary.startswith("127."):
            ips.append(primary)
    except Exception:
        pass

    try:
        _, _, addr_list = socket.gethostbyname_ex(socket.gethostname())
        for ip in addr_list:
            if not ip.startswith("127.") and ip not in ips:
                ips.append(ip)
    except Exception:
        pass

    def score(ip):
        if ip.startswith("192.168."):
            return 0
        if ip.startswith("10."):
            return 1
        return 2

    ips.sort(key=lambda x: (0 if ips and x == ips[0] and not x.startswith("172.") else 1, score(x)))
    return ips


def generate_room_code():
    with state_lock:
        for _ in range(60):
            code = str(random.randint(1000, 9999))
            if code not in rooms:
                return code
        return str(random.randint(100000, 999999))


def normalize_room_id(raw):
    cleaned = re.sub(r"[^a-z0-9\-_]", "", str(raw or "").strip().lower())[:24]
    return cleaned or generate_room_code()


def get_or_create_room(room_id):
    with state_lock:
        room = rooms.get(room_id)
        if not room:
            room = {
                "id": room_id,
                "locked": False,
                "burnAfterRead": True,
                "peers": {},
                "items": {},
            }
            rooms[room_id] = room
        return room


def detect_device(ua_raw=""):
    ua = ua_raw.lower()
    if "iphone" in ua:
        return "iPhone", "phone"
    if "ipad" in ua:
        return "iPad", "tablet"
    if "android" in ua:
        return "Điện thoại Android", "phone"
    if "macintosh" in ua or "mac os" in ua:
        return "Máy Mac", "desktop"
    if "windows" in ua:
        return "Máy tính Windows", "desktop"
    if "linux" in ua:
        return "Máy tính Linux", "desktop"
    return "Thiết bị Web", "desktop"


def serialize_room(room):
    with state_lock:
        return {
            "id": room["id"],
            "locked": room["locked"],
            "burnAfterRead": room["burnAfterRead"],
            "peers": [
                {
                    "id": p["id"],
                    "name": p["name"],
                    "deviceType": p["deviceType"],
                    "joinedAt": p["joinedAt"],
                }
                for p in room["peers"].values()
            ],
            "items": [
                {
                    "id": it["id"],
                    "kind": it["kind"],
                    "ownerId": it["ownerId"],
                    "ownerName": it["ownerName"],
                    "name": it["name"],
                    "size": it["size"],
                    "mime": it["mime"],
                    "text": it.get("text") if it["kind"] == "text" else None,
                    "status": it["status"],
                    "downloads": it["downloads"],
                    "createdAt": it["createdAt"],
                }
                for it in room["items"].values()
            ],
        }


def send_sse(peer, event_name, payload):
    msg = f"event: {event_name}\ndata: {json.dumps(payload, ensure_ascii=False)}\n\n".encode("utf-8")
    with peer["write_lock"]:
        if not peer["alive"]:
            return False
        try:
            peer["wfile"].write(msg)
            peer["wfile"].flush()
            return True
        except Exception:
            peer["alive"] = False
            return False


def broadcast_room(room, event_name, payload, exclude_peer_id=None):
    with state_lock:
        peers = list(room["peers"].values())
    for p in peers:
        if exclude_peer_id and p["id"] == exclude_peer_id:
            continue
        send_sse(p, event_name, payload)


def broadcast_all_rooms(event_name, payload):
    with state_lock:
        all_rooms = list(rooms.values())
    for room in all_rooms:
        broadcast_room(room, event_name, payload)


def broadcast_room_state(room):
    snapshot = serialize_room(room)
    broadcast_room(room, "room_state", snapshot)


def cleanup_peer(room_id, peer_obj):
    peer_id = peer_obj["id"]
    peer_obj["alive"] = False
    to_abort = []

    with state_lock:
        room = rooms.get(room_id)
        if not room:
            return
        if room["peers"].get(peer_id) is not peer_obj:
            return

        del room["peers"][peer_id]

        dead_items = [
            item_id
            for item_id, it in room["items"].items()
            if it["ownerId"] == peer_id and it["kind"] == "file"
        ]
        for item_id in dead_items:
            del room["items"][item_id]

        for tf_id, tf in list(active_transfers.items()):
            if tf["senderPeerId"] == peer_id or tf["receiverPeerId"] == peer_id:
                to_abort.append(tf)
                active_transfers.pop(tf_id, None)

        if not room["peers"]:
            rooms.pop(room_id, None)
            room_to_notify = None
        else:
            if len(room["peers"]) < 2 and room["locked"]:
                room["locked"] = False
            room_to_notify = room

    for tf in to_abort:
        tf["aborted"] = True
        try:
            tf["queue"].put_nowait(None)
        except Exception:
            pass

    if room_to_notify:
        broadcast_room_state(room_to_notify)


def encode_content_disposition(filename):
    safe_ascii = re.sub(r"[^\x20-\x7E]", "_", filename).replace('"', "_").replace("\\", "_")
    if not safe_ascii.strip("_"):
        safe_ascii = "download"
    utf8_quoted = urllib.parse.quote(filename, safe="")
    return f"attachment; filename=\"{safe_ascii}\"; filename*=UTF-8''{utf8_quoted}"


def iter_request_chunks(rfile, headers, block_size=65536):
    """
    Đọc luồng dữ liệu HTTP/1.1 hỗ trợ cả hai chế độ:
    - Content-Length tiêu chuẩn (trình duyệt gửi trực tiếp)
    - Transfer-Encoding: chunked (khi đi xuyên qua Cloudflare HTTP/2 Tunnel)
    """
    te = headers.get("Transfer-Encoding", "").lower()
    if "chunked" in te:
        while True:
            line = rfile.readline(65536)
            if not line:
                break
            head = line.split(b";", 1)[0].strip()
            if not head:
                continue
            chunk_len = int(head, 16)
            if chunk_len == 0:
                # Đọc hết dòng trống kết thúc chunked stream
                while True:
                    trailer = rfile.readline(65536)
                    if not trailer or trailer in (b"\r\n", b"\n"):
                        break
                break
            rem = chunk_len
            while rem > 0:
                piece = rfile.read(min(block_size, rem))
                if not piece:
                    return
                rem -= len(piece)
                yield piece
            # Bỏ qua \r\n cuối mỗi chunk
            crlf = rfile.read(2)
            if crlf == b"\n":
                pass
    else:
        remaining = int(headers.get("Content-Length", "0"))
        while remaining > 0:
            piece = rfile.read(min(block_size, remaining))
            if not piece:
                break
            remaining -= len(piece)
            yield piece


def start_cloudflare_tunnel():
    """Khởi chạy cloudflared Quick Tunnel và tự động lấy link https://*.trycloudflare.com."""
    candidates = [
        str(BASE_DIR / "cloudflared.exe"),
        str(BASE_DIR / "cloudflared"),
        "cloudflared",
    ]
    exe_path = None
    for c in candidates:
        if os.path.isfile(c):
            exe_path = c
            break
    if not exe_path:
        exe_path = "cloudflared"

    print("[Tunnel] Đang mở đường hầm Cloudflare Internet (HTTPS)...")
    try:
        proc = subprocess.Popen(
            [exe_path, "tunnel", "--url", f"http://127.0.0.1:{PORT}", "--no-autoupdate"],
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            encoding="utf-8",
            errors="replace",
        )
    except FileNotFoundError:
        print("[Tunnel] Chưa tìm thấy cloudflared.exe trong thư mục dự án.")
        return

    tunnel_state["process"] = proc
    atexit.register(lambda: proc.terminate() if proc.poll() is None else None)

    url_pattern = re.compile(r"(https://[a-zA-Z0-9\-]+\.trycloudflare\.com)")

    def reader():
        for line in proc.stdout:
            m = url_pattern.search(line)
            if m and not tunnel_state["publicUrl"]:
                pub_url = m.group(1)
                tunnel_state["publicUrl"] = pub_url
                try:
                    (BASE_DIR / "tunnel_url.txt").write_text(pub_url, encoding="utf-8")
                except Exception:
                    pass
                print("\n========================================================")
                print("  ĐƯỜNG HẦM INTERNET / 4G (CLOUDFLARE) ĐÃ THÔNG!")
                print(f"  Link toàn cầu: {pub_url}")
                print("  (Màn hình QR trên trình duyệt đã tự chuyển sang link này)")
                print("========================================================\n")
                broadcast_all_rooms("tunnel_ready", {"publicUrl": pub_url})

    threading.Thread(target=reader, daemon=True).start()


class PortalThreadingServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True


class PortalHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        if "/api/upload/" in self.path or "/api/download/" in self.path:
            print(f"[Stream] {self.address_string()} - {fmt % args}")

    def send_json(self, status, data):
        raw = json.dumps(data, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(raw)

    def send_text_error(self, status, message):
        raw = message.encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "text/plain; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(raw)

    def read_json_body(self, max_bytes=65536):
        buf = bytearray()
        for piece in iter_request_chunks(self.rfile, self.headers, block_size=16384):
            buf.extend(piece)
            if len(buf) > max_bytes:
                raise ValueError("Dữ liệu gửi lên vượt giới hạn cho phép.")
        return json.loads(buf.decode("utf-8")) if buf else {}

    def do_HEAD(self):
        parsed = urllib.parse.urlparse(self.path)
        if parsed.path == "/healthz":
            self.send_response(200)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", "15")
            self.send_header("Connection", "close")
            self.end_headers()
            return
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Connection", "close")
        self.end_headers()

    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        pathname = parsed.path
        query = urllib.parse.parse_qs(parsed.query)

        if pathname == "/healthz":
            return self.send_json(200, {"status": "ok"})

        if pathname == "/api/info":
            lan_ips = get_lan_ips()
            return self.send_json(
                200,
                {
                    "port": PORT,
                    "lanIps": lan_ips,
                    "primaryLanIp": lan_ips[0] if lan_ips else None,
                    "publicUrl": tunnel_state["publicUrl"],
                    "suggestedRoom": generate_room_code(),
                },
            )

        if pathname == "/api/new-code":
            return self.send_json(200, {"code": generate_room_code()})

        if pathname == "/api/events":
            return self.handle_sse(query)

        if pathname.startswith("/api/download/"):
            item_id = urllib.parse.unquote(pathname[len("/api/download/"):])
            return self.handle_download_stream(item_id, query)

        return self.serve_static(pathname)

    def do_POST(self):
        parsed = urllib.parse.urlparse(self.path)
        pathname = parsed.path

        if pathname == "/api/action":
            return self.handle_action()

        if pathname.startswith("/api/upload/"):
            transfer_id = urllib.parse.unquote(pathname[len("/api/upload/"):])
            return self.handle_upload_stream(transfer_id)

        return self.send_text_error(405, "Method Not Allowed")

    def handle_sse(self, query):
        room_id = normalize_room_id((query.get("room") or [""])[0])
        peer_id = str((query.get("peer") or [str(uuid.uuid4())])[0])[:40]
        custom_label = str((query.get("label") or [""])[0]).strip()[:28]

        with state_lock:
            existing = rooms.get(room_id)
            if (
                existing
                and existing["locked"]
                and peer_id not in existing["peers"]
                and len(existing["peers"]) >= 2
            ):
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream; charset=utf-8")
                self.send_header("Cache-Control", "no-cache, no-transform")
                self.send_header("Connection", "close")
                self.end_headers()
                payload = json.dumps(
                    {
                        "roomId": room_id,
                        "reason": "Cổng này đang bật khóa chốt 1-1 bởi 2 thiết bị bên trong.",
                    },
                    ensure_ascii=False,
                )
                self.wfile.write(f"event: room_rejected\ndata: {payload}\n\n".encode("utf-8"))
                self.wfile.flush()
                return

            room = get_or_create_room(room_id)
            old_peer = room["peers"].get(peer_id)
            if old_peer:
                old_peer["alive"] = False

            dev_name, dev_type = detect_device(self.headers.get("User-Agent", ""))
            short_tag = peer_id[-3:].upper()
            peer_name = custom_label or f"{dev_name} · {short_tag}"

            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream; charset=utf-8")
            self.send_header("Cache-Control", "no-cache, no-transform")
            self.send_header("Connection", "keep-alive")
            self.send_header("X-Accel-Buffering", "no")
            self.end_headers()
            # Đẩy 2KB padding ban đầu để Cloudflare Edge xả thẳng buffer SSE không giữ trễ
            self.wfile.write((": " + (" " * 2048) + "\n\n").encode("utf-8"))
            self.wfile.flush()

            peer_obj = {
                "id": peer_id,
                "name": peer_name,
                "deviceType": dev_type,
                "joinedAt": int(time.time() * 1000),
                "wfile": self.wfile,
                "write_lock": threading.Lock(),
                "alive": True,
            }
            room["peers"][peer_id] = peer_obj

        send_sse(
            peer_obj,
            "connected",
            {
                "peerId": peer_id,
                "peerName": peer_name,
                "roomId": room_id,
                "publicUrl": tunnel_state["publicUrl"],
            },
        )
        broadcast_room_state(room)

        try:
            while peer_obj["alive"]:
                time.sleep(15)
                if not peer_obj["alive"]:
                    break
                with peer_obj["write_lock"]:
                    self.wfile.write(b": ping\n\n")
                    self.wfile.flush()
        except Exception:
            pass
        finally:
            cleanup_peer(room_id, peer_obj)

    def handle_action(self):
        try:
            body = self.read_json_body()
        except Exception as exc:
            return self.send_json(400, {"error": str(exc)})

        room_id = normalize_room_id(body.get("roomId"))
        peer_id = str(body.get("peerId") or "")
        action_type = body.get("type")

        with state_lock:
            room = rooms.get(room_id)
            if not room or peer_id not in room["peers"]:
                return self.send_json(404, {"error": "Phiên kết nối cổng đã đóng, đang tự kết nối lại..."})
            peer = room["peers"][peer_id]

            if action_type == "announce_files":
                files = body.get("files") or []
                created_ids = []
                new_notifications = []
                for f in files[:30]:
                    item_id = str(f.get("id") or uuid.uuid4())[:40]
                    item = {
                        "id": item_id,
                        "kind": "file",
                        "ownerId": peer_id,
                        "ownerName": peer["name"],
                        "name": str(f.get("name") or "file")[:220],
                        "size": max(0, int(f.get("size") or 0)),
                        "mime": str(f.get("mime") or "application/octet-stream")[:120],
                        "status": "waiting",
                        "downloads": 0,
                        "createdAt": int(time.time() * 1000),
                    }
                    room["items"][item_id] = item
                    created_ids.append(item_id)
                    new_notifications.append(item)

                for item in new_notifications:
                    broadcast_room(
                        room,
                        "new_item",
                        {
                            "id": item["id"],
                            "kind": "file",
                            "ownerId": item["ownerId"],
                            "ownerName": item["ownerName"],
                            "name": item["name"],
                            "size": item["size"],
                        },
                        exclude_peer_id=peer_id,
                    )
                broadcast_room_state(room)
                return self.send_json(200, {"ok": True, "createdIds": created_ids})

            if action_type == "send_text":
                text = str(body.get("text") or "").strip()[:20000]
                if not text:
                    return self.send_json(400, {"error": "Nội dung trống"})
                item_id = str(uuid.uuid4())
                room["items"][item_id] = {
                    "id": item_id,
                    "kind": "text",
                    "ownerId": peer_id,
                    "ownerName": peer["name"],
                    "name": "Đoạn chữ / Đường dẫn",
                    "size": len(text.encode("utf-8")),
                    "mime": "text/plain",
                    "text": text,
                    "status": "waiting",
                    "downloads": 0,
                    "createdAt": int(time.time() * 1000),
                }
                broadcast_room_state(room)
                return self.send_json(200, {"ok": True, "itemId": item_id})

            if action_type == "remove_item":
                item_id = str(body.get("itemId") or "")
                room["items"].pop(item_id, None)
                broadcast_room_state(room)
                return self.send_json(200, {"ok": True})

            if action_type == "clear_all":
                room["items"].clear()
                broadcast_room_state(room)
                return self.send_json(200, {"ok": True})

            if action_type == "update_settings":
                if isinstance(body.get("locked"), bool):
                    if body["locked"] and len(room["peers"]) < 2:
                        return self.send_json(
                            400,
                            {"error": "Cần có ít nhất 2 thiết bị trong cổng mới khóa chốt 1-1 được."},
                        )
                    room["locked"] = body["locked"]
                if isinstance(body.get("burnAfterRead"), bool):
                    room["burnAfterRead"] = body["burnAfterRead"]
                broadcast_room_state(room)
                return self.send_json(200, {"ok": True})

        return self.send_json(400, {"error": "Hành động không hợp lệ"})

    def handle_download_stream(self, item_id, query):
        room_id = normalize_room_id((query.get("room") or [""])[0])
        receiver_peer_id = str((query.get("peer") or [""])[0])

        with state_lock:
            room = rooms.get(room_id)
            if not room:
                return self.send_text_error(404, "Cổng này đã đóng.")
            item = room["items"].get(item_id)
            if not item or item["kind"] != "file":
                return self.send_text_error(404, "File không còn trên cổng hoặc đã được lấy xong.")
            sender_peer = room["peers"].get(item["ownerId"])
            if not sender_peer or not sender_peer["alive"]:
                room["items"].pop(item_id, None)
                broadcast_room_state(room)
                return self.send_text_error(410, "Máy giữ file gốc đã rời khỏi cổng.")

            transfer_id = str(uuid.uuid4())
            chunk_queue = queue.Queue(maxsize=16)
            started_event = threading.Event()
            tf = {
                "transferId": transfer_id,
                "roomId": room_id,
                "itemId": item_id,
                "item": item,
                "senderPeerId": item["ownerId"],
                "receiverPeerId": receiver_peer_id,
                "queue": chunk_queue,
                "started_event": started_event,
                "aborted": False,
            }
            active_transfers[transfer_id] = tf
            item["status"] = "streaming"
            receiver_name = room["peers"].get(receiver_peer_id, {}).get("name", "Thiết bị nhận")

        broadcast_room_state(room)
        send_sse(
            sender_peer,
            "pull_file",
            {
                "transferId": transfer_id,
                "itemId": item_id,
                "receiverName": receiver_name,
            },
        )

        if not started_event.wait(timeout=20.0) or tf["aborted"]:
            with state_lock:
                active_transfers.pop(transfer_id, None)
                if room_id in rooms and item_id in rooms[room_id]["items"]:
                    rooms[room_id]["items"][item_id]["status"] = "waiting"
            broadcast_room_state(room)
            return self.send_text_error(
                504,
                "Máy giữ file chưa phản hồi. Hãy đảm bảo trình duyệt ở máy gửi vẫn đang mở.",
            )

        self.send_response(200)
        self.send_header("Content-Type", item["mime"] or "application/octet-stream")
        self.send_header("Content-Disposition", encode_content_disposition(item["name"]))
        if item["size"] >= 0:
            self.send_header("Content-Length", str(item["size"]))
        self.send_header("Cache-Control", "no-store, no-transform")
        self.send_header("X-Accel-Buffering", "no")
        self.send_header("Connection", "close")
        self.end_headers()

        try:
            while True:
                chunk = chunk_queue.get(timeout=45.0)
                if chunk is None:
                    break
                self.wfile.write(chunk)
                self.wfile.flush()
        except Exception:
            tf["aborted"] = True
            try:
                while not chunk_queue.empty():
                    chunk_queue.get_nowait()
            except Exception:
                pass
        finally:
            with state_lock:
                active_transfers.pop(transfer_id, None)

    def handle_upload_stream(self, transfer_id):
        with state_lock:
            tf = active_transfers.get(transfer_id)
        if not tf:
            return self.send_json(404, {"error": "Phiên nhận đã đóng hoặc hết hạn"})

        room_id = tf["roomId"]
        item = tf["item"]
        chunk_queue = tf["queue"]

        tf["started_event"].set()

        transferred = 0
        start_time = time.time()
        last_notify = 0.0

        try:
            for chunk in iter_request_chunks(self.rfile, self.headers, block_size=65536):
                if tf["aborted"]:
                    break
                transferred += len(chunk)

                while not tf["aborted"]:
                    try:
                        chunk_queue.put(chunk, timeout=1.0)
                        break
                    except queue.Full:
                        continue

                now = time.time()
                if now - last_notify >= 0.14:
                    last_notify = now
                    elapsed = max(0.05, now - start_time)
                    speed_bps = int(transferred / elapsed)
                    with state_lock:
                        room = rooms.get(room_id)
                    if room:
                        broadcast_room(
                            room,
                            "transfer_progress",
                            {
                                "transferId": transfer_id,
                                "itemId": item["id"],
                                "transferred": transferred,
                                "total": item["size"],
                                "speedBps": speed_bps,
                            },
                        )

            chunk_queue.put(None, timeout=5.0)
        except Exception:
            tf["aborted"] = True
            try:
                chunk_queue.put_nowait(None)
            except Exception:
                pass

        with state_lock:
            room = rooms.get(room_id)
            if room and not tf["aborted"] and transferred >= item["size"]:
                item["downloads"] += 1
                elapsed = max(0.05, time.time() - start_time)
                speed_bps = int(transferred / elapsed)
                burned = room["burnAfterRead"]
                if burned:
                    room["items"].pop(item["id"], None)
                else:
                    item["status"] = "waiting"
            else:
                burned = False
                if room and item["id"] in room["items"]:
                    room["items"][item["id"]]["status"] = "waiting"

        if room:
            if not tf["aborted"] and transferred >= item["size"]:
                broadcast_room(
                    room,
                    "transfer_complete",
                    {
                        "transferId": transfer_id,
                        "itemId": item["id"],
                        "name": item["name"],
                        "transferred": transferred,
                        "total": item["size"],
                        "speedBps": speed_bps,
                        "burned": burned,
                    },
                )
            broadcast_room_state(room)

        return self.send_json(200, {"ok": not tf["aborted"], "transferred": transferred})

    def serve_static(self, pathname):
        rel = "index.html" if pathname in ("/", "") else pathname.lstrip("/")
        target = (PUBLIC_DIR / rel).resolve()
        if not str(target).startswith(str(PUBLIC_DIR.resolve())) or not target.is_file():
            target = PUBLIC_DIR / "index.html"

        if not target.is_file():
            return self.send_text_error(404, "Không tìm thấy giao diện public/index.html")

        ctype, _ = mimetypes.guess_type(str(target))
        if target.suffix == ".js":
            ctype = "application/javascript; charset=utf-8"
        elif target.suffix == ".css":
            ctype = "text/css; charset=utf-8"
        elif target.suffix == ".html":
            ctype = "text/html; charset=utf-8"
        elif target.suffix == ".json":
            ctype = "application/json; charset=utf-8"
        elif target.suffix == ".svg":
            ctype = "image/svg+xml"

        data = target.read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", ctype or "application/octet-stream")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(data)


def main():
    enable_tunnel = "--tunnel" in sys.argv or os.environ.get("TUNNEL") == "1"
    lan_ips = get_lan_ips()
    httpd = PortalThreadingServer(("0.0.0.0", PORT), PortalHandler)
    print("\n========================================================")
    print("  CỔNG CHUYỂN FILE (ZERO-STORAGE) ĐÃ MỞ!")
    print(f"  - Mở trên máy này:     http://localhost:{PORT}")
    if lan_ips:
        print(f"  - Điện thoại cùng WiFi: http://{lan_ips[0]}:{PORT}")
    print("  - Lưu trữ trên ổ cứng:  0 byte (Truyền trực tiếp qua RAM)")
    print("========================================================\n")

    if enable_tunnel:
        start_cloudflare_tunnel()

    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\nĐã đóng Cổng.")
        if tunnel_state["process"] and tunnel_state["process"].poll() is None:
            tunnel_state["process"].terminate()
        httpd.server_close()


if __name__ == "__main__":
    main()
