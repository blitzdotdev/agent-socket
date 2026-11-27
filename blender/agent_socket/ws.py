# A minimal RFC 6455 WebSocket client over `socket` + `ssl`, for the relay
# connection. One thread owns a WebSocket: it sends and receives on it, and
# nothing else touches it (an SSL socket must not be read and written from
# two threads at once).

import base64
import hashlib
import os
import socket
import ssl
import struct
from urllib.parse import urlsplit

_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
# Frames from the relay are a tool call (agent body up to 1 MiB) or a small
# control frame; anything far larger is a broken peer.
MAX_MESSAGE = 16 * 1024 * 1024

OP_CONT, OP_TEXT, OP_BINARY, OP_CLOSE, OP_PING, OP_PONG = 0x0, 0x1, 0x2, 0x8, 0x9, 0xA


class WsClosed(Exception):
    def __init__(self, code=1006, reason=""):
        super().__init__(f"websocket closed ({code}{': ' + reason if reason else ''})")
        self.code = code
        self.reason = reason


class HandshakeError(Exception):
    def __init__(self, status, line):
        super().__init__(f"websocket handshake refused: {line}")
        self.status = status


def tls_context():
    """A verifying TLS context, and where its CA certificates come from.

    Blender's bundled Python may not see the system's CA store (macOS), so
    certifi's bundle is used when Blender ships certifi."""
    try:
        import certifi
        return ssl.create_default_context(cafile=certifi.where()), "certifi"
    except Exception:
        return ssl.create_default_context(), "default"


def _mask(data, key):
    n = len(data)
    if not n:
        return b""
    # XOR as one big integer: C speed, unlike a Python loop over bytes.
    k = (key * (n // 4 + 1))[:n]
    return (int.from_bytes(data, "little") ^ int.from_bytes(k, "little")).to_bytes(n, "little")


class WebSocket:
    def __init__(self, url, timeout=10.0, user_agent="agent-socket-blender"):
        u = urlsplit(url)
        if u.scheme not in ("ws", "wss"):
            raise ValueError(f"not a ws:// or wss:// URL: {url}")
        secure = u.scheme == "wss"
        host = u.hostname
        port = u.port or (443 if secure else 80)
        path = (u.path or "/") + (f"?{u.query}" if u.query else "")
        sock = socket.create_connection((host, port), timeout=timeout)
        try:
            sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
            if secure:
                sock = tls_context()[0].wrap_socket(sock, server_hostname=host)
            key = base64.b64encode(os.urandom(16)).decode()
            host_header = u.netloc.rsplit("@", 1)[-1]
            sock.sendall((
                f"GET {path} HTTP/1.1\r\n"
                f"Host: {host_header}\r\n"
                "Upgrade: websocket\r\n"
                "Connection: Upgrade\r\n"
                f"Sec-WebSocket-Key: {key}\r\n"
                "Sec-WebSocket-Version: 13\r\n"
                f"User-Agent: {user_agent}\r\n"
                "\r\n"
            ).encode())
            buf = b""
            while b"\r\n\r\n" not in buf:
                chunk = sock.recv(4096)
                if not chunk:
                    raise ConnectionError("connection closed during the websocket handshake")
                buf += chunk
                if len(buf) > 65536:
                    raise ConnectionError("websocket handshake response too large")
            head, _, rest = buf.partition(b"\r\n\r\n")
            lines = head.decode("latin-1").split("\r\n")
            parts = lines[0].split(" ", 2)
            if len(parts) < 2 or parts[1] != "101":
                status = int(parts[1]) if len(parts) > 1 and parts[1].isdigit() else 0
                raise HandshakeError(status, lines[0])
            headers = {}
            for line in lines[1:]:
                if ":" in line:
                    k, v = line.split(":", 1)
                    headers[k.strip().lower()] = v.strip()
            accept = base64.b64encode(hashlib.sha1((key + _GUID).encode()).digest()).decode()
            if headers.get("sec-websocket-accept") != accept:
                raise ConnectionError("websocket handshake: bad Sec-WebSocket-Accept")
        except BaseException:
            sock.close()
            raise
        self.sock = sock
        self.buf = bytearray(rest)
        self._frag_op = None
        self._frags = []
        self._frag_len = 0
        self.closed = None  # (code, reason) once a close frame was received

    # ── sending ──────────────────────────────────────────────────────
    def _send(self, opcode, payload, timeout=30.0):
        n = len(payload)
        if n < 126:
            head = struct.pack("!BB", 0x80 | opcode, 0x80 | n)
        elif n < 65536:
            head = struct.pack("!BBH", 0x80 | opcode, 0x80 | 126, n)
        else:
            head = struct.pack("!BBQ", 0x80 | opcode, 0x80 | 127, n)
        key = os.urandom(4)
        self.sock.settimeout(timeout)
        self.sock.sendall(head + key + _mask(payload, key))

    def send_text(self, text):
        self._send(OP_TEXT, text.encode("utf-8"))

    def close(self, code=1000, reason="", wait=0.0):
        """Send a close frame; with `wait`, read until the peer's close frame
        (or the timeout). Returns True when the peer answered the close."""
        acked = self.closed is not None
        try:
            if self.closed is None:
                self._send(OP_CLOSE, struct.pack("!H", code) + reason.encode("utf-8")[:120], timeout=5.0)
            if wait and not acked:
                import time
                end = time.monotonic() + wait
                while time.monotonic() < end:
                    try:
                        self.recv(min(0.2, max(0.01, end - time.monotonic())))
                    except WsClosed:
                        acked = True
                        break
        except OSError:
            pass
        finally:
            try:
                self.sock.close()
            except OSError:
                pass
        return acked

    # ── receiving ────────────────────────────────────────────────────
    def recv(self, timeout):
        """Wait up to `timeout` seconds for data and return the complete text
        messages it finishes (often none). Answers pings. Raises WsClosed when
        the peer closes or the connection is lost."""
        if self.closed is not None:
            raise WsClosed(*self.closed)
        self.sock.settimeout(timeout)
        try:
            chunk = self.sock.recv(262144)
        except (socket.timeout, TimeoutError, ssl.SSLWantReadError):
            chunk = None
        except OSError as e:
            raise WsClosed(1006, str(e))
        if chunk == b"":
            raise WsClosed(1006, "connection lost")
        if chunk:
            self.buf += chunk
        return self._parse()

    def _parse(self):
        out = []
        while True:
            b = self.buf
            if len(b) < 2:
                return out
            fin, opcode = b[0] & 0x80, b[0] & 0x0F
            masked, n = b[1] & 0x80, b[1] & 0x7F
            i = 2
            if n == 126:
                if len(b) < 4:
                    return out
                n = struct.unpack_from("!H", b, 2)[0]
                i = 4
            elif n == 127:
                if len(b) < 10:
                    return out
                n = struct.unpack_from("!Q", b, 2)[0]
                i = 10
            if n > MAX_MESSAGE:
                raise WsClosed(1009, "message too big")
            key = None
            if masked:
                if len(b) < i + 4:
                    return out
                key = bytes(b[i:i + 4])
                i += 4
            if len(b) < i + n:
                return out
            payload = bytes(b[i:i + n])
            del self.buf[:i + n]
            if key:
                payload = _mask(payload, key)
            if opcode == OP_PING:
                self._send(OP_PONG, payload[:125], timeout=5.0)
            elif opcode == OP_PONG:
                pass
            elif opcode == OP_CLOSE:
                code = struct.unpack("!H", payload[:2])[0] if len(payload) >= 2 else 1005
                reason = payload[2:].decode("utf-8", "replace")
                self.closed = (code, reason)
                try:
                    self._send(OP_CLOSE, payload[:2], timeout=2.0)
                except OSError:
                    pass
                # Messages that came before the close in this read are still
                # delivered; the next recv() raises (self.closed is set).
                if out:
                    return out
                raise WsClosed(code, reason)
            elif opcode in (OP_TEXT, OP_BINARY, OP_CONT):
                if opcode != OP_CONT:
                    self._frag_op, self._frags, self._frag_len = opcode, [], 0
                elif self._frag_op is None:
                    raise WsClosed(1002, "unexpected continuation frame")
                self._frags.append(payload)
                self._frag_len += len(payload)
                if self._frag_len > MAX_MESSAGE:
                    raise WsClosed(1009, "message too big")
                if fin:
                    data = b"".join(self._frags)
                    op = self._frag_op
                    self._frag_op, self._frags, self._frag_len = None, [], 0
                    if op == OP_TEXT:
                        out.append(data.decode("utf-8", "replace"))
                    # Binary messages aren't part of the protocol; ignored.
            else:
                raise WsClosed(1002, f"unknown opcode {opcode}")
