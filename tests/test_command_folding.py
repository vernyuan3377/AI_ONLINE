import os
import shutil
import subprocess
import tempfile
import threading
import unittest
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path


STATIC = Path(__file__).resolve().parents[1] / "server" / "static"
MOCK = """
<script>
let records = [];
let detailReads = 0;
let socket;
const conv = { id: "sample", provider: "codex", title: "Fixture", status: "running" };
const snapshot = { codex: { conversations: [conv] }, antigravity: { conversations: [] } };
const tool = (n, extra = {}) => ({ kind: "tool", title: "cmd " + n, ts: n, args: "arg-" + n,
  output: "result-" + n, status: "done", ...extra });
const detail = () => ({ ...conv, entries: records.slice() });
window.fetch = async url => {
  if (url.includes("/api/conversations/")) { detailReads++; return Response.json({detail: detail()}); }
  return Response.json({ authenticated: true });
};
window.WebSocket = class {
  constructor() { socket = this; }
  emit(data) { this.onmessage({ data: JSON.stringify(data) }); }
};
</script>
"""
CHECK = """
<script>
(async () => {
  const report = document.createElement("output");
  document.body.append(report);
  const tick = () => new Promise(resolve => setTimeout(resolve, 20));
  const assert = (test, msg) => { if (!test) throw Error(msg); };
  const box = document.getElementById("messagesContainer");
  const groups = () => [...box.querySelectorAll(".tool-group")];
  const push = () => socket.emit({type:"conversation_detail_push",provider:"codex",
    conversationId:conv.id,detail:detail()});
  try {
    await tick();
    const img = { dataUrl:"data:image/gif;base64,R0lGODlhAQABAAAAACw=",caption:"tool image" };
    records = [{kind:"user",text:"run this"},tool(1,{images:[img]}),{kind:"thinking",text:"checking"},
      tool(2,{exitCode:1,output:"<em>literal</em>"}),{kind:"assistant",text:"reply"},
      tool(3),{kind:"user",text:"next turn"},tool(4)];
    socket.emit({type:"init",agentOnline:true,snapshot});
    document.querySelector(".conv-item").click();
    await tick();
    assert(groups().length === 3 && groups().every(x => !x.open), "group boundaries or default state");
    assert(!box.querySelector(".tool-steps img"), "collapsed tool image loaded");
    assert(groups()[0].querySelector("summary").textContent.includes("2 项"), "count");
    assert(groups()[0].querySelector("summary").textContent.includes("1 项失败"), "failure missing");
    groups()[0].firstElementChild.click();
    await tick();
    assert(groups()[0].open && groups()[0].querySelector("img"), "click or images");
    assert(groups()[0].textContent.includes("arg-1") && groups()[0].textContent.includes("result-1")
      && groups()[0].textContent.includes("<em>literal</em>") && !groups()[0].querySelector("em"), "step content");
    records.splice(4,0,tool(5));
    push();
    assert(groups()[0].open && groups()[0].textContent.includes("result-5"), "expanded group lost on push");
    groups()[0].firstElementChild.click();
    push();
    assert(!groups()[0].open && !groups()[0].querySelector("pre"), "collapsed state lost on push");
    for (let i=0; i<35; i++) records.push({kind:"assistant",text:"history " + i});
    push();
    box.scrollTop = 15;
    socket.emit({type:"stream_event",provider:"codex",conversationId:conv.id,eventKind:"delta",text:"live"});
    assert(box.scrollTop === 15, "stream interrupted reading");
    const now = Date.now();
    Date.now = () => now + 9000;
    records.push({kind:"assistant",text:"live",ts:900},tool(6));
    socket.emit({type:"snapshot",snapshot});
    await tick();
    assert(detailReads === 2 && groups().length === 4 && !groups()[3].open, "running snapshot refresh");
    assert(!box.querySelector("#liveStreamTail") && box.scrollTop === 15, "duplicate stream or lost scroll");
    groups()[0].firstElementChild.click();
    const agy = {...conv, provider:"antigravity", id:"other", title:"Second fixture", status:"idle"};
    snapshot.antigravity.conversations = [agy];
    socket.emit({type:"snapshot",snapshot});
    records = [tool(1), {kind:"assistant",text:"🖼️ 工具输出图片 (1 张)",images:[img]}, tool(7),
      {kind:"assistant",text:"Final answer"}];
    [...document.querySelectorAll(".conv-item")].find(c => c.textContent.includes("Second fixture")).click();
    await tick();
    assert(groups().length === 1 && !groups()[0].open && !box.querySelector("img"), "state leaked across chats");
    assert(box.querySelector(".msg-assistant").textContent.includes("Final answer"), "answer was folded");
    groups()[0].firstElementChild.click();
    await tick();
    assert(groups()[0].querySelector("img") && groups()[0].textContent.includes("result-7"), "tool image details missing");
    report.textContent="FOLDING_PASS";
  } catch (err) { report.textContent="FOLDING_ERROR " + err.message; }
})();
</script>
"""


class CommandFoldingTest(unittest.TestCase):
    def test_conversation(self):
        self.run_page(CHECK)

    def test_live_activity(self):
        self.run_page("""
<script>
(async () => {
  const report = document.createElement("output");
  document.body.append(report);
  const $ = id => document.getElementById(id);
  const wait = (ms=25) => new Promise(resolve => setTimeout(resolve, ms));
  const assert = (ok, msg) => { if (!ok) throw Error(msg); };
  const box = $("messagesContainer");
  const start = Date.now() - 65000;
  const activity = (revision, phase="working", turnId="t") => ({turnId,phase,revision,startedAtMs:start});
  const emit = (data,id=conv.id) => socket.emit({type:"stream_event",eventKind:"activity",
    conversationId:id,provider:"codex",activity:data});
  try {
    await wait();
    const other = {...conv,id:"other",title:"Pinned",pinned:true,status:"idle"};
    snapshot.codex.conversations = [other];
    socket.emit({type:"init",agentOnline:true,snapshot});
    Object.assign(conv,{desktop:{turnId:"t"},activity:activity("a"),revision:"first"});
    snapshot.codex.conversations.push(conv);
    socket.emit({type:"snapshot",snapshot});
    assert($("convList").firstElementChild.textContent.includes("正在执行 · 1"),"running group");
    const top = document.querySelector(".conv-item");
    assert(top.textContent.includes("Fixture") && top.textContent.includes("01:0"),"running before pinned + timer");
    top.click();
    await wait();
    assert(box.textContent.includes("等待第一条输出") && $("liveActivity").offsetHeight > 0,"visible before output");
    const original = window.fetch;
    const reads = [];
    let finish;
    window.fetch = async (url, options) => {
      if (url !== "/api/rpc") return original(url, options);
      const {action,params} = JSON.parse(options.body);
      if (action !== "get_conversation") return original(url,options);
      reads.push(params.after);
      if (reads.length === 1) {
        await new Promise(resolve => { finish=resolve; });
        return Response.json({ok:true,detail:{...conv,revision:"second",
          entries:[{kind:"user",text:"question"},tool(1,{status:"running",output:""}),
            {kind:"guardian_review_group",items:[{status:"approved",reviewId:"r",ts:1}]}]}});
      }
      return Response.json({ok:true,detail:{...conv,revision:"third",keep:1,reviewCenter:{fromEntries:true},
        entries:[tool(1),{reuse:2},{kind:"assistant",text:"progress while running",ts:2}]}});
    };
    emit(activity("old","reply","old-turn"));
    assert(!$("liveActivity").textContent.includes("正在回复"),"ignore stale turn");
    emit(activity("b","tool"));
    assert($("liveActivity").textContent.includes("调用工具"),"tool phase");
    await wait(420);
    assert(reads.join()==="first","first incremental request");
    emit(activity("c","working"));
    emit(activity("d","reply"));
    await wait(30);
    assert(reads.length===1,"no overlapping reads");
    finish();
    await wait();
    const group = box.querySelector(".tool-group");
    assert(group && !group.open,"folded live tool");
    const audit = box.querySelector(".guardian-group-card");
    assert(audit && !audit.open && !audit.lastElementChild.children.length,"lazy audit details");
    audit.firstElementChild.click();
    group.firstElementChild.click();
    await wait(470);
    assert(reads.join()==="first,second","coalesced follow-up");
    assert(box.querySelector(".guardian-group-card").open && box.querySelector(".guardian-list").children.length,
      "reuse audit and preserve open state");
    assert(box.querySelectorAll(".tool-group").length===1 && box.querySelector(".tool-group").open &&
      box.textContent.includes("result-1") && box.textContent.includes("question") &&
      box.textContent.includes("progress while running"),"live suffix merge");
    assert($("liveActivity").textContent.includes("正在回复"),"reply phase");
    socket.emit({type:"agent_status",agentOnline:false});
    assert($("liveActivity").textContent.includes("离线"),"offline status");
    conv.status="idle";
    delete conv.activity;
    delete conv.desktop;
    delete conv.revision;
    records = [{kind:"assistant",text:"final response"}];
    socket.emit({type:"init",agentOnline:true,snapshot});
    await wait();
    assert($("liveActivity").classList.contains("hidden") && !document.querySelector(".conv-section")
      && box.textContent.includes("final response"),"completed and reconnected");
    report.textContent="FOLDING_PASS";
  } catch (err) { report.textContent="FOLDING_ERROR " + err.message; }
})();
</script>
""")

    def test_delivery_and_tasks(self):
        self.run_page("""
<script>
(async () => {
  const report = document.createElement("output");
  document.body.append(report);
  const tick = () => new Promise(r => setTimeout(r, 25));
  const $ = id => document.getElementById(id);
  const assert = (ok, msg) => { if (!ok) throw Error(msg); };
  const input = $("composerInput");
  const type = text => { input.value = text; input.dispatchEvent(new Event("input")); };
  const init = () => socket.emit({type:"init",agentOnline:true,snapshot});
  const update = () => socket.emit({type:"snapshot",snapshot});
  const clickChat = title => [...document.querySelectorAll(".conv-item")].find(c => c.textContent.includes(title)).click();
  try {
    await tick();
    const baseFetch = window.fetch;
    const actions = [];
    let mode = "reject";
    window.fetch = async (url, options) => {
      if (url !== "/api/rpc") return baseFetch(url, options);
      const req = JSON.parse(options.body);
      actions.push(req);
      if (req.action === "message_status") return Response.json({ok:true,state:"confirmed",result:{ok:true}});
      if (mode === "reject") return Response.json({ok:false,error:"offline"},{status:503});
      if (mode === "lost") throw new TypeError("disconnected");
      return Response.json({ok:true});
    };
    snapshot.deliveryVersion = 1;
    conv.activeTurnId = "run1";
    const other = {id:"other",provider:"antigravity",title:"Other",status:"idle",outcome:{ts:123,status:"completed"}};
    snapshot.antigravity.conversations = [other];
    init();
    clickChat("Fixture");
    await tick();
    assert(!$("queueBtn").classList.contains("hidden"), "queue hidden");
    assert($("composerSendBtn").getBoundingClientRect().right <= innerWidth + 1, "composer overflow");
    type("kept text");
    $("composerSendBtn").click();
    await tick();
    assert(input.value === "kept text" && !$("messagesContainer").textContent.includes("kept text"), "failed send lost text or ghost");
    assert($("deliveryStatus").textContent.includes("重试"), "retry missing");
    assert(actions[0].params.mode === "steer" && actions[0].params.expectedTurnId === "run1", "immediate guidance");
    clickChat("Other");
    await tick();
    assert(input.value === "", "draft leaked");
    type("independent draft");
    clickChat("Fixture");
    await tick();
    assert(input.value === "kept text", "draft missing");
    mode = "ok";
    $("queueBtn").click();
    await tick();
    assert(actions.at(-1).action === "enqueue_message" && !input.value, "queue not acknowledged");
    snapshot.queues = [{ provider:"codex",conversationId:conv.id,version:"v",items:[{id:"x",prompt:"queued task"}]}];
    update();
    $("queueSummary").click();
    $("queueItems").querySelector("button").click();
    $("queuePrompt").value = "edited";
    $("editQueueForm").requestSubmit();
    await tick();
    assert(actions.at(-1).params.prompt === "edited" && actions.at(-1).params.version === "v", "edit not saved");
    snapshot.queues = [];
    mode = "lost";
    type("lost response");
    $("composerSendBtn").click();
    await tick();
    assert(actions.at(-1).action === "message_status" && !input.value, "no receipt recovery");
    assert(actions.at(-1).params.clientMessageId === actions.at(-2).params.clientMessageId, "id not preserved");
    socket.emit({type:"stream_event",provider:"codex",conversationId:conv.id,eventKind:"delta",text:"partial"});
    conv.status = "idle";
    delete conv.activeTurnId;
    conv.outcome = {ts:234,status:"completed",turnId:"run1"};
    records = [{kind:"assistant",text:"full final"}];
    const n = detailReads;
    init();
    await tick();
    assert(detailReads > n && $("messagesContainer").textContent.includes("full final") &&
      !$("messagesContainer").textContent.includes("partial"), "reconnect missed result");
    other.outcome.ts = 345;
    snapshot.pendingApprovals = [{approvalId:"q",threadId:conv.id,provider:"codex",kind:"question",questions:[]}];
    update();
    $("tasksBtn").click();
    assert($("taskList").querySelectorAll("button").length === 2, "task center items");
    assert($("taskList").firstElementChild.dataset.status === "question", "question not prioritized");
    $("taskFilters").querySelector('[data-filter="unread"]').click();
    assert($("taskList").childElementCount === 1 && $("taskList").textContent.includes("Other"), "unread filter");
    $("taskList").firstElementChild.click();
    await tick();
    assert(input.value === "independent draft" && $("tasksModal").classList.contains("hidden"), "task jump");
    const draft = new ChatDrafts(()=>{}).get("antigravity:other");
    assert(draft.text === "independent draft", "draft not durable");
    const images = [{name:"draft.png", dataUrl:"data:image/png;base64,AAAA"}];
    report.textContent = "opening attachment store";
    const cache = new ChatDrafts(()=>{});
    const key = "codex:with-images";
    cache.get(key).text = "attached";
    cache.get(key).images = images;
    cache.save(key, true);
    await cache.attachments(key);
    report.textContent = "restoring attachments";
    const restored = new ChatDrafts(()=>{}).get(key);
    await restored.loading;
    assert(restored.images[0]?.dataUrl === images[0].dataUrl, "attachments not durable");
    cache.clear(key);
    assert(!new ChatDrafts(()=>{}).get(key).text, "draft persisted after clear");
    report.textContent = "FOLDING_PASS";
  } catch (err) { report.textContent = "ERROR " + err.message; }
})();
</script>
""")

    def test_notices_and_annotations(self):
        self.run_page(r"""
<script>
(async () => {
  const report = document.createElement("output");
  document.body.append(report);
  const tick = () => new Promise(r => setTimeout(r, 35));
  const $ = id => document.getElementById(id);
  const assert = (ok, msg) => { if (!ok) throw Error(msg); };
  const diff = {isGitRepo:true,cwd:"work",branch:"feature",files:["M sample.js"],
    diffText: 'diff --git a/sample.js b/sample.js\n--- a/sample.js\n+++ b/sample.js\n@@ -5,2 +5,3 @@\n-old\n+<b>new</b>\n+second\n last\n'};
  const calls = [];
  let fail = true;
  try {
    await tick();
    const baseFetch = window.fetch;
    window.fetch = async (url, opts) => {
      if (url !== "/api/rpc") return baseFetch(url,opts);
      const req = JSON.parse(opts.body);
      if (req.action === "get_review_diff") return Response.json({ok:true,diff});
      if (req.action === "get_conversation") return Response.json({ok:true,detail:detail()});
      calls.push(req);
      return fail ? Response.json({ok:false,error:"rejected"},{status:400}) : Response.json({ok:true});
    };
    conv.status = "idle";
    socket.emit({type:"init",agentOnline:true,snapshot});
    const notice = {type:"activity_notice",kind:"approval",provider:"codex",conversationId:"sample",eventId:"a"};
    socket.emit(notice);
    socket.emit(notice);
    assert(document.querySelectorAll(".task-notice").length === 1, "duplicate notice");
    document.querySelector(".task-notice").click();
    await tick();
    assert(!$("reviewCenterModal").classList.contains("hidden") && $("activeTitle").textContent.includes("Fixture"), "notice jump");
    $("noticeTasks").click();
    await tick();
    socket.emit({...notice,eventId:"b",kind:"completed"});
    assert(!document.querySelector(".task-notice"), "muted notice");
    const ta = $("composerInput");
    ta.value = "do not lose me";
    ta.dispatchEvent(new Event("input"));
    document.querySelector('[data-rtab="diff"]').click();
    await tick();
    const lines = () => [...$("reviewDiffContent").querySelectorAll("button")];
    assert(lines().length === 4 && !document.querySelector("#reviewDiffContent b"), "incorrect hunk or HTML");
    assert(lines()[0].title.includes("旧 5") && lines()[2].title.includes("新 6"), "line numbers");
    assert(gitDiffPath('"a/\\346\\265\\213\\350\\257\\225.js"') === "测试.js", "quoted filename");
    assert(lines()[2].getBoundingClientRect().right <= innerWidth+1, "diff overflow");
    const save = (i, text, count) => {
      lines()[i].click();
      $("annotationRange").value = String(count);
      $("annotationRange").dispatchEvent(new Event("change"));
      $("annotationText").value = text;
      $("annotationForm").requestSubmit();
    };
    save(0,"old note",1);
    save(1,"new note",2);
    assert(document.querySelectorAll(".annotated").length === 3, "line highlighting");
    $("annotationList").querySelector("button").click();
    $("annotationText").value = "edit";
    $("annotationForm").requestSubmit();
    $("refreshDiffBtn").click();
    await tick();
    assert($("annotationList").childElementCount === 2, "refresh lost notes");
    const backup = diff.diffText;
    diff.diffText = backup.replace("+second","+changed");
    $("submitAnnotations").click();
    await tick();
    assert(!calls.length, "sent stale annotation");
    diff.diffText = backup;
    $("submitAnnotations").click();
    await tick();
    assert(calls.length === 1 && $("annotationList").childElementCount === 2, "rejection lost notes");
    fail = false;
    $("submitAnnotations").click();
    await tick();
    const req = calls[1];
    assert(req.action === "send_message" && req.params.conversationId === "sample" && req.params.clientMessageId, "message target");
    const text = req.params.prompt;
    assert(["新 5–6","旧 5","new note","edit","sample.js","<b>new</b>","second"].every(s=>text.includes(s)), "missing annotations");
    assert(ta.value === "do not lose me", "composer draft overwritten");
    assert($("reviewCenterModal").classList.contains("hidden") && !$("annotationList").childElementCount, "ack not cleared");
    records = [{kind:"file_diff",ts:110,title:"change",diff:"--- local.ts\n@@ -4 +4 @@\n-old\n+new"}];
    socket.emit({type:"conversation_detail_push",provider:"codex",conversationId:"sample",detail:detail()});
    document.querySelector(".annotate-change").click();
    assert($("reviewDiffMeta").textContent.includes("历史变更") && lines().length===2, "recorded change");
    assert($("reviewDiffFiles").textContent.includes("+1 −1"), "statistics");
    save(1, "check source", 1);
    $("submitAnnotations").click();
    await tick();
    assert(calls.length===3 && calls[2].params.prompt.includes("历史变更") && calls[2].params.prompt.includes("local.ts"), "snapshot message");
    report.textContent = "FOLDING_PASS";
  } catch (err) { report.textContent = "ERROR " + err.message; }
})();
</script>
""")

    def test_native_desktop_queue(self):
        self.run_page("""
<script>
(async () => {
  const report = document.createElement("output");
  document.body.append(report);
  const tick = () => new Promise(r => setTimeout(r, 35));
  const $ = id => document.getElementById(id);
  const hidden = id => $(id).classList.contains("hidden");
  const assert = (ok, msg) => { if (!ok) throw Error(msg); };
  try {
    await tick();
    const baseFetch = window.fetch;
    const actions = [];
    const queue = {items:[{id:"original",phone:false,prompt:"from PC"}]};
    window.fetch = async (url, options) => {
      if (url.includes("/api/conversations/")) return Response.json({detail:{...detail(),desktopQueue:queue}});
      if (url !== "/api/rpc") return baseFetch(url, options);
      const req = JSON.parse(options.body);
      actions.push(req);
      if (req.action === "enqueue_desktop") queue.items.push({id:"new",phone:true,prompt:req.params.prompt});
      if (req.action === "cancel_desktop") queue.items = queue.items.filter(i=>i.id!==req.params.id);
      return Response.json({ok:true,notice:"native queue"});
    };
    snapshot.deliveryVersion = 1;
    conv.desktop = {turnId:"owned-by-PC"};
    socket.emit({type:"init",agentOnline:true,snapshot});
    document.querySelector(".conv-item").click();
    await tick();
    assert($("activeRunBadge").textContent.includes("桌面"),"desktop label");
    assert(hidden("interruptBtn") && hidden("mobileInterruptBtn") && hidden("composerApprovalWrap"),"invalid controls");
    assert(hidden("queueBtn") && $("composerSendBtn").textContent==="排入下一轮","wrong mode");
    $("openReviewCenterBtn").click();
    assert(hidden("reviewTabStartBtn") && $("reviewModalSub").textContent.includes("Codex"),"desktop review mode");
    $("reviewCenterModal").classList.add("hidden");
    assert($("composerSendBtn").getBoundingClientRect().right <= innerWidth + 1, "composer overflow");
    assert(!$("nativeItems").querySelector("button"),"desktop item cancellable");
    $("composerInput").value = "keep in same thread <img>";
    $("composerInput").dispatchEvent(new Event("input"));
    $("composerSendBtn").click();
    await tick();
    const {action,params} = actions[0];
    assert(action==="enqueue_desktop" && params.expectedTurnId==="owned-by-PC" && params.clientMessageId,"native target");
    assert(!params.approvalPolicy && !params.model && params.conversationId===conv.id,"incorrect desktop overrides");
    $("nativeQueue").open=true;
    assert($("nativeItems").textContent.includes("<img>") && !$("nativeItems").querySelector("img"),"message rendering");
    assert($("nativeItems").querySelectorAll("button").length===1, "only phone entries should have buttons");
    $("nativeItems").querySelector("button").click();
    await tick();
    assert(actions[1].action==="cancel_desktop" && actions[1].params.id==="new","cancel target");
    assert(!$("nativeItems").querySelector("button"),"cancel not reflected");
    queue.items = [];
    conv.desktop = {writerLocked:true,lastTurnId:"completed-on-PC"};
    conv.status="idle";
    socket.emit({type:"snapshot",snapshot});
    await tick();
    assert($("activeRunBadge").textContent==="桌面待命" && $("composerSendBtn").textContent==="交给桌面","idle desktop status");
    assert(hidden("queueBtn") && hidden("composerApprovalWrap") && hidden("interruptBtn"),"idle desktop controls");
    $("composerInput").value = "idle message";
    $("composerInput").dispatchEvent(new Event("input"));
    $("composerSendBtn").click();
    await tick();
    const idle = actions[2];
    assert(idle.action==="enqueue_desktop" && idle.params.expectedIdleTurnId==="completed-on-PC" &&
      !idle.params.expectedTurnId && !idle.params.approvalPolicy && idle.params.conversationId===conv.id,"idle wrong target");
    assert(!hidden("nativeQueue") && $("nativeItems").textContent.includes("idle message"),"idle queued");
    queue.items = [];
    conv.desktop.lastTurnId="new-short-turn";
    socket.emit({type:"snapshot",snapshot});
    await tick();
    assert(hidden("nativeQueue"),"idle result did not refresh");
    conv.desktop = {};
    conv.status="idle";
    socket.emit({type:"snapshot",snapshot});
    await tick();
    assert(hidden("nativeQueue") && hidden("desktopHint") && !hidden("composerApprovalWrap"),"idle state not restored");
    assert($("composerSendBtn").textContent==="发送","idle send");
    report.textContent = "FOLDING_PASS";
  } catch (err) { report.textContent = "ERROR " + err.message; }
})();
</script>
""")

    def test_remote_handoff(self):
        self.run_page("""
<script>
(async () => {
  const report = document.createElement("output");
  document.body.append(report);
  const tick = () => new Promise(r => setTimeout(r, 30));
  const $ = id => document.getElementById(id);
  const hidden = id => $(id).classList.contains("hidden");
  const assert = (ok, msg) => { if (!ok) throw Error(msg); };
  try {
    await tick();
    const baseFetch = window.fetch;
    const calls = [], copies = [];
    Object.defineProperty(navigator,"clipboard",{value:{writeText:async text=>copies.push(text)}});
    let allow = false;
    window.confirm = () => allow;
    window.fetch = async (url, options) => {
      if (url !== "/api/rpc") return baseFetch(url, options);
      calls.push(JSON.parse(options.body));
      return Response.json({ok:true});
    };
    const info = {hostname:"My PC",pid:777,canOpenRemoteSettings:true};
    conv.desktop = {turnId:"desktop-turn"};
    conv.title = "Fixture <img>";
    conv.cwd = "work/" + "project".repeat(20);
    socket.emit({type:"init",agentOnline:true,agentInfo:info,snapshot});
    document.querySelector(".conv-item").click();
    await tick();
    assert(!hidden("remoteBtn"),"remote launch");
    const message = "my local unsent instructions";
    $("composerInput").value = message;
    $("composerInput").dispatchEvent(new Event("input"));
    $("remoteBtn").click();
    assert(!hidden("remoteModal") && $("remoteHost").textContent === "My PC","missing setup");
    assert($("remoteThread").textContent === conv.title && !$("remoteThread").querySelector("img"),"unsafe title");
    assert(!$("copyRemoteDraft").disabled,"draft not ready");
    $("copyRemoteTitle").click();
    $("copyRemoteDraft").click();
    await tick();
    assert(copies[0]===conv.title && copies[1]===message && $("composerInput").value===message,"destructive copy");
    $("remotePairing").open = true;
    const body = $("remoteModal").querySelector(".modal-body");
    assert(body.scrollWidth<=body.clientWidth+1,"remote panel overflow");
    $("openRemoteSettings").click();
    assert(!calls.length,"opening or copy sent a command");
    allow = true;
    $("openRemoteSettings").click();
    await tick();
    assert(calls.length===1 && calls[0].action==="open_remote_settings" && calls[0].params.agentPid===777 &&
      calls[0].params.confirmed===true && calls[0].params.conversationId===conv.id,"settings request");
    assert(!JSON.stringify(calls).includes(message),"draft left device");
    conv.desktop.turnId="another";
    socket.emit({type:"snapshot",snapshot});
    assert($("copyRemoteDraft").disabled && $("remoteState").classList.contains("changed"),"stale turn");
    socket.emit({type:"agent_status",agentOnline:false});
    assert($("openRemoteSettings").disabled,"offline action");
    $("remoteModal").dispatchEvent(new KeyboardEvent("keydown",{key:"Escape"}));
    assert(hidden("remoteModal"),"Escape");
    delete conv.desktop;
    conv.activeTurnId="mine";
    socket.emit({type:"snapshot",snapshot});
    assert(hidden("remoteBtn") && $("composerSendBtn").textContent==="立即引导","Agent controls changed");
    assert(calls.length===1,"unexpected command");
    report.textContent = "FOLDING_PASS";
  } catch(err) { report.textContent = "ERROR "+err.message; }
})();
</script>
""")

    def test_accounts_and_limits(self):
        self.run_page("""
<script>
(async () => {
  const output = document.createElement("output");
  document.body.append(output);
  const el = id => document.getElementById(id);
  const tick = () => new Promise(resolve=>setTimeout(resolve,50));
  const assert = (ok,msg)=>{if(!ok)throw Error(msg)};
  try {
    await tick();
    const limits = {cacheCount:40,cacheMiB:12,imageMiB:64,transferMiB:0};
    const resources = {limits,imageBytes:1048576,cacheBytes:2048,cacheCount:2,transferBytes:999,month:"2026-12"};
    const admin = {id:"admin",username:"admin",isAdmin:true,paired:true,resources,enabled:true,online:true};
    const data = {defaults:limits,maxima:{cacheCount:500,cacheMiB:32,imageMiB:4096,transferMiB:1048576},
      applications:[{id:"a",username:"member"}],accounts:[admin]};
    const calls=[];
    const api=async(url,opts={})=>{
      if(opts.method==="POST"){
        const p=JSON.parse(opts.body);
        calls.push(p);
        if(p.action==="approve"){
          data.accounts.push({...data.applications.pop(),enabled:true,resources:{...resources,limits:p.limits}});
        }
        return {ok:true,account:{username:p.username||"member"}};
      }
      return data;
    };
    bindAccounts(admin,api,()=>{});
    socket.emit({type:"init",agentOnline:true,snapshot,resources});
    await tick();
    if(matchMedia("(max-width:768px)").matches) document.querySelector('[data-mtab="usage"]').click();
    assert(el("resourceManage").offsetHeight && el("resourceManage").textContent.includes("1 待审批"),"pending badge");
    assert(el("resourceSummary").children.length===4 && el("resourceSummary").textContent.includes("1 / 64"),"usage");
    el("resourceManage").click();
    await tick();
    const form=el("pendingAccounts").querySelector("form");
    form.elements.imageMiB.value=20;
    form.elements.transferMiB.value=100;
    form.requestSubmit();
    await tick();
    assert(calls[0].action==="approve" && calls[0].limits.imageMiB===20 && calls[0].limits.transferMiB===100,"approve limits");
    assert(el("pendingAccounts").classList.contains("hidden") && el("accountRows").children.length===2,"members");
    const member=el("accountRows").lastElementChild;
    member.querySelector("summary").click();
    const quota=member.querySelector("form");
    quota.elements.cacheCount.value=56;
    quota.requestSubmit();
    await tick();
    assert(calls.at(-1).action==="limits" && calls.at(-1).id==="a" && calls.at(-1).limits.cacheCount===56,"save limits");
    const panel=el("accountsModal").querySelector(".modal-body");
    assert(panel.scrollWidth<=panel.clientWidth+1,"mobile overflow");
    el("accountRows").lastElementChild.querySelector(".account-actions button").click();
    el("accountPassword").value="example-pass";
    window.confirm=()=>true;
    el("accountForm").requestSubmit();
    await tick();
    assert(calls.at(-1).action==="reset" && calls.at(-1).id==="a","reset password");
    output.textContent="FOLDING_PASS";
  } catch(e){output.textContent="FOLDING_ERROR "+e.message}
})();
</script>
""")

    def test_account_registration(self):
        self.run_page("""
<script>
(async()=>{
  const output=document.createElement("output");
  document.body.append(output);
  const el=id=>document.getElementById(id);
  const tick=()=>new Promise(resolve=>setTimeout(resolve,50));
  try {
    await tick();
    el("switchLogin").click();
    el("loginUsername").value="member";
    el("loginPassword").value="member-test";
    el("loginForm").requestSubmit();
    await tick();
    if(!el("applicationHint").textContent.includes("申请已提交")||el("loginPassword").value||
        el("loginUsername").value!=="member"||!el("appShell").classList.contains("hidden"))
      throw Error("pending user entered app");
    output.textContent="FOLDING_PASS";
  } catch(e){output.textContent="FOLDING_ERROR "+e.message}
})();
</script>
""", mock=MOCK.replace("authenticated: true","authenticated: false"))

    def test_member_scope(self):
        self.run_page("""
<script>
(async()=>{
  const output=document.createElement("output");
  document.body.append(output);
  const el=id=>document.getElementById(id);
  const tick=()=>new Promise(resolve=>setTimeout(resolve,50));
  try {
    await tick();
    localStorage.setItem("ai-online.draft.codex:sample",JSON.stringify({text:"administrator"}));
    socket.emit({type:"init",agentOnline:true,snapshot,resources:{imageBytes:0,cacheBytes:0,cacheCount:0,transferBytes:0,
      limits:{imageMiB:64,cacheMiB:8,cacheCount:20,transferMiB:0},month:"2026-12"}});
    document.querySelector(".conv-item").click();
    await tick();
    if(el("composerInput").value || !el("resourceManage").classList.contains("hidden") ||
       !el("manageAccounts").classList.contains("hidden")) throw Error("scope");
    el("composerInput").value="new draft";
    el("composerInput").dispatchEvent(new Event("input"));
    if(!localStorage.getItem("ai-online.draft.guest.codex:sample")?.includes("new draft"))
      throw Error("draft not scoped");
    el("accountWelcome").click();
    let blob;
    URL.createObjectURL = b=>{blob=b;return "blob:mock"};
    HTMLAnchorElement.prototype.click=()=>{};
    window.fetch = async (url,opts) => {
      if (url==="/api/account/pair" && opts.headers["X-AI-Account"]==="guest")
        return Response.json({ok:true,agentToken:"test-only"});
      return Response.json({ok:false});
    };
    el("pairPassword").value="example-password";
    el("pairForm").requestSubmit();
    await tick();
    const config=JSON.parse(await blob.text());
    if(config.agentToken!=="test-only" || config.serverWsUrl!=="wss://"+location.host+"/ws/agent" ||
       el("pairPassword").value || !el("accountWelcome").classList.contains("hidden"))
      throw Error("config");
    output.textContent="FOLDING_PASS";
  } catch(e){output.textContent="FOLDING_ERROR "+e.message}
})();
</script>
""",mock=MOCK.replace("authenticated: true","authenticated: true,account:{id:'guest',username:'member',isAdmin:false,paired:false}"))

    def run_page(self, check, mock=MOCK):
        candidates = [shutil.which(name) for name in ("chromium", "google-chrome", "msedge")]
        for root, child in [("ProgramFiles", "Google/Chrome/Application/chrome.exe"),
                            ("ProgramFiles(x86)", "Microsoft/Edge/Application/msedge.exe")]:
            candidates.append(str(Path(os.environ.get(root, "")) / child))
        browser = next((p for p in candidates if p and Path(p).is_file()), None)
        if not browser:
            self.skipTest("Chrome or Edge is required")
        page = (STATIC / "index.html").read_text(encoding="utf-8")
        page = page.replace('"/static/', '"/')
        page = page.replace("</head>", mock + "</head>").replace("</body>", check + "</body>")
        # Keep the load event open until the async checks (including real IndexedDB
        # transactions) finish. Chrome's virtual time does not wait for disk I/O.
        page = page.replace("</body>", """
          <img src="/wait" hidden>
          <script>
            const watch = setInterval(() => {
              const text = document.querySelector("output")?.textContent || "";
              if (text.includes("PASS") || text.includes("ERROR")) {
                clearInterval(watch);
                new Image().src = "/ready";
              }
            }, 10);
          </script></body>""")
        ready = threading.Event()

        class Fixture(SimpleHTTPRequestHandler):
            def __init__(self, *args, **kwargs):
                super().__init__(*args, directory=str(STATIC), **kwargs)

            def log_message(self, *args):
                pass

            def do_GET(self):
                if self.path == "/":
                    self.send_response(200)
                    self.send_header("Content-Type", "text/html; charset=utf-8")
                    self.end_headers()
                    self.wfile.write(page.encode())
                elif self.path in ("/wait", "/ready"):
                    if self.path == "/ready":
                        ready.set()
                    else:
                        ready.wait(7)
                    self.send_response(204)
                    self.end_headers()
                else:
                    super().do_GET()

        server = ThreadingHTTPServer(("127.0.0.1", 0), Fixture)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        with tempfile.TemporaryDirectory() as tmp:
            for width in (1280, 390):
                with self.subTest(width=width):
                    ready.clear()
                    proc = subprocess.run(
                        [browser, "--headless", "--disable-gpu", "--disable-background-networking",
                         "--no-first-run", "--user-data-dir=" + str(Path(tmp) / f"profile-{width}"),
                         f"--window-size={width},800", "--dump-dom",
                         f"http://127.0.0.1:{server.server_port}/"], capture_output=True, timeout=30)
                    dom = proc.stdout.decode("utf-8", errors="replace")
                    report = dom.rpartition("<output>")[2].partition("</output>")[0]
                    self.assertEqual(report, "FOLDING_PASS", report or "Missing browser result")
