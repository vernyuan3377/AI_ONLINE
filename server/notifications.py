"""Per-browser Web Push and deduplicated AI Online activity events."""

import asyncio
import base64
import hashlib
import json
import logging
import os
import re
import secrets
import time
from urllib.parse import urlsplit

import aiohttp
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec, utils
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

log = logging.getLogger("ai-online-hub")
CURVE = ec.SECP256R1()


def encode(data):
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def decode(text):
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


def public_bytes(key):
    return key.public_key().public_bytes(serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint)


def validate_subscription(sub):
    if not isinstance(sub, dict):
        raise ValueError
    endpoint = sub.get("endpoint")
    if not isinstance(endpoint, str) or not re.fullmatch(r"https://[a-z0-9.-]+/[!-~]{1,2048}", endpoint):
        raise ValueError
    host = urlsplit(endpoint).hostname
    if not host or not (host in {"fcm.googleapis.com", "web.push.apple.com", "updates.push.services.mozilla.com"}
                        or host.endswith((".notify.windows.com", ".push.apple.com", ".push.services.mozilla.com"))):
        raise ValueError
    keys = sub.get("keys")
    if not isinstance(keys, dict):
        raise ValueError
    for name, length in (("p256dh", 65), ("auth", 16)):
        val = keys.get(name)
        if not isinstance(val, str) or not re.fullmatch(r"[a-zA-Z0-9_-]{20,90}", val) or len(decode(val)) != length:
            raise ValueError
    ec.EllipticCurvePublicKey.from_encoded_point(CURVE, decode(keys["p256dh"]))
    return {"endpoint": endpoint, "keys": {k: keys[k] for k in ("auth", "p256dh")}}


def encrypt(payload, keys, ephemeral, salt):
    """RFC 8291, one aes128gcm record. Never reuse the VAPID signing key for ECDH."""
    ua = decode(keys["p256dh"])
    public = public_bytes(ephemeral)
    shared = ephemeral.exchange(ec.ECDH(), ec.EllipticCurvePublicKey.from_encoded_point(CURVE, ua))

    def derive(secret, source, info, size):
        return HKDF(algorithm=hashes.SHA256(), length=size, salt=source, info=info).derive(secret)

    ikm = derive(shared, decode(keys["auth"]), b"WebPush: info\0" + ua + public, 32)
    key = derive(ikm, salt, b"Content-Encoding: aes128gcm\0", 16)
    nonce = derive(ikm, salt, b"Content-Encoding: nonce\0", 12)
    ciphertext = AESGCM(key).encrypt(nonce, payload + b"\x02", None)
    header = salt + (4096).to_bytes(4, "big") + bytes([len(public)]) + public
    if len(header) + len(ciphertext) > 4096:
        raise ValueError("push event too large")
    return header + ciphertext


def authorization(signing_key, endpoint):
    claims = {"aud": "https://" + urlsplit(endpoint).netloc, "exp": int(time.time()) + 3600,
              "sub": "https://" + os.environ.get("AI_HUB_PUBLIC_HOST", "hub.example.com") + "/"}
    jwt = encode(b'{"typ":"JWT","alg":"ES256"}') + "." + encode(json.dumps(claims).encode())
    signature = signing_key.sign(jwt.encode(), ec.ECDSA(hashes.SHA256()))
    r, s = utils.decode_dss_signature(signature)
    sig = encode(r.to_bytes(32, "big") + s.to_bytes(32, "big"))
    return f"vapid t={jwt}.{sig}, k={encode(public_bytes(signing_key))}"


def events(snapshot):
    """No prompt, command, branch, filename, approval contents or title leaves the Hub."""
    for provider in ("codex", "antigravity"):
        for c in (snapshot.get(provider) or {}).get("conversations", []):
            outcome = c.get("outcome") or {}
            if outcome.get("ts") and c.get("id") and not c.get("archived"):
                status = outcome.get("status")
                kind = status if status in ("completed", "failed", "interrupted") else "unknown"
                yield provider, c["id"], kind, outcome.get("turnId") or outcome["ts"]
    for ap in snapshot.get("pendingApprovals") or []:
        if ap.get("threadId") and ap.get("approvalId") and not ap.get("autoApproving"):
            kind = "question" if ap.get("kind") == "question" else "approval"
            yield ap.get("provider") or "codex", ap["threadId"], kind, ap.get("dedupKey") or ap["approvalId"]
    for q in snapshot.get("queues") or []:
        if q.get("reason") and q.get("items"):
            yield q["provider"], q["conversationId"], "paused", q["items"][0]["id"]


def event_id(event):
    return hashlib.sha256(json.dumps(event).encode()).hexdigest()[:32]


class Notifications:
    def __init__(self, load, save, snapshot):
        self.save = save
        secret = load("push_signing_key")
        if secret:
            self.key = ec.derive_private_key(int(secret, 16), CURVE)
        else:
            self.key = ec.generate_private_key(CURVE)
            save("push_signing_key", format(self.key.private_numbers().private_value, "x"))
        self.public = encode(public_bytes(self.key))
        self.devices = load("push_devices") or {}
        self.seen = dict.fromkeys(load("notice_ids") or [])
        self.seen.update(dict.fromkeys(event_id(event) for event in events(snapshot)))
        self.jobs = set()
        self.slots = asyncio.Semaphore(4)
        self.tests = {}

    def register(self, sub, prefs):
        sub = validate_subscription(sub)
        endpoint = sub["endpoint"]
        if endpoint not in self.devices and len(self.devices) >= 32:
            raise ValueError
        self.devices[endpoint] = {**sub, "tasks": prefs.get("tasks") is True,
                                  "approvals": prefs.get("approvals") is True}
        self.save("push_devices", self.devices)

    def remove(self, endpoint):
        if self.devices.pop(endpoint, None):
            self.save("push_devices", self.devices)
        self.tests.pop(endpoint, None)

    def collect(self, snapshot):
        new = []
        for event in events(snapshot):
            token = event_id(event)
            if token in self.seen:
                continue
            provider, conv_id, kind, _ = event
            if provider not in ("codex", "antigravity") or not isinstance(conv_id, str) or len(conv_id) > 160:
                continue
            self.seen[token] = None
            new.append({"eventId": token, "provider": provider, "conversationId": conv_id, "kind": kind})
        if new:
            self.seen = dict.fromkeys(list(self.seen)[-1024:])
            self.save("notice_ids", list(self.seen))
        return new

    async def publish(self, snapshot, broadcast):
        for notice in self.collect(snapshot):
            notice["accountId"] = self.account_id
            await broadcast({"type": "activity_notice", **notice})
            pref = "approvals" if notice["kind"] in ("approval", "question") else "tasks"
            for device in list(self.devices.values()):
                if device.get(pref):
                    task = asyncio.create_task(self.send(device, notice))
                    self.jobs.add(task)
                    task.add_done_callback(self.jobs.discard)

    async def send(self, device, notice):
        async with self.slots:
            endpoint = device["endpoint"]
            if self.devices.get(endpoint) is not device:
                return False
            try:
                payload = encrypt(json.dumps(notice).encode(), device["keys"], ec.generate_private_key(CURVE),
                                  secrets.token_bytes(16))
                headers = {"Authorization": authorization(self.key, endpoint), "TTL": "900",
                           "Urgency": "high" if notice["kind"] in ("approval", "question") else "normal",
                           "Content-Encoding": "aes128gcm", "Content-Type": "application/octet-stream"}
                async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=10)) as session:
                    async with session.post(endpoint, data=payload, headers=headers, allow_redirects=False) as res:
                        if res.status in (404, 410) and self.devices.get(endpoint) is device:
                            self.remove(endpoint)
                        if 200 <= res.status < 300:
                            return True
                        log.warning("Push service returned HTTP %s", res.status)
            except Exception as exc:
                log.warning("Push delivery failed (%s)", type(exc).__name__)
            return False

    async def close(self):
        tasks = list(self.jobs)
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
