#!/usr/bin/env python3
"""
AI Online Hub — Lightweight Cloud Relay & Web Control Plane
Designed for low-memory VPS (~30MB RAM footprint using Python asyncio + aiohttp + SQLite).
"""

import asyncio
import hashlib
import json
import logging
import os
import secrets
import signal
import ssl
import sqlite3
import time
from pathlib import Path
from typing import Any, Dict, Optional, Set

from aiohttp import WSMsgType, web

if __package__:
    from .accounts import Accounts, ADMIN, route_account
    from .resources import MIB, Resources
    from .notifications import Notifications
else:
    from accounts import Accounts, ADMIN, route_account
    from resources import MIB, Resources
    from notifications import Notifications

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(message)s",
)
logger = logging.getLogger("ai-online-hub")

BASE_DIR = Path(__file__).resolve().parent
STATIC_DIR = BASE_DIR / "static"
DATA_DIR = Path(os.environ.get("AI_HUB_DATA_DIR", str(BASE_DIR / "data")))
DATA_DIR.mkdir(parents=True, exist_ok=True)
MEDIA_CACHE_DIR = DATA_DIR / "media_cache"
MEDIA_CACHE_DIR.mkdir(parents=True, exist_ok=True)
DB_PATH = DATA_DIR / "hub.db"
CONFIG_PATH = DATA_DIR / "server_config.json"


def load_or_init_config() -> Dict[str, Any]:
    if CONFIG_PATH.exists():
        try:
            cfg = json.loads(CONFIG_PATH.read_text(encoding="utf-8"))
        except Exception:
            cfg = {}
    else:
        cfg = {}

    changed = False
    if "admin_password" not in cfg and not cfg.get("accounts_initialized"):
        cfg["admin_password"] = os.environ.get("AI_HUB_PASSWORD") or secrets.token_urlsafe(10)
        changed = True
    if "agent_token" not in cfg and not cfg.get("accounts_initialized"):
        cfg["agent_token"] = os.environ.get("AI_HUB_AGENT_TOKEN") or secrets.token_hex(24)
        changed = True
    if "session_secret" not in cfg:
        cfg["session_secret"] = secrets.token_hex(32)
        changed = True
    if "port" not in cfg:
        cfg["port"] = int(os.environ.get("AI_HUB_PORT", "80"))
        changed = True

    # Environment overrides take precedence when explicitly provided
    if os.environ.get("AI_HUB_PASSWORD"):
        cfg["admin_password"] = os.environ["AI_HUB_PASSWORD"]
    if os.environ.get("AI_HUB_AGENT_TOKEN"):
        cfg["agent_token"] = os.environ["AI_HUB_AGENT_TOKEN"]
    if os.environ.get("AI_HUB_PORT"):
        cfg["port"] = int(os.environ["AI_HUB_PORT"])

    if changed:
        CONFIG_PATH.write_text(json.dumps(cfg, indent=2, ensure_ascii=False), encoding="utf-8")
        try:
            os.chmod(CONFIG_PATH, 0o600)
        except OSError:
            pass
    return cfg


def init_db(path=None) -> sqlite3.Connection:
    conn = sqlite3.connect(str(path or DB_PATH), check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL;")
    conn.execute("PRAGMA synchronous=NORMAL;")
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS kv_store (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL,
            updated_at REAL NOT NULL
        )
        """
    )
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS usage_history (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            ts REAL NOT NULL,
            codex_5h_pct REAL,
            codex_7d_pct REAL,
            agy_5h_tokens INTEGER,
            agy_7d_tokens INTEGER
        )
        """
    )
    conn.execute("CREATE INDEX IF NOT EXISTS idx_usage_ts ON usage_history(ts);")
    conn.commit()
    return conn


def kv_get(conn: sqlite3.Connection, key: str, default: Any = None) -> Any:
    row = conn.execute("SELECT value FROM kv_store WHERE key = ?", (key,)).fetchone()
    if not row:
        return default
    try:
        return json.loads(row["value"])
    except Exception:
        return default


def kv_set(conn: sqlite3.Connection, key: str, value: Any) -> None:
    payload = json.dumps(value, ensure_ascii=False)
    conn.execute(
        """
        INSERT INTO kv_store(key, value, updated_at)
        VALUES(?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at
        """,
        (key, payload, time.time()),
    )
    conn.commit()


class HubState:
    def __init__(self, config: Dict[str, Any], db: sqlite3.Connection, uid=ADMIN, media_dir=None, resources=None) -> None:
        self.config = config
        self.uid = uid
        self.media_dir = media_dir or MEDIA_CACHE_DIR
        self.resources = resources or Resources()
        self.db = db
        self.agent_ws: Optional[web.WebSocketResponse] = None
        self.agent_connected_at: Optional[float] = None
        self.agent_last_seen: Optional[float] = kv_get(db, "agent_last_seen", None)
        self.agent_info: Dict[str, Any] = kv_get(db, "agent_info", {})
        self.snapshot: Dict[str, Any] = kv_get(
            db,
            "latest_snapshot",
            {
                "codex": {"online": False, "usage": None, "conversations": []},
                "antigravity": {"online": False, "usage": None, "conversations": []},
                "pendingApprovals": [],
            },
        )
        # Keep the index in memory, not every user's complete offline conversations.
        db.execute("CREATE TABLE IF NOT EXISTS cached_conversations (key TEXT UNIQUE, detail BLOB NOT NULL)")
        legacy = kv_get(db, "conversation_cache")
        if isinstance(legacy, dict):
            with db:
                db.executemany("INSERT OR IGNORE INTO cached_conversations VALUES (?,?)",
                               ((k,json.dumps(v,ensure_ascii=False).encode()) for k,v in legacy.items()))
                db.execute("DELETE FROM kv_store WHERE key='conversation_cache'")
            del legacy
        self.cache_sizes = dict(db.execute("SELECT key,length(detail) FROM cached_conversations ORDER BY rowid"))
        self.resources.cache_usage(self.cache_sizes)
        self.resources.media_usage(self.media_dir)
        self.ui_settings: Dict[str, Any] = kv_get(
            db,
            "ui_settings",
            {
                "agy5hBudgetTokens": 25_000_000,
                "agy7dBudgetTokens": 150_000_000,
                "defaultCodexCwd": "",
            },
        )
        self.ui_clients: Set[web.WebSocketResponse] = set()
        self.pending_rpcs: Dict[str, asyncio.Future] = {}
        self.last_history_ts: float = 0.0
        self.session_approval_rules: Dict[str, Dict[str, Any]] = kv_get(db, "session_approval_rules", {})
        self.auto_approving_ids: Set[str] = set()
        self.responding_ids: Set[str] = set()
        self.manual_approvals: Set[str] = set(kv_get(db, "manual_approvals", []))
        # Cached requests must not start an approval until a live snapshot arrives.
        self.enrich_and_filter_approvals(self.snapshot, schedule=False)
        self.notices = Notifications(lambda k: kv_get(db, k), lambda k, v: kv_set(db, k, v), self.snapshot)
        self.notices.account_id = uid

    def cache_detail(self, key: str, detail: Dict[str, Any]) -> None:
        data = json.dumps(detail, ensure_ascii=False).encode()
        size = len(data)
        limits = self.resources.limits
        self.db.execute("DELETE FROM cached_conversations WHERE key=?", (key,))
        self.cache_sizes.pop(key, None)
        if limits["cacheCount"] and size <= limits["cacheMiB"] * MIB:
            self.db.execute("INSERT INTO cached_conversations VALUES (?,?)", (key,data))
            self.cache_sizes[key] = size
        self.trim_caches(media=False)

    def cached_detail(self, key):
        row = self.db.execute("SELECT detail FROM cached_conversations WHERE key=?", (key,)).fetchone()
        return json.loads(row[0]) if row else None

    def trim_caches(self, media=True):
        limits = self.resources.limits
        while len(self.cache_sizes) > limits["cacheCount"] or sum(self.cache_sizes.values()) > limits["cacheMiB"] * MIB:
            oldest = next(iter(self.cache_sizes))
            self.db.execute("DELETE FROM cached_conversations WHERE key=?", (oldest,))
            self.cache_sizes.pop(oldest)
        self.db.commit()
        self.resources.cache_usage(self.cache_sizes)
        if media:
            self.resources.media_usage(self.media_dir,trim=True)

    def public_state(self) -> Dict[str, Any]:
        return {
            "resources": self.resources.view(),
            "agentOnline": self.agent_ws is not None and not self.agent_ws.closed,
            "agentConnectedAt": self.agent_connected_at,
            "agentLastSeen": self.agent_last_seen,
            "agentInfo": self.agent_info,
            "snapshot": self.snapshot,
            "settings": self.ui_settings,
            "sessionApprovalRules": self.session_approval_rules,
            "serverTime": time.time(),
        }

    @staticmethod
    def classify_approval_rule(ap: Dict[str, Any]) -> tuple[Optional[str], Optional[str]]:
        kind = str(ap.get("kind") or "")
        if kind == "question":
            return None, None
        raw_params = ap.get("rawParams") or {}
        reason = str(ap.get("reason") or "")
        if raw_params.get("kind") == "writeStdin" or "Send input to an existing terminal" in reason:
            return "writeStdin", "向已开启的外部终端/SSH发送指令"
        if kind == "command":
            net_ctx = raw_params.get("networkApprovalContext") or {}
            if net_ctx.get("host"):
                host = str(net_ctx["host"])
                return f"net:{host}", f"访问网络主机 {host}"
            return "command", "执行沙箱外终端/SSH命令"
        if kind == "fileChange":
            return "fileChange", "文件修改审批"
        if kind == "permissions":
            return "permissions", "附加沙箱/网络权限审批"
        if kind == "elicitation":
            return "elicitation", "MCP 插件授权审批"
        return None, None

    def set_session_rule(self, conv_key: str, rule_key: str, rule_label: str, enabled: bool) -> None:
        if rule_key == "*" and not enabled:
            self.session_approval_rules.pop(conv_key, None)
        elif enabled:
            rules = self.session_approval_rules.setdefault(conv_key, {})
            prev = rules.get(rule_key) or {}
            rules[rule_key] = {
                "key": rule_key,
                "label": rule_label,
                "autoCount": int(prev.get("autoCount") or 0),
                "updatedAt": time.time(),
            }
        else:
            rules = self.session_approval_rules.get(conv_key)
            if isinstance(rules, dict):
                rules.pop(rule_key, None)
                if not rules:
                    self.session_approval_rules.pop(conv_key, None)
        kv_set(self.db, "session_approval_rules", self.session_approval_rules)

    def enrich_and_filter_approvals(self, snap: Dict[str, Any], schedule=True) -> list[tuple[str, str, str]]:
        if not isinstance(snap, dict):
            return []
        raw_list = snap.get("pendingApprovals")
        if not isinstance(raw_list, list):
            return []
        pending = {str(ap.get("approvalId")) for ap in raw_list if isinstance(ap, dict)}
        if schedule and not self.manual_approvals.issubset(pending):
            self.manual_approvals.intersection_update(pending)
            kv_set(self.db, "manual_approvals", sorted(self.manual_approvals))
        auto_tasks: list[tuple[str, str, str]] = []
        for ap in raw_list:
            if not isinstance(ap, dict):
                continue
            rule_key, rule_label = self.classify_approval_rule(ap)
            provider = str(ap.get("provider") or "codex")
            thread_id = ap.get("threadId")
            if rule_key and thread_id:
                ap["allowSessionScope"] = True
                ap["sessionRuleKey"] = rule_key
                ap["sessionRuleLabel"] = rule_label
                if rule_key == "writeStdin":
                    ap["summary"] = "请求向已开启的外部终端 / SSH 会话发送指令"
                conv_key = f"{provider}:{thread_id}"
                active_rules = self.session_approval_rules.get(conv_key) or {}
                ap_id = str(ap.get("approvalId") or "")
                ap.pop("autoApproving", None)
                if ap_id in self.manual_approvals:
                    ap["approvalError"] = "自动审批未确认，请手动处理"
                elif schedule and rule_key in active_rules and ap_id and ap_id not in self.responding_ids:
                    ap["autoApproving"] = True
                    if ap_id not in self.auto_approving_ids:
                        self.auto_approving_ids.add(ap_id)
                        auto_tasks.append((ap_id, conv_key, rule_key))
        return auto_tasks

    async def publish_approvals(self) -> None:
        tasks = self.enrich_and_filter_approvals(self.snapshot)
        kv_set(self.db, "latest_snapshot", self.snapshot)
        await self.broadcast_ui({"type": "session_rules_updated", "sessionApprovalRules": self.session_approval_rules})
        await self.broadcast_ui({"type": "snapshot", "snapshot": self.snapshot, "agentLastSeen": self.agent_last_seen})
        await self.notices.publish(self.snapshot, self.broadcast_ui)
        for args in tasks:
            asyncio.create_task(self.auto_approve_item(*args))

    def remove_approval(self, approval_id: str) -> None:
        self.snapshot["pendingApprovals"] = [
            ap for ap in self.snapshot.get("pendingApprovals", []) if ap.get("approvalId") != approval_id
        ]

    async def auto_approve_item(self, approval_id: str, conv_key: str, rule_key: str) -> None:
        confirmed = False
        try:
            if rule_key not in self.session_approval_rules.get(conv_key, {}) or not any(
                ap.get("approvalId") == approval_id for ap in self.snapshot.get("pendingApprovals", [])
            ):
                return
            res = await self.call_agent(
                "respond_approval",
                {"approvalId": approval_id, "decision": "accept"},
                timeout=15.0,
            )
            if res.get("ok"):
                confirmed = True
                self.remove_approval(approval_id)
                rules = self.session_approval_rules.get(conv_key) or {}
                if rule_key in rules:
                    rules[rule_key]["autoCount"] = int(rules[rule_key].get("autoCount") or 0) + 1
                    rules[rule_key]["updatedAt"] = time.time()
                    kv_set(self.db, "session_approval_rules", self.session_approval_rules)
        except Exception as exc:
            logger.warning("Auto-approve failed for %s: %s", approval_id, exc)
        finally:
            self.auto_approving_ids.discard(approval_id)
            if not confirmed:
                self.manual_approvals.add(approval_id)
                kv_set(self.db, "manual_approvals", sorted(self.manual_approvals))
            await self.publish_approvals()

    async def broadcast_ui(self, event: Dict[str, Any]) -> None:
        if not self.ui_clients:
            return
        text = json.dumps(event, ensure_ascii=False)
        stale: list[web.WebSocketResponse] = []
        for ws in list(self.ui_clients):
            if ws.closed:
                stale.append(ws)
                continue
            try:
                await ws.send_str(text)
            except Exception:
                stale.append(ws)
        for ws in stale:
            self.ui_clients.discard(ws)

    async def call_agent(self, action: str, params: Dict[str, Any], timeout: float = 35.0) -> Dict[str, Any]:
        self.resources.rollover()
        if self.resources.blocked:
            return {"ok":False,"error":"本月中转流量不足，请联系管理员调整限额"}
        if self.agent_ws is None or self.agent_ws.closed:
            raise web.HTTPServiceUnavailable(
                text=json.dumps({"ok": False, "error": "本地电脑守护端当前离线，请确认本地 Agent 正在运行"}, ensure_ascii=False),
                content_type="application/json",
            )
        req_id = secrets.token_hex(8)
        loop = asyncio.get_running_loop()
        fut: asyncio.Future = loop.create_future()
        self.pending_rpcs[req_id] = fut
        try:
            frame = json.dumps({"type":"rpc_request", "reqId":req_id, "action":action,
                                "params":params}, ensure_ascii=False)
            if not self.resources.charge(frame):
                await self.broadcast_ui({"type":"resources_updated","resources":self.resources.view()})
                if self.agent_ws is not None:
                    await self.agent_ws.close(code=4008)
                return {"ok":False,"error":"本月中转流量不足，本次请求未转发"}
            await self.agent_ws.send_str(frame)
            result = await asyncio.wait_for(fut, timeout=timeout)
            return result
        except asyncio.TimeoutError:
            raise web.HTTPGatewayTimeout(
                text=json.dumps({"ok": False, "error": f"等待本地电脑响应超时 ({action})"}, ensure_ascii=False),
                content_type="application/json",
            )
        finally:
            self.pending_rpcs.pop(req_id, None)

    def maybe_record_history(self) -> None:
        now = time.time()
        if now - self.last_history_ts < 300:  # Record at most every 5 minutes
            return
        self.last_history_ts = now
        try:
            c_usage = (self.snapshot.get("codex") or {}).get("usage") or {}
            rl = c_usage.get("rateLimits") or {}
            c5 = (rl.get("primary") or {}).get("usedPercent")
            c7 = (rl.get("secondary") or {}).get("usedPercent")
            a_usage = (self.snapshot.get("antigravity") or {}).get("usage") or {}
            a5 = (a_usage.get("window5h") or {}).get("totalTokens")
            a7 = (a_usage.get("window7d") or {}).get("totalTokens")
            self.db.execute(
                """
                INSERT INTO usage_history(ts, codex_5h_pct, codex_7d_pct, agy_5h_tokens, agy_7d_tokens)
                VALUES(?, ?, ?, ?, ?)
                """,
                (now, c5, c7, a5, a7),
            )
            # Prune older than 14 days
            self.db.execute("DELETE FROM usage_history WHERE ts < ?", (now - 86400 * 14,))
            self.db.commit()
        except Exception as exc:
            logger.warning("Failed recording usage history: %s", exc)


# --- HTTP & WebSocket Handlers ---

async def handle_index(request: web.Request) -> web.StreamResponse:
    return web.FileResponse(
        STATIC_DIR / "index.html",
        headers={
            "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
            "Pragma": "no-cache",
            "Expires": "0",
        },
    )


async def handle_worker(request: web.Request) -> web.StreamResponse:
    return web.FileResponse(STATIC_DIR / "sw.js", headers={"Cache-Control": "no-cache"})


async def handle_get_state(request: web.Request) -> web.Response:
    hub: HubState = request["hub"]
    return web.json_response({"ok": True, **hub.public_state()})


async def handle_get_history(request: web.Request) -> web.Response:
    hub: HubState = request["hub"]
    end = time.time()
    start = end - 14 * 86400
    rows = hub.db.execute(
        """SELECT ts, codex_5h_pct, codex_7d_pct, agy_5h_tokens, agy_7d_tokens
           FROM usage_history WHERE ts BETWEEN ? AND ? ORDER BY ts, id""", (start, end)
    ).fetchall()
    if len(rows) > 500:
        # Reserve both endpoints. Keep the last actual observation in each interior time bin.
        bins = {}
        for row in rows[1:-1]:
            bucket = min(497, int((row["ts"] - start) * 498 / (end - start)))
            bins[bucket] = row
        rows = [rows[0], *bins.values(), rows[-1]]
    return web.json_response({"ok": True, "history": [dict(r) for r in rows]})


async def handle_update_settings(request: web.Request) -> web.Response:
    hub: HubState = request["hub"]
    body = await request.json()
    if body.get("newPassword"):
        problem = await request.app["accounts"].own_password(request, body.get("currentPassword"), body["newPassword"])
        if problem is not None:
            return problem
    for key in ("agy5hBudgetTokens", "agy7dBudgetTokens", "defaultCodexCwd"):
        if key in body:
            hub.ui_settings[key] = body[key]
    kv_set(hub.db, "ui_settings", hub.ui_settings)
    await hub.broadcast_ui({"type": "settings_updated", "settings": hub.ui_settings})
    return web.json_response({"ok": True, "settings": hub.ui_settings})


async def handle_notifications(request: web.Request) -> web.Response:
    notices = request["hub"].notices
    if request.method == "GET":
        return web.json_response({"ok": True, "publicKey": notices.public}, headers={"Cache-Control": "no-store"})
    if request.content_type != "application/json" or (request.content_length or 0) > 8192:
        raise web.HTTPBadRequest()
    try:
        body = await request.json()
        if not isinstance(body, dict):
            raise ValueError
        if request.method == "PUT":
            notices.register(body.get("subscription"), body)
        else:
            endpoint = body.get("endpoint")
            if not isinstance(endpoint, str):
                raise ValueError
            if request.method == "DELETE":
                notices.remove(endpoint)
            else:
                device = notices.devices.get(endpoint)
                if not device:
                    raise ValueError
                if time.monotonic() - notices.tests.get(endpoint, -60) < 10:
                    return web.json_response({"ok": False, "error": "请稍后再测试"}, status=429)
                notices.tests[endpoint] = time.monotonic()
                if not await notices.send(device, {"eventId": secrets.token_hex(16), "kind": "test"}):
                    return web.json_response({"ok": False, "error": "推送未送达，请检查通知权限并重新开启"}, status=502)
    except ValueError:
        return web.json_response({"ok": False, "error": "推送订阅无效或暂不支持此浏览器"}, status=400)
    return web.json_response({"ok": True})


async def handle_get_conversation(request: web.Request) -> web.Response:
    hub: HubState = request["hub"]
    provider = request.match_info["provider"]
    conv_id = request.match_info["conv_id"]
    cache_key = f"{provider}:{conv_id}"

    if hub.agent_ws is not None and not hub.agent_ws.closed:
        res = await hub.call_agent("get_conversation", {"provider": provider, "conversationId": conv_id})
        if res.get("ok") and res.get("detail"):
            hub.cache_detail(cache_key, res["detail"])
        return web.json_response(res, status=200 if res.get("ok") else 400)

    # Fallback to cached detail when PC is offline
    cached = hub.cached_detail(cache_key)
    if cached:
        return web.json_response({"ok": True, "detail": cached, "cached": True})
    return web.json_response(
        {"ok": False, "error": "本地电脑当前离线，且无该对话的离线缓存"},
        status=503,
    )


async def handle_rpc(request: web.Request) -> web.Response:
    hub: HubState = request["hub"]
    body = await request.json()
    action = str(body.get("action") or "")
    params = dict(body.get("params") or {})
    if not action:
        return web.json_response({"ok": False, "error": "缺少 action 参数"}, status=400)

    if action == "set_session_approval_rule":
        provider = str(params.get("provider") or "codex")
        conv_id = str(params.get("conversationId") or "").strip()
        if not conv_id:
            return web.json_response({"ok": False, "error": "缺少 conversationId"}, status=400)
        rule_key = str(params.get("ruleKey") or "writeStdin")
        rule_label = str(params.get("ruleLabel") or "向已开启的外部终端/SSH发送指令")
        enabled = bool(params.get("enabled", True))
        conv_key = f"{provider}:{conv_id}"
        hub.set_session_rule(conv_key, rule_key, rule_label, enabled)
        await hub.publish_approvals()
        return web.json_response({"ok": True, "sessionApprovalRules": hub.session_approval_rules})

    new_rule = None
    target_id = str(params.get("approvalId") or "") if action == "respond_approval" else None
    if target_id in hub.auto_approving_ids or target_id in hub.responding_ids:
        return web.json_response({"ok": False, "error": "审批正在处理中"}, status=409)
    if action == "respond_approval" and params.get("decision") == "acceptForSession":
        matched_ap = next(
            (
                x
                for x in (hub.snapshot.get("pendingApprovals") or [])
                if isinstance(x, dict) and x.get("approvalId") == target_id
            ),
            None,
        )
        if matched_ap and matched_ap.get("threadId"):
            r_key = matched_ap.get("sessionRuleKey")
            r_lbl = matched_ap.get("sessionRuleLabel")
            if not r_key:
                r_key, r_lbl = hub.classify_approval_rule(matched_ap)
            if r_key:
                conv_key = f"{matched_ap.get('provider') or 'codex'}:{matched_ap['threadId']}"
                new_rule = (conv_key, r_key, r_lbl or r_key)
                # Keep the revocable session grant in the Hub only.
                params["decision"] = "accept"
        if not new_rule:
            return web.json_response({"ok": False, "error": "请求已更新或不支持会话授权"}, status=409)

    timeout = float(body.get("timeout") or 45.0)
    if target_id:
        hub.responding_ids.add(target_id)
    try:
        res = await hub.call_agent(action, params, timeout=timeout)
    finally:
        hub.responding_ids.discard(target_id)
    if action == "respond_approval" and res.get("ok"):
        hub.remove_approval(str(params.get("approvalId") or ""))
        if new_rule:
            hub.set_session_rule(*new_rule, True)
        await hub.publish_approvals()
    return web.json_response(res, status=200 if res.get("ok") else 400)


async def handle_get_media(request: web.Request) -> web.Response:
    import base64

    hub: HubState = request["hub"]
    raw_path = (request.query.get("path") or "").strip()
    if not raw_path:
        return web.json_response({"ok": False, "error": "缺少 path 参数"}, status=400)

    cache_hash = hashlib.sha256(raw_path.encode("utf-8")).hexdigest()[:32]
    bin_file = hub.media_dir / f"{cache_hash}.bin"
    meta_file = hub.media_dir / f"{cache_hash}.json"

    if bin_file.exists() and meta_file.exists() and request.query.get("refresh") != "1":
        try:
            meta = json.loads(meta_file.read_text(encoding="utf-8"))
            return web.Response(
                body=bin_file.read_bytes(),
                content_type=meta.get("mimeType") or "image/png",
                headers={"Cache-Control": "private, no-store"},
            )
        except Exception:
            pass

    res = await hub.call_agent("read_media", {"path": raw_path}, timeout=25.0)
    if not res.get("ok") or not res.get("dataBase64"):
        return web.json_response(
            {"ok": False, "error": res.get("error") or "无法读取本地图片"},
            status=404,
        )

    try:
        img_bytes = base64.b64decode(res["dataBase64"])
    except Exception:
        return web.json_response({"ok": False, "error": "图片数据解码失败"}, status=500)

    mime_type = res.get("mimeType") or "image/png"
    try:
        if 0 < len(img_bytes) <= hub.resources.limits["imageMiB"] * MIB:
            bin_file.write_bytes(img_bytes)
            meta_file.write_text(json.dumps({"mimeType": mime_type, "path": raw_path}), encoding="utf-8")
        else:
            bin_file.unlink(missing_ok=True)
            meta_file.unlink(missing_ok=True)
        hub.resources.media_usage(hub.media_dir,trim=True)
    except Exception:
        pass

    return web.Response(
        body=img_bytes,
        content_type=mime_type,
        headers={"Cache-Control": "private, no-store"},
    )


async def handle_ws_ui(request: web.Request) -> web.WebSocketResponse:
    hub: HubState = request["hub"]

    ws = web.WebSocketResponse(heartbeat=25.0)
    await ws.prepare(request)
    ws["session"] = request["session"]
    store = request.app["accounts"]
    if not store.session(request["session"]):
        await ws.close(code=4003)
        return ws
    async def expire():
        while not ws.closed:
            row = store.session(request["session"])
            if not row:
                await ws.close(code=4003)
                return
            await asyncio.sleep(max(1, row["expires"]-time.time()))
    watch = asyncio.create_task(expire())
    hub.ui_clients.add(ws)
    try:
        await ws.send_str(json.dumps({"type": "init", **hub.public_state()}, ensure_ascii=False))
        async for msg in ws:
            if msg.type == WSMsgType.TEXT:
                try:
                    data = json.loads(msg.data)
                    if data.get("type") == "ping":
                        await ws.send_str(json.dumps({"type": "pong", "ts": time.time()}))
                except Exception:
                    pass
            elif msg.type in (WSMsgType.ERROR, WSMsgType.CLOSE):
                break
    finally:
        watch.cancel()
        hub.ui_clients.discard(ws)
    return ws

async def handle_ws_agent(request: web.Request) -> web.WebSocketResponse:
    store = request.app["accounts"]
    auth_hdr = request.headers.get("Authorization", "")
    token = auth_hdr[7:].strip() if auth_hdr.startswith("Bearer ") else None
    if request.query or (token is not None and not store.agent_owner(token)):
        raise web.HTTPUnauthorized()
    ws = web.WebSocketResponse(heartbeat=20.0, max_msg_size=16 * 1024 * 1024)
    await ws.prepare(request)
    if token is None:
        try:
            auth = await ws.receive_json(timeout=5)
            if isinstance(auth, dict) and auth.get("type") == "authenticate":
                token = auth.get("token")
        except (ValueError, TypeError, asyncio.TimeoutError):
            pass
    uid = store.agent_owner(token)
    if not uid:
        await ws.close(code=1008, message=b"Authentication required")
        return ws
    hub = store.hub(uid)
    hub.resources.rollover()
    if hub.resources.blocked:
        await ws.close(code=4008, message=b"Monthly transfer limit")
        return ws
    await ws.send_json({"type": "authenticated"})
    if store.agent_owner(token) != uid:
        await ws.close(code=4003)
        return ws
    # Close previous connection cleanly if replaced
    old_ws = hub.agent_ws
    hub.agent_ws = ws
    hub.agent_connected_at = time.time()
    hub.agent_last_seen = time.time()
    if old_ws is not None and not old_ws.closed:
        try:
            await old_ws.close(code=4001, message=b"Replaced by newer agent connection")
        except Exception:
            pass

    logger.info("Local PC agent connected from %s", request.remote)
    await hub.broadcast_ui(
        {
            "type": "agent_status",
            "agentOnline": True,
            "agentConnectedAt": hub.agent_connected_at,
            "agentLastSeen": hub.agent_last_seen,
            "agentInfo": hub.agent_info,
        }
    )

    try:
        async for msg in ws:
            if hub.agent_ws is not ws or store.agent_owner(token) != uid:
                break
            if msg.type == WSMsgType.TEXT:
                hub.agent_last_seen = time.time()
                try:
                    payload = json.loads(msg.data)
                except Exception:
                    continue

                if not isinstance(payload, dict):
                    continue
                mtype = payload.get("type")
                if mtype != "heartbeat" and not hub.resources.charge(msg.data):
                    for fut in hub.pending_rpcs.values():
                        if not fut.done():
                            fut.set_result({"ok":False,"uncertain":True,"error":"中转流量不足，请核对任务结果后再操作"})
                    await hub.broadcast_ui({"type":"resources_updated","resources":hub.resources.view()})
                    await ws.close(code=4008, message=b"Monthly transfer limit")
                    break
                if mtype == "hello":
                    hub.agent_info = payload.get("agentInfo") or {}
                    kv_set(hub.db, "agent_info", hub.agent_info)
                    kv_set(hub.db, "agent_last_seen", hub.agent_last_seen)
                    await hub.broadcast_ui(
                        {
                            "type": "agent_status",
                            "agentOnline": True,
                            "agentConnectedAt": hub.agent_connected_at,
                            "agentLastSeen": hub.agent_last_seen,
                            "agentInfo": hub.agent_info,
                        }
                    )

                elif mtype == "snapshot":
                    snap = payload.get("snapshot")
                    if isinstance(snap, dict):
                        auto_tasks = hub.enrich_and_filter_approvals(snap)
                        hub.snapshot = snap
                        kv_set(hub.db, "latest_snapshot", hub.snapshot)
                        kv_set(hub.db, "agent_last_seen", hub.agent_last_seen)
                        hub.maybe_record_history()
                        await hub.broadcast_ui(
                            {
                                "type": "snapshot",
                                "snapshot": hub.snapshot,
                                "agentLastSeen": hub.agent_last_seen,
                            }
                        )
                        for ap_id, c_key, r_key in auto_tasks:
                            asyncio.create_task(hub.auto_approve_item(ap_id, c_key, r_key))
                        await hub.notices.publish(snap, hub.broadcast_ui)

                elif mtype == "stream_event":
                    await hub.broadcast_ui(payload)

                elif mtype == "conversation_detail_push":
                    provider = payload.get("provider")
                    conv_id = payload.get("conversationId")
                    detail = payload.get("detail")
                    if provider and conv_id and detail:
                        hub.cache_detail(f"{provider}:{conv_id}", detail)
                        await hub.broadcast_ui(payload)

                elif mtype == "rpc_response":
                    req_id = payload.get("reqId")
                    fut = hub.pending_rpcs.get(req_id)
                    if fut and not fut.done():
                        fut.set_result(payload.get("result") or {"ok": False, "error": "Empty agent response"})

                elif mtype == "heartbeat":
                    if payload.get("agentInfo"):
                        hub.agent_info = payload["agentInfo"]
                    await ws.send_str(json.dumps({"type": "heartbeat_ack", "ts": time.time()}))

            elif msg.type in (WSMsgType.ERROR, WSMsgType.CLOSE):
                break
    finally:
        if hub.agent_ws is ws:
            hub.agent_ws = None
            hub.agent_last_seen = time.time()
            kv_set(hub.db, "agent_last_seen", hub.agent_last_seen)
            # Fail any pending RPCs immediately
            for req_id, fut in list(hub.pending_rpcs.items()):
                if not fut.done():
                    fut.set_result({"ok": False, "uncertain": True, "error": "本地守护端连接已断开"})
            logger.info("Local PC agent disconnected")
            await hub.broadcast_ui(
                {
                    "type": "agent_status",
                    "agentOnline": False,
                    "agentLastSeen": hub.agent_last_seen,
                    "agentInfo": hub.agent_info,
                }
            )
    return ws


async def handle_health(request: web.Request) -> web.Response:
    hub = request.get("hub")
    return web.json_response(
        {
            "status": "ok",
            "agentOnline": (hub.agent_ws is not None and not hub.agent_ws.closed) if hub else None,
            "ts": time.time(),
        }
    )


def create_app() -> web.Application:
    cfg = load_or_init_config()
    def remove_bootstrap(key):
        if key not in cfg:
            return
        saved = json.loads(CONFIG_PATH.read_text(encoding="utf-8"))
        saved.pop(key, None)
        saved["accounts_initialized"] = True
        tmp = CONFIG_PATH.with_suffix(".tmp")
        with tmp.open("w", encoding="utf-8") as f:
            os.chmod(tmp, 0o600)
            json.dump(saved, f, indent=2)
        os.replace(tmp, CONFIG_PATH)
        cfg.pop(key, None)

    def make_hub(uid, resources):
        if uid == ADMIN:
            return HubState(cfg, init_db(), resources=resources)
        # Only internal, randomly generated IDs are used for filesystem paths.
        directory = DB_PATH.parent / "accounts" / uid
        media = directory / "media_cache"
        directory.mkdir(mode=0o700, parents=True, exist_ok=True)
        media.mkdir(mode=0o700, exist_ok=True)
        return HubState({}, init_db(directory / "hub.db"), uid, media, resources)

    accounts = Accounts(DB_PATH.parent, cfg, make_hub, remove_bootstrap)
    app = web.Application(client_max_size=24 * 1024 * 1024, middlewares=[route_account])
    app["accounts"] = accounts
    app["hub"] = accounts.hub(ADMIN)
    accounts.register(app)

    app.router.add_get("/", handle_index)
    app.router.add_get("/sw.js", handle_worker)
    for method in ("GET", "PUT", "DELETE", "POST"):
        app.router.add_route(method, "/api/notifications", handle_notifications)
    app.router.add_get("/api/health", handle_health)
    app.router.add_get("/api/state", handle_get_state)
    app.router.add_get("/api/history", handle_get_history)
    app.router.add_put("/api/settings", handle_update_settings)
    app.router.add_get("/api/conversations/{provider}/{conv_id}", handle_get_conversation)
    app.router.add_get("/api/media", handle_get_media)
    app.router.add_post("/api/rpc", handle_rpc)
    app.router.add_get("/ws/ui", handle_ws_ui)
    app.router.add_get("/ws/agent", handle_ws_agent)
    app.router.add_static("/static", STATIC_DIR, show_index=False)

    async def on_shutdown(app_inst):
        await asyncio.gather(*(accounts.disconnect(uid, agent=True) for uid in list(accounts.hubs)))

    async def on_cleanup(app_inst: web.Application) -> None:
        await accounts.close()

    app.on_shutdown.append(on_shutdown)
    app.on_cleanup.append(on_cleanup)
    return app


def create_public_http(acme_root: Path, public_host: str) -> web.Application:
    # Port 80 has no authentication, RPC, or WebSocket handlers.
    app = web.Application()
    async def challenge(request):
        proof = acme_root / request.match_info["token"]
        if not proof.is_file():
            raise web.HTTPNotFound()
        return web.FileResponse(proof)

    async def redirect(request):
        raise web.HTTPFound("https://" + public_host + "/")

    app.router.add_get("/.well-known/acme-challenge/{token:[a-zA-Z0-9_-]+}", challenge)
    app.router.add_get("/", redirect)
    return app


def serve():
    app = create_app()
    cert_dir = Path(os.environ.get("AI_HUB_CERT_DIR", "/etc/letsencrypt/live/ai-online-hub"))
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    ctx.minimum_version = ssl.TLSVersion.TLSv1_2
    def load_certificate():
        ctx.load_cert_chain(cert_dir / "fullchain.pem", cert_dir / "privkey.pem")
    load_certificate()
    async def public_ports(app):
        loop = asyncio.get_running_loop()
        if hasattr(signal, "SIGHUP"):
            loop.add_signal_handler(signal.SIGHUP, load_certificate)
        root = Path(os.environ.get("AI_HUB_ACME_ROOT", "/var/lib/ai-online-acme"))
        http = create_public_http(root / ".well-known/acme-challenge",
                                  os.environ.get("AI_HUB_PUBLIC_HOST", "hub.example.com"))
        runner = web.AppRunner(http, access_log_format="%a %t %s %b")
        await runner.setup()
        try:
            await web.TCPSite(runner, "0.0.0.0", int(os.environ.get("AI_HUB_HTTP_PORT", "80"))).start()
            yield
        finally:
            await runner.cleanup()
    app.cleanup_ctx.append(public_ports)
    web.run_app(app, host="0.0.0.0", port=int(os.environ.get("AI_HUB_PORT", "443")),
                ssl_context=ctx, access_log_format="%a %t %s %b", print=None)


if __name__ == "__main__":
    serve()
