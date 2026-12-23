"""Run the local Gemini Live call tester."""

import json
import os
import re
import sqlite3
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import quote
from urllib.request import Request, urlopen

import live_store


HOST = "127.0.0.1"
PORT = 8765
API_BASE = "https://generativelanguage.googleapis.com/v1beta/interactions"
PAGE = Path(__file__).with_name("index.html")
ENV_FILE = PAGE.with_name(".env")
ASSETS = {
    "/": (PAGE, "text/html; charset=utf-8"),
    "/app.js": (PAGE.with_name("app.js"), "text/javascript; charset=utf-8"),
}
CONVERSATION_PATH = re.compile(r"/conversations/([0-9a-f]{32})")


def get_api_key():
    api_key = os.environ.get("GEMINI_API_KEY", "").strip()
    if api_key:
        return api_key

    try:
        lines = ENV_FILE.read_text(encoding="utf-8-sig").splitlines()
    except FileNotFoundError:
        return ""

    for line in lines:
        name, separator, value = line.partition("=")
        if separator and name.strip() == "GEMINI_API_KEY":
            api_key = value.partition("#")[0].strip()
            if api_key.startswith(('"', "'")) and api_key.endswith(api_key[0]):
                api_key = api_key[1:-1].strip()

    return api_key


def gemini_post(url, payload, api_key):
    request = Request(
        url,
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json", "x-goog-api-key": api_key},
    )
    with urlopen(request, timeout=15) as response:
        return json.load(response)


class LiveHandler(BaseHTTPRequestHandler):
    def local_host(self):
        host = self.headers.get("Host")
        port = self.server.server_port
        return host if host in {f"{HOST}:{port}", f"localhost:{port}"} else None

    def local_origin(self):
        host = self.local_host()
        return host is not None and self.headers.get("Origin") == f"http://{host}"

    def send_content(self, status, content, content_type):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(content)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        try:
            self.wfile.write(content)
        except (BrokenPipeError, ConnectionResetError):
            pass  # The browser closed or cancelled the request.

    def send_json(self, status, payload):
        self.send_content(status, json.dumps(payload).encode("utf-8"), "application/json")

    def do_GET(self):
        if not self.local_host():
            self.send_json(403, {"error": "Open the app from its local address."})
            return
        if self.path in ASSETS:
            file, content_type = ASSETS[self.path]
            self.send_content(200, file.read_bytes(), content_type)
            return
        match = CONVERSATION_PATH.fullmatch(self.path)
        try:
            if self.path == "/config":
                self.send_json(200, {"defaults": live_store.DEFAULTS})
            elif self.path == "/conversations":
                self.send_json(200, live_store.read_conversations())
            elif match:
                record = live_store.read_conversations(match.group(1))
                if record is not None:
                    self.send_json(200, record)
                else:
                    self.send_json(404, {"error": "Conversation not found."})
            else:
                self.send_json(404, {"error": "Unknown route."})
        except sqlite3.Error:
            self.send_json(503, {"error": "Could not read the local conversation database."})

    def do_POST(self):
        match = CONVERSATION_PATH.fullmatch(self.path)
        if self.path != "/session" and not match:
            self.send_json(404, {"error": "Unknown route."})
            return

        if not self.local_origin():
            self.send_json(403, {"error": "Open the app from its local address."})
            return

        try:
            length = int(self.headers.get("Content-Length", "0"))
            if not 0 < length <= 2 * 1024 * 1024:
                raise ValueError("Invalid request size")
            payload = json.loads(self.rfile.read(length))
            if not isinstance(payload, dict):
                raise ValueError("Expected a JSON object")
        except ValueError:
            self.send_json(400, {"error": "Expected a valid JSON request."})
            return

        if match:
            try:
                stats = live_store.save_conversation(match.group(1), payload)
                if stats is not None:
                    self.send_json(200, {"stats": stats})
                else:
                    self.send_json(404, {"error": "Conversation not found."})
            except ValueError as error:
                self.send_json(400, {"error": str(error)})
            except sqlite3.Error:
                self.send_json(503, {"error": "Could not save to the local conversation database."})
            return

        self.start_session(payload)

    def do_DELETE(self):
        match = CONVERSATION_PATH.fullmatch(self.path)
        if match is None:
            self.send_json(404, {"error": "Unknown route."})
            return
        if not self.local_origin():
            self.send_json(403, {"error": "Open the app from its local address."})
            return
        try:
            deleted = live_store.delete_conversation(match.group(1))
        except sqlite3.Error:
            self.send_json(503, {"error": "Could not delete the saved call. Try again."})
            return
        if deleted:
            self.send_json(200, {"deleted": True})
        else:
            self.send_json(404, {"error": "Conversation not found."})

    def start_session(self, payload):
        offer = payload.get("offer_sdp")
        if not isinstance(offer, str) or len(offer) > 32768 or not offer.startswith("v=0\r\n"):
            self.send_json(400, {"error": "Expected a WebRTC offer."})
            return
        try:
            settings = live_store.session_settings(payload.get("settings", {}))
        except ValueError as error:
            self.send_json(400, {"error": str(error)})
            return

        try:
            api_key = get_api_key()
        except (OSError, UnicodeError):
            self.send_json(503, {"error": "Could not read the .env file next to start.py."})
            return
        if not api_key:
            self.send_json(503, {"error": "Add GEMINI_API_KEY to the .env file next to start.py."})
            return

        try:
            interaction = gemini_post(API_BASE, live_store.gemini_config(settings), api_key)
            interaction_id = quote(interaction["id"], safe="")
            answer = gemini_post(
                f"{API_BASE}/{interaction_id}:webrtc", {"offer_sdp": offer}, api_key
            )["answer_sdp"]
            if not isinstance(answer, str) or not answer:
                raise ValueError("Missing WebRTC answer")
        except HTTPError as error:
            with error:
                if error.code in (401, 403):
                    message = "Check your Gemini API key and its project permissions."
                elif error.code == 429:
                    message = "Gemini's quota was reached. Check your project's limits."
                elif error.code == 400:
                    message = "Gemini rejected the session settings or audio offer. Check the voice, language and model."
                else:
                    message = "Gemini could not start the voice session."
            self.send_json(502, {"error": f"{message} (HTTP {error.code})"})
            return
        except (OSError, ValueError, TypeError, KeyError):
            self.send_json(502, {"error": "Could not get a WebRTC answer from Gemini."})
            return

        try:
            conversation_id = live_store.create_conversation(settings)
        except sqlite3.Error:
            self.send_json(503, {"error": "Could not create a record in the local conversation database."})
            return
        self.send_json(200, {"answer_sdp": answer, "id": conversation_id})


if __name__ == "__main__":
    live_store.initialize()
    with ThreadingHTTPServer((HOST, PORT), LiveHandler) as server:
        print(f"Open http://{HOST}:{PORT} to talk with Gemini.", flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass
