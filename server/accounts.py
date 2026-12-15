"""Account identity and routing. No client-supplied account ID selects a data store."""
import asyncio
import hashlib
import hmac
import json
import os
import re
import secrets
import sqlite3
import time
from urllib.parse import urlsplit

from aiohttp import web

if __package__:
    from .resources import DEFAULTS, MAXIMA, Resources, validate_limits
else:
    from resources import DEFAULTS, MAXIMA, Resources, validate_limits

ADMIN = "admin"
COOKIE = "ai_hub_session"
TTL = 14 * 86400


def digest(text):
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def password_hash(password, salt=None):
    salt = salt or secrets.token_hex(16)
    value = hashlib.pbkdf2_hmac("sha256", password.encode(), bytes.fromhex(salt), 600_000)
    return salt + ":" + value.hex()


def error(message, status=400):
    return web.json_response({"ok": False, "error": message}, status=status)


def password_valid(password):
    return isinstance(password, str) and 8 <= len(password) <= 256 and bool(password.strip())


def identity(row):
    return {"id": row["id"], "username": row["username"], "isAdmin": row["id"] == ADMIN,
            "paired": bool(row["agent_key"])}


def set_cookie(resp, token):
    resp.set_cookie(COOKIE, token, secure=True, httponly=True, samesite="Lax", path="/", max_age=TTL)


def request_key(request):
    auth = request.headers.get("Authorization", "")
    token = auth[7:].strip() if auth.startswith("Bearer ") else request.cookies.get(COOKIE)
    return digest(token) if token else None


class Accounts:
    def __init__(self, root, config, make_hub, remove_bootstrap):
        self.make_hub = make_hub
        self.remove_bootstrap = remove_bootstrap
        self.hubs = {}
        self.meters = {}
        self.failures = {}
        self.workers = asyncio.Semaphore(2)
        path = root / "accounts.db"
        self.db = sqlite3.connect(path, isolation_level=None)
        os.chmod(path, 0o600)
        self.db.row_factory = sqlite3.Row
        self.db.executescript("""
            PRAGMA foreign_keys=ON;
            PRAGMA journal_mode=WAL;
            PRAGMA synchronous=NORMAL;
            CREATE TABLE IF NOT EXISTS accounts (
                id TEXT PRIMARY KEY, username TEXT UNIQUE NOT NULL,
                password TEXT NOT NULL, agent_key TEXT UNIQUE, enabled INTEGER NOT NULL DEFAULT 1,
                created INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS sessions (
                key TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES accounts(id), expires INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS session_owner ON sessions(owner);
            CREATE TABLE IF NOT EXISTS applications (
                id TEXT PRIMARY KEY, username TEXT UNIQUE NOT NULL, password TEXT NOT NULL, created INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS resources (
                owner TEXT PRIMARY KEY REFERENCES accounts(id), limits TEXT NOT NULL, period TEXT NOT NULL,
                transfer INTEGER NOT NULL, blocked INTEGER NOT NULL, images INTEGER NOT NULL,
                cached INTEGER NOT NULL, count INTEGER NOT NULL
            );
        """)
        self.db.execute("DELETE FROM sessions WHERE expires<=?", (time.time(),))
        admin = self.user(ADMIN)
        if not admin:
            if not config.get("admin_password") or not config.get("agent_token"):
                raise RuntimeError("Missing account database. Restore accounts.db from backup.")
            self.db.execute("INSERT INTO accounts VALUES(?,?,?,?,1,?)",
                            (ADMIN, ADMIN, password_hash(config["admin_password"]),
                             digest(config["agent_token"]), int(time.time())))
        else:
            override = os.environ.get("AI_HUB_PASSWORD")
            if override and not self.matches(override, admin["password"]):
                self.change_password(ADMIN, password_hash(override))
            token = os.environ.get("AI_HUB_AGENT_TOKEN")
            if token:
                self.db.execute("UPDATE accounts SET agent_key=? WHERE id=?", (digest(token), ADMIN))
        self.dummy = self.user(ADMIN)["password"]

    def user(self, uid):
        return self.db.execute("SELECT * FROM accounts WHERE id=?", (uid,)).fetchone()

    def hub(self, uid):
        if uid not in self.hubs:
            self.hubs[uid] = self.make_hub(uid, self.meter(uid))
        return self.hubs[uid]

    def meter(self, uid):
        if uid not in self.meters:
            self.meters[uid] = Resources(self.db, uid)
        return self.meters[uid]

    def agent_owner(self, token):
        if not isinstance(token, str) or not token or len(token) > 512:
            return None
        row = self.db.execute("SELECT id FROM accounts WHERE agent_key=? AND enabled=1",
                              (digest(token),)).fetchone()
        return row["id"] if row else None

    def session(self, key):
        if key:
            return self.db.execute("""SELECT a.*,s.expires FROM accounts a JOIN sessions s
              ON a.id=s.owner WHERE s.key=? AND s.expires>? AND a.enabled=1""", (key, time.time())).fetchone()

    def issue(self, uid):
        token = secrets.token_urlsafe(32)
        self.db.execute("DELETE FROM sessions WHERE expires<=?", (time.time(),))
        self.db.execute("INSERT INTO sessions VALUES(?,?,?)", (digest(token), uid, int(time.time())+TTL))
        return token

    @staticmethod
    def matches(password, stored):
        return hmac.compare_digest(stored, password_hash(password, stored.split(":")[0]))

    async def hash_work(self, fn, *args):
        async with self.workers:
            return await asyncio.to_thread(fn, *args)

    async def disconnect(self, uid, *, key=None, browsers=True, agent=False):
        hub = self.hubs.get(uid)
        if not hub:
            return
        sockets = []
        if browsers:
            for ws in list(hub.ui_clients):
                if key is None or ws.get("session") == key:
                    hub.ui_clients.discard(ws)
                    sockets.append(ws)
        if agent and hub.agent_ws is not None:
            sockets.append(hub.agent_ws)
        await asyncio.gather(*(ws.close(code=4003, message=b"Credentials changed") for ws in sockets),
                             return_exceptions=True)

    def change_password(self, uid, hashed, keep=None):
        self.db.execute("BEGIN IMMEDIATE")
        try:
            self.db.execute("UPDATE accounts SET password=? WHERE id=?", (hashed, uid))
            self.db.execute("DELETE FROM sessions WHERE owner=? AND key IS NOT ?", (uid, keep))
            self.db.commit()
        except Exception:
            self.db.rollback()
            raise

    async def own_password(self, request, old, new):
        row = request["account"]
        if not password_valid(new):
            return error("新密码须为 8 至 256 个字符")
        if row["id"] == ADMIN and os.environ.get("AI_HUB_PASSWORD"):
            return error("管理员密码由服务器环境变量管理")
        if not await self.verify_current(request, old):
            return error("当前密码不正确或登录已过期", 403)
        hashed = await self.hash_work(password_hash, new)
        if not self.session(request["session"]):
            return error("请重新登录", 401)
        self.change_password(row["id"], hashed, request["session"])
        if row["id"] == ADMIN:
            self.remove_bootstrap("admin_password")
        hub = request["hub"]
        await asyncio.gather(*(ws.close(code=4003) for ws in list(hub.ui_clients)
                               if ws.get("session") != request["session"]), return_exceptions=True)

    def attempt(self, request):
        peer = request.remote or "unknown"
        now = time.monotonic()
        attempts = [ts for ts in self.failures.get(peer, []) if now-ts < 60]
        if len(attempts) >= 10:
            return False
        self.failures[peer] = attempts + [now]
        if len(self.failures) > 2048:
            self.failures = {k:v for k,v in self.failures.items() if now-v[-1]<60}
        return True

    async def verify_current(self, request, password):
        if not self.attempt(request) or not isinstance(password, str) or len(password)>512:
            return False
        if not await self.hash_work(self.matches, password, request["account"]["password"]):
            return False
        self.failures.pop(request.remote or "unknown", None)
        return bool(self.session(request["session"]))

    async def check(self, request):
        user = request.get("account")
        resp = web.json_response({"authenticated": bool(user), "account": identity(user) if user else None})
        if user and request.cookies.get(COOKIE) and not request.headers.get("Authorization"):
            self.db.execute("UPDATE sessions SET expires=? WHERE key=?",
                            (int(time.time())+TTL, request["session"]))
            set_cookie(resp, request.cookies[COOKIE])
        return resp

    async def login(self, request):
        if not self.attempt(request):
            return error("登录尝试过于频繁，请稍后重试", 429)
        body = await body_json(request)
        name = str(body.get("username", ADMIN)).strip().casefold()
        password = body.get("password")
        if not isinstance(password, str) or len(password) > 512:
            return error("账户或密码不正确", 401)
        row = self.db.execute("SELECT * FROM accounts WHERE username=?", (name,)).fetchone()
        stored = row["password"] if row else self.dummy
        valid = await self.hash_work(self.matches, password, stored)
        current = self.user(row["id"]) if row else None
        if not valid or not current or not current["enabled"] or current["password"] != stored:
            return error("账户或密码不正确，或账户已停用", 401)
        self.failures.pop(request.remote or "unknown", None)
        if current["id"] == ADMIN:
            self.remove_bootstrap("admin_password")
        old = request.get("account")
        if old:
            self.db.execute("DELETE FROM sessions WHERE key=?", (request["session"],))
        resp = web.json_response({"ok": True})
        set_cookie(resp, self.issue(current["id"]))
        if old:
            await self.disconnect(old["id"], key=request["session"])
        return resp

    async def logout(self, request):
        key = request["session"]
        if request.get("account"):
            self.db.execute("DELETE FROM sessions WHERE key=?", (key,))
            await self.disconnect(request["account"]["id"], key=key)
        resp = web.json_response({"ok": True})
        resp.del_cookie(COOKIE, path="/")
        return resp

    async def apply(self, request):
        if not self.attempt(request) or self.db.execute("SELECT count(*) FROM applications").fetchone()[0] >= 100:
            return error("申请过多，请稍后再试",429)
        body = await body_json(request)
        name = str(body.get("username") or "").strip().casefold()
        if not re.fullmatch(r"[\w.-]{1,40}", name) or name in (".",".."):
            return error("请输入有效的账户名")
        if not password_valid(body.get("password")):
            return error("密码须为 8 至 256 个字符")
        hashed = await self.hash_work(password_hash, body["password"])
        if self.db.execute("SELECT 1 FROM accounts WHERE username=?", (name,)).fetchone():
            return error("该名称已使用或正在审核",409)
        try:
            self.db.execute("INSERT INTO applications VALUES(?,?,?,?)",
                            (secrets.token_hex(16),name,hashed,int(time.time())))
        except sqlite3.IntegrityError:
            return error("该名称已使用或正在审核",409)
        await self.hub(ADMIN).broadcast_ui({"type":"applications_changed"})
        return web.json_response({"ok":True,"pending":True},status=202)

    async def usage(self, request):
        return web.json_response({"ok":True,"resources":request["hub"].resources.view()})

    async def manage(self, request):
        if request["account"]["id"] != ADMIN:
            return error("需要管理员权限", 403)
        if request.method == "GET":
            result = []
            for row in self.db.execute("SELECT * FROM accounts ORDER BY created, username"):
                hub = self.hubs.get(row["id"])
                online = bool(hub and hub.agent_ws is not None and not hub.agent_ws.closed)
                result.append({**identity(row), "enabled": bool(row["enabled"]), "online": online,
                               "resources": self.meter(row["id"]).view()})
            waiting = [dict(r) for r in self.db.execute("SELECT id,username,created FROM applications ORDER BY created")]
            return web.json_response({"ok":True, "accounts":result, "applications":waiting,
                                      "defaults":DEFAULTS,"maxima":MAXIMA})
        body = await body_json(request)
        action = body.get("action")
        limits = body.get("limits", DEFAULTS)
        if not validate_limits(limits):
            return error("资源限额必须为范围内的整数")
        if action in ("approve","reject"):
            application = self.db.execute("SELECT * FROM applications WHERE id=?",(str(body.get("id")),)).fetchone()
            if not application:
                return error("申请已处理，请刷新",409)
            uid = application["id"]
            self.db.execute("BEGIN IMMEDIATE")
            try:
                if action == "approve":
                    self.db.execute("INSERT INTO accounts VALUES(?,?,?,NULL,1,?)",
                                    (uid,application["username"],application["password"],int(time.time())))
                    self.meter(uid).update(limits)
                self.db.execute("DELETE FROM applications WHERE id=?", (uid,))
                self.db.commit()
            except Exception:
                self.meters.pop(uid,None)
                self.db.rollback()
                raise
            return web.json_response({"ok":True})
        if action == "limits":
            uid = str(body.get("id"))
            if "limits" not in body or not self.user(uid):
                return error("请选择账户并填写资源限额")
            hub = self.hub(uid)
            hub.resources.update(limits)
            hub.trim_caches()
            await hub.broadcast_ui({"type":"resources_updated","resources":hub.resources.view()})
            if hub.resources.blocked:
                await self.disconnect(uid,browsers=False,agent=True)
            return web.json_response({"ok":True, "resources":hub.resources.view()})
        if action == "create":
            name = str(body.get("username") or "").strip().casefold()
            if not re.fullmatch(r"[\w.-]{1,40}", name) or name in (".",".."):
                return error("账户名限 1 至 40 个字符，可用中文、字母、数字、点、短横线和下划线")
            uid = secrets.token_hex(16)
        else:
            uid = str(body.get("id") or "")
            if uid == ADMIN or not self.user(uid):
                return error("请选择普通账户")
        if action in ("create","reset"):
            password = body.get("password")
            if not password_valid(password):
                return error("密码须为 8 至 256 个字符")
            hashed = await self.hash_work(password_hash, password)
            if not self.session(request["session"]):
                return error("请重新登录", 401)
            if action == "create":
                if self.db.execute("SELECT 1 FROM applications WHERE username=?",(name,)).fetchone():
                    return error("已有同名申请，请先审核",409)
                try:
                    self.db.execute("INSERT INTO accounts VALUES(?,?,?,NULL,1,?)",
                                    (uid, name, hashed, int(time.time())))
                except sqlite3.IntegrityError:
                    return error("账户名已存在", 409)
                self.meter(uid).update(limits)
            else:
                self.change_password(uid, hashed)
                await self.disconnect(uid)
        elif action in ("enable","disable"):
            active = action == "enable"
            self.db.execute("UPDATE accounts SET enabled=? WHERE id=?", (active, uid))
            if not active:
                self.db.execute("DELETE FROM sessions WHERE owner=?", (uid,))
                await self.disconnect(uid, agent=True)
        else:
            return error("未知操作")
        return web.json_response({"ok":True,"account":identity(self.user(uid))})

    async def pair(self, request):
        row = request["account"]
        body = await body_json(request)
        if row["id"] == ADMIN and os.environ.get("AI_HUB_AGENT_TOKEN"):
            return error("管理员连接密钥由服务器环境变量管理")
        if row["agent_key"] and body.get("replace") is not True:
            return error("已有电脑配置，请确认更换绑定",409)
        if not await self.verify_current(request, body.get("password")):
            return error("请核对当前密码，尝试过多时请稍后重试",403)
        token = secrets.token_urlsafe(32)
        changed = self.db.execute("UPDATE accounts SET agent_key=? WHERE id=? AND agent_key IS ? AND enabled=1",
                                  (digest(token), row["id"], row["agent_key"]))
        if not changed.rowcount:
            return error("绑定已变化，请刷新后核对",409)
        if row["id"] == ADMIN:
            self.remove_bootstrap("agent_token")
        await self.disconnect(row["id"], browsers=False, agent=True)
        return web.json_response({"ok":True,"agentToken":token})

    async def close(self):
        for hub in self.hubs.values():
            await hub.notices.close()
            hub.db.close()
        self.db.close()

    def register(self, app):
        app.router.add_get("/api/auth/check", self.check)
        app.router.add_post("/api/auth/login", self.login)
        app.router.add_post("/api/auth/apply", self.apply)
        app.router.add_get("/api/resources", self.usage)
        app.router.add_post("/api/auth/logout", self.logout)
        app.router.add_get("/api/accounts", self.manage)
        app.router.add_post("/api/accounts", self.manage)
        app.router.add_post("/api/account/pair", self.pair)


async def body_json(request):
    if request.content_length and request.content_length > 8192:
        raise web.HTTPRequestEntityTooLarge(max_size=8192, actual_size=request.content_length)
    try:
        body = await request.json()
        if isinstance(body, dict):
            return body
    except (ValueError, UnicodeError):
        pass
    raise web.HTTPBadRequest()


@web.middleware
async def route_account(request, handler):
    if not (request.path.startswith("/api/") or request.path == "/ws/ui"):
        return await handler(request)
    origin = request.headers.get("Origin")
    if origin:
        try:
            parsed = urlsplit(origin)
            if parsed.scheme != request.scheme or parsed.netloc.lower() != request.host.lower():
                return error("来源不匹配", 403)
        except ValueError:
            return error("来源不匹配", 403)
    if request.method not in ("GET","HEAD") and request.path != "/api/auth/logout" and request.content_type != "application/json":
        return error("请提交 JSON 数据",415)
    store = request.app["accounts"]
    key = request_key(request)
    request["session"] = key
    row = store.session(key)
    scope = request.headers.get("X-AI-Account") or request.query.get("account")
    if scope and (not row or row["id"] != scope):
        return error("登录账户已变化，请刷新",401)
    if row:
        request["account"] = row
        request["hub"] = store.hub(row["id"])
    elif request.path not in ("/api/auth/login","/api/auth/logout","/api/auth/apply","/api/auth/check","/api/health"):
        return error("未登录或会话已过期",401)
    response = await handler(request)
    if not response.prepared:
        response.headers["Cache-Control"] = "private, no-store"
        response.headers["X-Content-Type-Options"] = "nosniff"
        if request.path == "/api/media":
            response.headers["Content-Security-Policy"] = "default-src 'none'; sandbox"
    return response
