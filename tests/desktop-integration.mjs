// Two independent Codex app-servers, a disposable profile, and a loopback-only Responses fixture.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { randomUUID } from "node:crypto";
import { readDesktopTurns } from "../agent/desktop-sessions.mjs";
import { runningDesktop } from "../agent/codex-activity.mjs";
import { CodexBridge } from "../agent/codex-bridge.mjs";
import { Delivery } from "../agent/delivery.mjs";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "ai-online-codex-"));
const children = [];
const responses = [];
const desktopModel = "gpt-6.3-astra";
const fixture = http.createServer((req, res) => {
  req.resume();
  if (!req.url.endsWith("/responses")) return res.end('{"data":[]}');
  const id = "resp_" + (responses.length + 1);
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  const emit = (type, fields) => res.write("event: " + type + "\ndata: " + JSON.stringify({type, ...fields}) + "\n\n");
  emit("response.created", {response:{id,status:"in_progress"}});
  responses.push(() => {
    const item = {type:"message", id:"msg_" + id, role:"assistant", content:[{type:"output_text", text:"ready"}]};
    emit("response.output_item.added", {output_index:0,item:{...item,content:[]}});
    emit("response.output_item.done", {output_index:0,item});
    emit("response.completed", {response:{id,status:"completed",output:[item]}});
    res.end();
  });
});
async function until(condition, attempts=120) {
  for (let i=0;i<attempts;i++) {
    if (await condition()) return;
    await sleep(100);
  }
  throw Error("Fixture timed out");
}
async function start(command, name) {
  const env = {CODEX_HOME:home, CODEX_SQLITE_HOME:home, HOME:home, USERPROFILE:home,
    GIT_ALLOW_PROTOCOL:"file", GIT_TERMINAL_PROMPT:"0", GIT_CONFIG_NOSYSTEM:"1"};
  for (const key of ["PATH","SystemRoot","WINDIR","TEMP","TMP","PATHEXT","ComSpec"]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  const proc = spawn(command, ["app-server"], {cwd:path.join(home,"project"), env, windowsHide:true, stdio:["pipe","pipe","pipe"]});
  children.push(proc);
  proc.stderr.on("data", chunk => { if (process.env.FIXTURE_DEBUG) console.error(String(chunk).slice(-350)); });
  const pending = new Map();
  const events = [];
  let n = 0;
  readline.createInterface({input:proc.stdout}).on("line", line => {
    const frame = JSON.parse(line);
    if (frame.method) {
      events.push(frame);
      if (process.env.FIXTURE_DEBUG && ["error","turn/completed","warning"].includes(frame.method)) console.log(JSON.stringify(frame).slice(0,500));
    }
    else pending.get(frame.id)?.(frame);
  });
  const send = frame => proc.stdin.write(JSON.stringify(frame) + "\n");
  const rpc = (method,params) => new Promise((resolve,reject) => {
    const id = ++n;
    const timer = setTimeout(() => reject(Error(method+" timed out")),15000);
    pending.set(id, frame => {
      pending.delete(id);
      clearTimeout(timer);
      if (frame.error) reject(Error(frame.error.message));
      else resolve(frame.result);
    });
    send({id,method,params});
  });
  await rpc("initialize",{clientInfo:{name, title:name, version:"0.1.0"},capabilities:{experimentalApi:true,requiredHumanApproval:name==="fixture_mobile"}});
  send({method:"initialized"});
  return {rpc,events,close:()=>proc.stdin.end()};
}
try {
  const cwd = path.join(home,"project");
  fs.mkdirSync(cwd);
  fixture.listen(0,"127.0.0.1");
  await once(fixture,"listening");
  fs.writeFileSync(path.join(home,"config.toml"), [
    'model_provider = "fixture"', 'model = "gpt-5.4"', 'approval_policy = "never"', 'sandbox_mode = "read-only"',
    '[features]', 'plugins = false', 'apps = false',
    '[model_providers.fixture]', 'name = "Fixture"', 'base_url = "http://127.0.0.1:'+fixture.address().port+'/v1"',
    'wire_api = "responses"', 'requires_openai_auth = false', 'supports_websockets = false', ''
  ].join("\n"));
  const owner = await start(process.argv[2] || "codex", "fixture_owner");
  const peer = await start(process.argv[3] || process.argv[2] || "codex", "fixture_mobile");
  const {thread} = await owner.rpc("thread/start",{cwd,model:desktopModel,modelProvider:"fixture",approvalPolicy:"never",sandbox:"read-only"});
  const threadId = thread.id;
  const msg = text => [{type:"text",text,text_elements:[]}];
  const {turn} = await owner.rpc("turn/start",{threadId,input:msg("reply ready")});
  await until(()=>responses.length || owner.events.some(e=>e.method==="turn/completed"));
  assert.ok(responses.length);
  await sleep(700);
  const delivery = new Delivery(":memory:", {changed(){}});
  const bridge = new CodexBridge({receipt:id=>delivery.receipt(id)});
  bridge.online = true;
  bridge.request = peer.rpc;
  bridge.desktop.read = ids => readDesktopTurns(ids,home,"fixture_owner");
  bridge.scanRunning = () => runningDesktop(home,"fixture_owner");
  bridge._readGuardianReviewsForThread = () => [];
  await bridge.refreshActivity();
  const summary = () => bridge.getSnapshot().conversations.find(c=>c.id === threadId);
  assert.equal(summary()?.activity?.turnId,turn.id);
  const liveDetail = await bridge.getConversation(threadId);
  assert.ok(liveDetail.entries.some(e=>e.kind==="user" && e.text==="reply ready"));
  assert.equal((await bridge.getConversation(threadId,liveDetail.revision)).entries.length,0);
  await bridge.refreshThreads();
  assert.equal(summary()?.desktop?.turnId,turn.id);
  assert.equal(summary().activeTurnId,undefined);
  assert.equal(summary().status,"running");
  const loaded = async server => (await server.rpc("thread/loaded/list",{})).data.includes(threadId);
  assert.equal(await loaded(owner),true);
  assert.equal(await loaded(peer),false);
  await assert.rejects(bridge.sendMessage({conversationId:threadId,mode:"start",prompt:"unexpected"}),/桌面/);
  await assert.rejects(peer.rpc("turn/steer",{threadId,expectedTurnId:turn.id,input:msg("test steer")}),/thread not found/);
  await assert.rejects(peer.rpc("turn/interrupt",{threadId,turnId:turn.id}),/thread not found/);
  const params = {provider:"codex",conversationId:threadId,expectedTurnId:turn.id,clientMessageId:randomUUID(),prompt:"follow up"};
  const send = p => delivery.once("enqueue_desktop",p,()=>delivery.immediate(p,()=>bridge.desktop.enqueue(p)));
  const result = await send(params);
  assert.ok(result.nativeId);
  assert.deepEqual(await send(params),result);
  const cancel = await send({...params,clientMessageId:randomUUID(),prompt:"cancel me"});
  assert.equal((await bridge.desktop.list(threadId)).items.filter(i=>i.phone).length,2);
  await bridge.desktop.cancel({conversationId:threadId,id:cancel.nativeId});
  const queue = await owner.rpc("thread/queue/list",{threadId});
  assert.deepEqual(queue.data.map(i=>i.id),[result.nativeId]);
  assert.equal(queue.data[0].input[0].text,params.prompt);
  responses[0]();
  const starts = () => owner.events.filter(e=>e.method==="turn/started");
  await until(()=>responses.length===2 && starts().length===2);
  assert.equal(starts()[1].params.threadId,threadId);
  const second = starts()[1].params.turn.id;
  assert.notEqual(second,turn.id);
  await until(()=>bridge.desktop.current(threadId,true).turnId===second);
  await assert.rejects(send({...params,clientMessageId:randomUUID()}),/回合已变化/);
  assert.equal((await bridge.desktop.list(threadId)).items.length,0);
  assert.equal(await loaded(peer),false);
  await bridge.refreshActivity();
  assert.equal(summary().desktop.turnId,second);
  assert.equal(summary().activity.turnId,second);
  responses[1]();
  await until(()=>owner.events.filter(e=>e.method==="turn/completed").length===2);
  await until(()=>bridge.desktop.current(threadId,true).outcome?.turnId===second);
  await bridge.refreshActivity();
  assert.equal(summary().activity,undefined);
  assert.equal(summary().status,"idle");
  assert.equal(summary().outcome.status,"completed");
  assert.equal(bridge.getSnapshot().conversations.length,1);
  assert.equal(responses.length,2);
  if (process.platform === "win32") {
    // The desktop navigates elsewhere and stops watching the original thread.
    // Its app-server still owns that idle writer. Only the target should run.
    const {thread:other} = await owner.rpc("thread/start",{cwd,model:"gpt-5.4",modelProvider:"fixture",approvalPolicy:"never",sandbox:"read-only"});
    await owner.rpc("thread/unsubscribe",{threadId});
    await sleep(1200);
    assert.equal(await loaded(owner),true);
    await bridge.refreshThreads();
    assert.equal(summary().desktop.writerLocked,true);
    assert.equal(summary().desktop.lastTurnId,second);
    assert.equal(summary().status,"idle");
    await assert.rejects(peer.rpc("thread/resume",{threadId,excludeTurns:true}),/active writer/);
    const idle = {provider:"codex",conversationId:threadId,expectedIdleTurnId:second,
      clientMessageId:randomUUID(),prompt:"deliver only to background session"};
    const receipt = await send(idle);
    assert.ok(receipt.nativeId);
    assert.deepEqual(await send(idle),receipt);
    const started = Date.now();
    await until(()=>responses.length===3,240);
    await until(()=>bridge.desktop.current(threadId,true).turnId);
    assert.equal(await loaded(peer),false);
    const third = bridge.desktop.current(threadId,true).turnId;
    assert.notEqual(third,second);
    assert.equal((await bridge.desktop.list(threadId)).items.length,0);
    assert.equal((await owner.rpc("thread/read",{threadId:other.id,includeTurns:true})).thread.turns.length,0);
    responses[2]();
    await until(()=>bridge.desktop.current(threadId,true).outcome?.turnId===third);
    await bridge.refreshThreads();
    assert.equal(summary().outcome.turnId,third);
    const original=(await peer.rpc("thread/read",{threadId,includeTurns:true})).thread;
    assert.equal(original.id,threadId);
    assert.equal(original.turns.length,3);
    assert.ok(original.turns.at(-1).items.some(i=>i.type==="userMessage" && i.content.some(c=>c.text===idle.prompt)));
    await assert.rejects(send({...idle,clientMessageId:randomUUID()}),/回合已变化/);
    console.log("PASS: inactive original thread received message exactly once; other thread empty; elapsed ms",Date.now()-started);
    owner.close();
    await until(()=>!bridge.desktop.current(threadId,true).writerLocked);
    await bridge.refreshThreads();
    assert.ok(!summary().desktop.writerLocked);
    const next = await bridge.sendMessage({conversationId:threadId,mode:"start",prompt:"continue in original thread"});
    assert.equal(next.switchedConversationId,undefined);
    await until(()=>responses.length===4);
    assert.equal(await loaded(peer),true);
    assert.equal(summary().activeTurnId,next.turnId);
    assert.equal(bridge.loadedModels.get(threadId)?.model,desktopModel);
    assert.equal(bridge.loadedModels.get(threadId)?.provider,"fixture");
    responses[3]();
    await until(()=>bridge.desktop.current(threadId,true).outcome?.turnId===next.turnId);
    assert.equal((await peer.rpc("thread/read",{threadId,includeTurns:true})).thread.turns.length,4);
    console.log("PASS: after release Agent resumed the same thread and kept the original model with a different configured default");
  }
  delivery.db.close();
  console.log("PASS: two independent Codex processes, original thread, native follow-up, cancel, deduplication, stale turn and completion");
} finally {
  fixture.close();
  fixture.closeAllConnections();
  await Promise.all(children.map(async proc=>{
    if (proc.exitCode!==null || proc.signalCode!==null) return;
    const done = once(proc,"exit");
    proc.stdin.end();
    const timer = setTimeout(()=>proc.kill(),2000);
    await done;
    clearTimeout(timer);
  }));
  if (path.dirname(home)===path.resolve(os.tmpdir()) && /^ai-online-codex-[a-zA-Z0-9]{6}$/.test(path.basename(home))) {
    await sleep(400);
    for (const entry of fs.readdirSync(home,{recursive:true,withFileTypes:true})) {
      if (entry.isFile() && /\.(pack|idx|rev)$/.test(entry.name)) fs.chmodSync(path.join(entry.parentPath,entry.name),0o600);
    }
    fs.rmSync(home,{recursive:true,force:true,maxRetries:8,retryDelay:200});
  }
}
