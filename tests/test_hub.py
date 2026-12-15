import os
import asyncio
import json
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch, AsyncMock

from aiohttp import ClientTimeout, WSServerHandshakeError, WSMsgType
from aiohttp.test_utils import TestClient, TestServer


class HubTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        root = Path(self.tmp.name)
        with patch.dict(os.environ, {"AI_HUB_DATA_DIR": str(root)}):
            from server import app
        self.app = app
        for name, value in {"CONFIG_PATH": root / "config.json", "DB_PATH": root / "test.db",
                            "MEDIA_CACHE_DIR": root}.items():
            override = patch.object(app, name, value)
            override.start()
            self.addCleanup(override.stop)
        with patch.dict(os.environ, {"AI_HUB_PASSWORD": "fixture-password", "AI_HUB_AGENT_TOKEN": "fixture-agent"}):
            self.server = TestClient(TestServer(app.create_app()), timeout=ClientTimeout(total=10))
        await self.server.start_server()
        self.addAsyncCleanup(self.server.close)
        self.hub = self.server.app["hub"]

    def approval(self, approval_id="ap1"):
        self.hub.snapshot["pendingApprovals"] = [
            dict(approvalId=approval_id, provider="codex", threadId="demo", kind="command")
        ]
        return self.hub.enrich_and_filter_approvals(self.hub.snapshot)

    async def test_session_grant_requires_success(self):
        self.approval()
        auth = {"Authorization": "Bearer " + self.server.app["accounts"].issue("admin")}
        req = {"action": "respond_approval", "params": {"approvalId": "ap1", "decision": "acceptForSession"}}
        self.hub.call_agent = AsyncMock(side_effect=[{"ok": False}, {"ok": True}])
        self.assertEqual((await self.server.post("/api/rpc", headers=auth, json=req)).status, 400)
        self.assertFalse(self.app.kv_get(self.hub.db, "session_approval_rules"))
        self.assertEqual(len(self.hub.snapshot["pendingApprovals"]), 1)
        self.assertEqual((await self.server.post("/api/rpc", headers=auth, json=req)).status, 200)
        self.assertEqual(self.hub.call_agent.await_args.args[1]["decision"], "accept")
        self.assertIn("command", self.app.kv_get(self.hub.db, "session_approval_rules")["codex:demo"])
        self.assertEqual(self.app.kv_get(self.hub.db, "latest_snapshot")["pendingApprovals"], [])
        self.assertEqual((await self.server.post("/api/rpc", headers=auth, json=req)).status, 409)

    async def test_auto_approval_failure_stays_manual_even_after_reload(self):
        self.hub.set_session_rule("codex:demo", "command", "test", True)
        self.hub.call_agent = AsyncMock(side_effect=[{"ok": False}, TimeoutError(), {"ok": True}])
        for name in ("negative", "timeout"):
            tasks = self.approval(name)
            self.assertEqual(len(tasks), 1)
            self.assertTrue(self.hub.snapshot["pendingApprovals"][0]["autoApproving"])
            self.assertFalse(self.approval(name))
            await self.hub.auto_approve_item(*tasks[0])
            self.assertEqual(self.hub.session_approval_rules["codex:demo"]["command"]["autoCount"], 0)
            self.assertTrue(self.hub.snapshot["pendingApprovals"][0]["approvalError"])
            self.assertFalse(self.approval(name))
            other = self.app.HubState(self.hub.config, self.hub.db)
            self.assertFalse(other.enrich_and_filter_approvals(other.snapshot))
        await self.hub.auto_approve_item(*self.approval("success")[0])
        self.assertFalse(self.hub.snapshot["pendingApprovals"])
        self.assertEqual(self.hub.session_approval_rules["codex:demo"]["command"]["autoCount"], 1)

    async def test_history_spans_window(self):
        end = time.time() - 2
        start = end - 4031 * 300
        self.hub.db.executemany("INSERT INTO usage_history(ts,codex_5h_pct) VALUES(?,?)",
                                [(start + i * 300, i % 100) for i in range(-5, 4032)])
        auth = {"Authorization": "Bearer " + self.server.app["accounts"].issue("admin")}
        response = await self.server.get("/api/history", headers=auth)
        rows = (await response.json())["history"]
        self.assertEqual((start, end), (rows[0]["ts"], rows[-1]["ts"]))
        self.assertEqual(len(rows), 500)
        self.assertTrue(all(a["ts"] < b["ts"] for a, b in zip(rows, rows[1:])))
        self.hub.db.execute("DELETE FROM usage_history WHERE ts < ?", (end - 600,))
        rows = (await (await self.server.get("/api/history", headers=auth)).json())["history"]
        self.assertEqual([row["ts"] for row in rows], [end-600, end-300, end])

    async def test_push_registration_preferences_and_revocation(self):
        from server import notifications as n
        from cryptography.hazmat.primitives.asymmetric import ec
        auth = {"Authorization": "Bearer " + self.server.app["accounts"].issue("admin")}
        path = "/api/notifications"
        self.assertEqual((await self.server.get(path)).status, 401)
        public = await (await self.server.get(path, headers=auth)).json()
        self.assertEqual(len(n.decode(public["publicKey"])), 65)
        self.assertEqual((await self.server.get("/sw.js")).status, 200)
        keys = {"p256dh": n.encode(n.public_bytes(ec.generate_private_key(n.CURVE))), "auth": n.encode(os.urandom(16))}
        sub = {"endpoint": "https://fcm.googleapis.com/fcm/send/fixture", "keys": keys}
        request = {"subscription": sub, "tasks": False, "approvals": True}
        notices = self.hub.notices
        self.assertEqual((await self.server.put(path, json=request, headers=auth)).status, 200)
        self.assertNotIn(sub["endpoint"], str(self.hub.public_state()))
        self.assertNotIn(keys["auth"], str(public))
        for invalid in ["http://fcm.googleapis.com/x", "https://untrusted.invalid/x", "https://localhost/x"]:
            bad = {**request, "subscription": {**sub, "endpoint": invalid}}
            self.assertEqual((await self.server.put(path, json=bad, headers=auth)).status, 400)
        other = self.app.HubState(self.hub.config, self.hub.db)
        self.assertEqual(other.notices.public, public["publicKey"])
        self.assertEqual(other.notices.devices, notices.devices)
        with patch.object(notices, "send", AsyncMock(return_value=True)) as send:
            body = {"endpoint": sub["endpoint"]}
            self.assertEqual((await self.server.post(path, headers=auth, json=body)).status, 200)
            self.assertEqual((await self.server.post(path, headers=auth, json=body)).status, 429)
            send.assert_awaited_once()
            self.assertEqual((await self.server.delete(path, headers=auth, json=body)).status, 200)
            self.assertFalse(notices.devices)

    async def test_notification_events_deduplicate_and_ignore_auto_approvals(self):
        import asyncio
        notices = self.hub.notices
        broadcast = AsyncMock()
        snapshot = {"codex": {"conversations": [{"id":"c", "title":"private-title", "status":"idle"}]},
                    "pendingApprovals": [{"provider":"codex","threadId":"c","approvalId":"one",
                                          "autoApproving":True,"command":"private-command"}]}
        await notices.publish(snapshot, broadcast)
        broadcast.assert_not_awaited()
        notices.devices["fixture"] = {"approvals":True, "tasks":False}
        notices.send = AsyncMock()
        conv = snapshot["codex"]["conversations"][0]
        conv["outcome"] = {"turnId":"a","ts":1,"status":"completed"}
        await notices.publish(snapshot, broadcast)
        await notices.publish(snapshot, broadcast)
        self.assertEqual(broadcast.await_count, 1)
        self.assertEqual(broadcast.await_args.args[0]["kind"], "completed")
        self.assertNotIn("private-title", str(broadcast.await_args))
        snapshot["pendingApprovals"][0]["autoApproving"] = False
        await notices.publish(snapshot, broadcast)
        await asyncio.sleep(0)
        notices.send.assert_awaited_once()
        self.assertEqual(notices.send.await_args.args[1]["kind"], "approval")
        self.assertNotIn("private-command", str(notices.send.await_args))
        other = self.app.HubState(self.hub.config, self.hub.db)
        self.assertEqual(other.notices.collect(snapshot), [])
        conv["outcome"] = {"turnId":"b","ts":2,"status":"failed"}
        snapshot["pendingApprovals"] = [{"provider":"antigravity","threadId":"a","approvalId":"q","kind":"question"}]
        self.assertEqual([a["kind"] for a in notices.collect(snapshot)], ["failed", "question"])

    def test_web_push_rfc8291_vector_and_vapid_signature(self):
        # Public interoperability test vector from RFC 8291, Appendix A.
        from server import notifications as n
        from cryptography.hazmat.primitives.asymmetric import ec, utils
        from cryptography.hazmat.primitives import hashes
        import json
        key = ec.derive_private_key(int.from_bytes(n.decode("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw"), "big"), n.CURVE)
        keys = {"p256dh":"BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
                "auth":"BTBZMqHH6r4Tts7J_aSIgg"}
        payload = n.encrypt(n.decode("V2hlbiBJIGdyb3cgdXAsIEkgd2FudCB0byBiZSBhIHdhdGVybWVsb24"), keys, key,
                            n.decode("DGv6ra1nlYgDCS1FRnbzlw"))
        self.assertEqual(n.encode(payload[86:]), "8pfeW0KbunFT06SuDKoJH9Ql87S1QUrdirN6GcG7sFz1y1sqLgVi1VhjVkHsUoEsbI_0LpXMuGvnzQ")
        auth = n.authorization(key, "https://web.push.apple.com/fixture")
        head, body, sig = auth.split("vapid t=")[1].split(", k=")[0].split(".")
        self.assertEqual(json.loads(n.decode(body))["aud"], "https://web.push.apple.com")
        raw = n.decode(sig)
        der = utils.encode_dss_signature(int.from_bytes(raw[:32],"big"), int.from_bytes(raw[32:],"big"))
        key.public_key().verify(der, (head+"."+body).encode(), ec.ECDSA(hashes.SHA256()))

    async def test_login_cookie_and_agent(self):
        response = await self.server.post("/api/auth/login", json={"password": self.hub.config["admin_password"]})
        self.assertEqual(await response.json(), {"ok": True})
        cookie = response.cookies["ai_hub_session"]
        self.assertTrue(cookie["secure"] and cookie["httponly"])
        self.assertEqual((await self.server.get("/api/state", params={"session": cookie.value})).status, 401)
        with self.assertRaises(WSServerHandshakeError) as rejected:
            await self.server.ws_connect("/ws/agent?token=fixture-agent")
        self.assertEqual(rejected.exception.status, 401)
        ws = await self.server.ws_connect("/ws/agent")
        await ws.send_json({"type": "authenticate", "token": self.hub.config["agent_token"]})
        self.assertEqual((await ws.receive_json())["type"], "authenticated")
        wrong = await self.server.ws_connect("/ws/agent")
        await wrong.send_json({"type": "authenticate", "token": "wrong"})
        self.assertEqual((await wrong.receive()).type, WSMsgType.CLOSE)
        await ws.send_json({"type": "heartbeat"})
        self.assertEqual((await ws.receive_json())["type"], "heartbeat_ack")
        ui = await self.server.ws_connect("/ws/ui", headers={"Cookie": "ai_hub_session=" + cookie.value})
        self.assertEqual((await ui.receive_json())["type"], "init")
        await ui.close()
        await ws.close()

    async def signup(self, name="member", limits=None):
        admin = {"Authorization":"Bearer " + self.server.app["accounts"].issue("admin")}
        login = {"username":name,"password":"fixture-pass-用户"}
        response = await self.server.post("/api/auth/apply",json=login)
        self.assertEqual(response.status,202)
        self.assertEqual((await self.server.post("/api/auth/login",json=login)).status,401)
        data = await (await self.server.get("/api/accounts",headers=admin)).json()
        row = next(r for r in data["applications"] if r["username"]==name)
        self.assertNotIn("password",row)
        self.assertNotIn(name,[u["username"] for u in data["accounts"]])
        approval = {"id":row["id"],"action":"approve","limits":limits or data["defaults"]}
        self.assertEqual((await self.server.post("/api/accounts",headers=admin,json=approval)).status,200)
        self.assertEqual((await self.server.post("/api/accounts",headers=admin,json=approval)).status,409)
        response = await self.server.post("/api/auth/login",json=login)
        self.assertEqual(response.status,200)
        member = {"Authorization":"Bearer "+response.cookies["ai_hub_session"].value}
        self.assertEqual((await self.server.get("/api/accounts",headers=member)).status,403)
        self.assertEqual((await self.server.post("/api/accounts",headers=member,json=approval)).status,403)
        self.assertEqual((await self.server.get("/api/state?account=admin",headers=member)).status,401)
        return admin, member, row["id"], login

    async def pair(self, user, password, replace=False):
        response = await self.server.post("/api/account/pair",headers=user,
                                          json={"password":password,"replace":replace})
        self.assertEqual(response.status,200)
        return (await response.json())["agentToken"]

    async def test_approval_activation_rotation_and_revocation(self):
        admin, member, uid, login = await self.signup()
        token = await self.pair(member,login["password"])
        ws = await self.server.ws_connect("/ws/agent")
        await ws.send_json({"type":"authenticate","token":token})
        self.assertEqual((await ws.receive_json())["type"],"authenticated")
        ui = await self.server.ws_connect("/ws/ui",headers=member)
        self.assertTrue((await ui.receive_json())["agentOnline"])
        self.assertFalse((await (await self.server.get("/api/state",headers=admin)).json())["agentOnline"])
        replacement = asyncio.create_task(self.pair(member,login["password"],True))
        self.assertEqual((await ws.receive(timeout=4)).type,WSMsgType.CLOSE)
        current = await replacement
        self.assertNotEqual(token,current)
        with self.assertRaises(WSServerHandshakeError):
            await self.server.ws_connect("/ws/agent",headers={"Authorization":"Bearer "+token})
        self.assertEqual((await ui.receive_json())["type"],"agent_status")
        resp = await self.server.post("/api/accounts",headers=admin,json={"id":uid,"action":"disable"})
        self.assertEqual(resp.status,200)
        self.assertEqual((await ui.receive(timeout=4)).type,WSMsgType.CLOSE)
        self.assertEqual((await self.server.get("/api/state",headers=member)).status,401)
        self.assertEqual((await self.server.post("/api/auth/login",json=login)).status,401)
        with self.assertRaises(WSServerHandshakeError):
            await self.server.ws_connect("/ws/agent",headers={"Authorization":"Bearer "+current})
        await self.server.post("/api/accounts",headers=admin,json={"id":uid,"action":"enable"})
        self.assertEqual((await self.server.get("/api/state",headers=member)).status,401)
        await self.server.post("/api/accounts",headers=admin,json={"id":uid,"action":"reset","password":"another-password"})
        self.assertEqual((await self.server.post("/api/auth/login",json=login)).status,401)
        login["password"]="another-password"
        self.assertEqual((await self.server.post("/api/auth/login",json=login)).status,200)

    async def test_separate_agents_rpc_snapshots_and_identical_cache_keys(self):
        admin, member, uid, login = await self.signup()
        token = await self.pair(member,login["password"])
        agents, pages = [], []
        for key, headers, title in [(self.hub.config["agent_token"],admin,"owner"),(token,member,"guest")]:
            agent = await self.server.ws_connect("/ws/agent",headers={"Authorization":"Bearer "+key})
            self.assertEqual((await agent.receive_json())["type"],"authenticated")
            page = await self.server.ws_connect("/ws/ui",headers=headers)
            first = await page.receive_json()
            self.assertEqual(first["snapshot"]["codex"]["conversations"],[])
            await agent.send_json({"type":"snapshot","snapshot":{"codex":{"conversations":[{"id":"same","title":title}]}}})
            self.assertEqual((await page.receive_json())["snapshot"]["codex"]["conversations"][0]["title"],title)
            agents.append(agent)
            pages.append(page)
        for index,(agent,headers,title) in enumerate(zip(agents,[admin,member],["owner","guest"])):
            pending = asyncio.create_task(self.server.get("/api/conversations/codex/same",headers=headers))
            req = await agent.receive_json(timeout=2)
            self.assertEqual(req["action"],"get_conversation")
            await agent.send_json({"type":"rpc_response","reqId":req["reqId"],"result":{"ok":True,"detail":{"text":title}}})
            self.assertEqual((await (await pending).json())["detail"]["text"],title)
            await agent.send_json({"type":"stream_event","text":title})
            self.assertEqual((await pages[index].receive_json())["text"],title)
            await pages[index].close()
            await agent.close()
        await asyncio.sleep(.05)
        self.assertNotEqual(self.hub.notices.public,self.server.app["accounts"].hub(uid).notices.public)
        for headers,title in [(member,"guest"),(admin,"owner")]:
            response = await (await self.server.get("/api/conversations/codex/same",headers=headers)).json()
            self.assertTrue(response["cached"])
            self.assertEqual(response["detail"]["text"],title)
        await self.server.put("/api/settings",headers=member,json={"defaultCodexCwd":"guest"})
        self.assertNotEqual(self.hub.ui_settings["defaultCodexCwd"],"guest")
        self.assertEqual((await self.server.get("/api/resources",headers=member)).status,200)
        self.assertEqual((await self.server.post("/api/auth/logout",headers=member)).status,200)
        self.assertEqual((await self.server.get("/api/state",headers=member)).status,401)

    async def test_member_resources_media_eviction_and_monthly_limit(self):
        import base64
        from server import resources
        limits = {"cacheMiB":1,"imageMiB":1,"transferMiB":1,"cacheCount":2}
        admin,member,uid,login = await self.signup(limits=limits)
        hub = self.server.app["accounts"].hub(uid)
        for k in ("one","two","three"):
            hub.cache_detail(k,{"text":"demo"})
        self.assertEqual(list(hub.cache_sizes),["two","three"])
        hub.cache_detail("oversized",{"text":"大"*400000})
        self.assertEqual(list(hub.cache_sizes),["two","three"])
        for h,headers,image in [(self.hub,admin,b"a"),(hub,member,b"b")]:
            h.call_agent = AsyncMock(return_value={"ok":True,"mimeType":"image/png","dataBase64":base64.b64encode(image*650000).decode()})
            resp = await self.server.get("/api/media?path=photo.png",headers=headers)
            self.assertEqual((await resp.read())[:1],image)
            self.assertIn("no-store",resp.headers["Cache-Control"])
        await (await self.server.get("/api/media?path=photo2.png",headers=member)).read()
        self.assertEqual(hub.resources.images,650000)
        self.assertEqual(len(list(hub.media_dir.glob("*.bin"))),1)
        self.assertTrue(hub.resources.charge("中"*300000))
        self.assertFalse(hub.resources.charge("x"*200000))
        self.assertEqual(hub.resources.transfer,900000)
        self.assertTrue(hub.resources.view()["blocked"])
        key=await self.pair(member,login["password"])
        ws=await self.server.ws_connect("/ws/agent")
        await ws.send_json({"type":"authenticate","token":key})
        self.assertEqual((await ws.receive(timeout=3)).type,WSMsgType.CLOSE)
        self.assertEqual(ws.close_code,4008)
        self.assertFalse(self.hub.resources.view()["blocked"])
        body = {"action":"limits","id":uid,"limits":dict(limits,cacheCount=0,imageMiB=0,transferMiB=2)}
        self.assertEqual((await self.server.post("/api/accounts",headers=member,json=body)).status,403)
        self.assertEqual((await self.server.post("/api/accounts",headers=admin,json=body)).status,200)
        self.assertFalse(hub.resources.blocked)
        self.assertFalse(hub.cache_sizes)
        self.assertEqual(hub.resources.images,0)
        self.assertEqual(self.hub.resources.images,650000)
        with patch.object(resources,"month",return_value="2099-01"):
            self.assertEqual(hub.resources.view()["transferBytes"],0)
            self.assertTrue(hub.resources.charge("hello"))

    async def test_rejected_registration_and_password_reset_are_isolated(self):
        admin,member,uid,login = await self.signup()
        denied = dict(login,username="reject")
        await self.server.post("/api/auth/apply",json=denied)
        application = (await (await self.server.get("/api/accounts",headers=admin)).json())["applications"][0]
        self.assertEqual((await self.server.post("/api/accounts",headers=admin,
            json={"action":"reject","id":application["id"]})).status,200)
        self.assertEqual((await self.server.post("/api/auth/login",json=denied)).status,401)
        change={"newPassword":"changed-123","currentPassword":"wrong"}
        self.assertEqual((await self.server.put("/api/settings",headers=member,json=change)).status,403)
        change["currentPassword"]=login["password"]
        self.assertEqual((await self.server.put("/api/settings",headers=member,json=change)).status,200)
        self.assertEqual((await self.server.post("/api/auth/login",json=login)).status,401)
        self.assertEqual((await self.server.get("/api/state",headers=admin)).status,200)
        self.assertEqual((await self.server.get("/api/state",headers={**member,"Origin":"https://unrelated.invalid"})).status,403)
        self.assertEqual((await self.server.post("/api/accounts",headers=admin,json={"action":"disable","id":"admin"})).status,400)

    async def test_http_port_only_serves_redirect_and_challenge(self):
        root = Path(self.tmp.name)
        (root / "fixture").write_text("proof")
        async with TestClient(TestServer(self.app.create_public_http(root, "example.test"))) as client:
            response = await client.get("/?session=unused", allow_redirects=False)
            self.assertEqual(response.headers["Location"], "https://example.test/")
            self.assertEqual((await client.post("/api/auth/login")).status, 404)
            self.assertEqual((await client.get("/ws/agent")).status, 404)
            self.assertEqual(await (await client.get("/.well-known/acme-challenge/fixture")).text(), "proof")
