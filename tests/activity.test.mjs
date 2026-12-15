import assert from "node:assert/strict";
import {test} from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {DatabaseSync} from "node:sqlite";
import {CodexBridge} from "../agent/codex-bridge.mjs";
import {readRolloutWindow} from "../agent/codex-activity.mjs";
import {desktopTurnLookup} from "../agent/desktop-rollout.mjs";

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(),"ai-live-"));
  t.after(() => fs.rmSync(home,{recursive:true, force:true}));
  const file = path.join(home,"rollout.jsonl");
  fs.writeFileSync(file,"");
  const events = [], snapshots = [], requests = [];
  const bridge = new CodexBridge({onSnapshotChange:()=>snapshots.push(bridge.getSnapshot()),
    onStreamEvent:ev=>events.push(ev)});
  const row = {id:"sample",name:"Fixture",originator:"Codex Desktop",path:file,
    startedAtMs:Date.now()-1000,turnId:"first"};
  bridge.online = true;
  bridge.scanRunning = () => new Map([[row.id,row]]);
  bridge.desktop.read = () => new Map([[row.id,{turnId:row.turnId}]]);
  bridge.request = async method => { requests.push(method); return {data:[]}; };
  bridge._readGuardianReviewsForThread = () => [];
  const write = payload => fs.appendFileSync(file,JSON.stringify({type:"response_item",
    timestamp:new Date().toISOString(),payload})+"\n");
  const say = text => write({type:"message",role:"assistant",content:[{text}]});
  const read = after => bridge.getConversation(row.id,after);
  return {bridge,events,snapshots,row,file,write,say,read,requests};
}

test("a desktop task outside the first page is visible before any messages and survives a busy DB",async t=>{
  const {bridge,snapshots,events,row,read,requests} = fixture(t);
  await bridge.refreshActivity();
  const c = snapshots[0].conversations[0];
  assert.equal(c.status,"running");
  assert.equal(c.activity.turnId,"first");
  assert.equal(c.activeTurnId,undefined);
  assert.equal((await read()).entries.length,0);
  assert.ok(!requests.includes("thread/read"));
  await bridge.refreshThreads();
  assert.equal(bridge.getSnapshot().conversations[0].status,"running");
  bridge.scanRunning = () => null;
  await bridge.refreshActivity();
  assert.equal(snapshots.length,1);
  assert.equal(events.length,0);
  bridge.scanRunning = () => new Map();
  bridge.desktop.read = () => new Map([[row.id,{lastTurnId:"first",
    outcome:{turnId:"first",status:"completed",ts:Date.now()}}]]);
  await bridge.refreshActivity();
  const final = snapshots.at(-1).conversations[0];
  assert.equal(final.status,"idle");
  assert.equal(final.activity,undefined);
  assert.equal(final.outcome.status,"completed");
  assert.equal(bridge.rolloutCache.size,0);
});

test("activity signals contain only metadata and a completed command replaces the running entry",async t=>{
  const {bridge,events,snapshots,write,read,say,requests} = fixture(t);
  say("progress");
  await bridge.refreshActivity();
  assert.equal(snapshots[0].conversations[0].activity.phase,"reply");
  const start = await read();
  write({type:"function_call",name:"exec",call_id:"cmd",arguments:"private-text"});
  await bridge.refreshActivity();
  await bridge.refreshActivity();
  assert.equal(events.length,1);
  assert.equal(events[0].activity.phase,"tool");
  assert.equal(events[0].eventKind,"activity");
  assert.ok(!JSON.stringify(events).includes("private-text"));
  const delta = await read(start.revision);
  assert.equal(delta.keep,1);
  assert.equal(delta.entries[0].status,"running");
  write({type:"function_call_output",call_id:"cmd",output:"Exit code: 0\nOutput:\nfinished"});
  await bridge.refreshActivity();
  assert.equal(events.at(-1).activity.phase,"working");
  const result = await read(delta.revision);
  assert.equal(result.keep,1);
  assert.equal(result.entries.length,1);
  assert.equal(result.entries[0].status,"completed");
  assert.match(result.entries[0].output,/finished/);
  assert.equal(delta.entries[0].status,"running");
  assert.equal((await read(result.revision)).entries.length,0);
  assert.equal((await read("foreign")).entries.length,2);
  assert.equal(snapshots.length,1);
  assert.ok(!requests.includes("thread/read"));
});

test("partial UTF-8 writes are deferred and truncation invalidates the byte offset", t=>{
  const {file} = fixture(t);
  fs.writeFileSync(file,Buffer.from("abc\n中").subarray(0,5));
  const a = readRolloutWindow(file);
  assert.equal(a.text,"abc\n");
  assert.equal(readRolloutWindow(file,a.cursor).text,"");
  fs.appendFileSync(file,Buffer.from("中\n").subarray(1));
  const b = readRolloutWindow(file,a.cursor);
  assert.equal(b.text,"中\n");
  fs.writeFileSync(file,"x\n");
  const c = readRolloutWindow(file,b.cursor);
  assert.equal(c.append,false);
  assert.equal(c.text,"x\n");
});

test("stale projection finds a distant desktop start, then observes partial completion, next turn and abort", t=>{
  const {file} = fixture(t);
  const db = new DatabaseSync(":memory:");
  t.after(()=>db.close());
  db.exec(`CREATE TABLE thread_turns(thread_id, turn_id, status, started_at, completed_at, rollout_ordinal);
    INSERT INTO thread_turns VALUES ('sample','old','interrupted',10,15,10);
    CREATE TABLE thread_history_projection_state(thread_id, next_rollout_byte_offset, next_rollout_ordinal);
    INSERT INTO thread_history_projection_state VALUES ('sample',150,11);`);
  let held = true;
  const lookup = desktopTurnLookup(db,()=>held);
  const read = () => lookup("sample",file);
  const line = (type,ordinal,turn_id) => JSON.stringify({type:"event_msg",timestamp:new Date(ordinal*1000),
    ordinal,payload:{type,turn_id,started_at:ordinal}})+"\n";
  const meta = id=>JSON.stringify({type:"session_meta",payload:{id}})+"\n";
  fs.writeFileSync(file,meta("sample")+line("task_started",20,"current"));
  const row = JSON.stringify({type:"response_item",payload:{type:"message",text:"x".repeat(65536)}})+"\n";
  fs.appendFileSync(file,row.repeat(195));
  assert.equal(read().turn_id,"current");
  assert.equal(read().status,"inProgress");
  held = false;
  assert.equal(read().turn_id,"old","no live writer, cannot revive an orphaned start");
  held = true;
  const end = line("task_complete",21,"current");
  fs.appendFileSync(file,end.slice(0,-3));
  assert.equal(read().status,"inProgress");
  fs.appendFileSync(file,end.slice(-3));
  assert.equal(read().status,"completed");
  assert.equal(read().completed_at,21);
  fs.appendFileSync(file,line("task_started",22,"new"));
  assert.equal(read().turn_id,"new");
  fs.appendFileSync(file,line("turn_aborted",23,"new"));
  assert.equal(read().status,"interrupted");
  fs.appendFileSync(file,line("task_started",24,"bad-model"));
  fs.appendFileSync(file,line("task_complete",25,"bad-model").replace('"type":"task_complete"',
    '"type":"task_complete","error":{"message":"model is not supported"}'));
  assert.equal(read().status,"failed");
  fs.writeFileSync(file,meta("other")+line("task_started",34,"wrong"));
  assert.equal(read().turn_id,"old","ignore a log owned by a different thread");
});

test("a current index wins over a historical or already terminated start in the log",t=>{
  const {file} = fixture(t);
  const db = new DatabaseSync(":memory:");
  t.after(()=>db.close());
  db.exec(`CREATE TABLE thread_turns(thread_id, turn_id, status, started_at, completed_at, rollout_ordinal);
    INSERT INTO thread_turns VALUES ('indexed','known','completed',10,30,40);
    CREATE TABLE thread_history_projection_state(thread_id, next_rollout_byte_offset, next_rollout_ordinal);
    INSERT INTO thread_history_projection_state VALUES ('indexed',0,45);`);
  const lookup = desktopTurnLookup(db,()=>true);
  const event = (ordinal,turn_id)=>JSON.stringify({type:"event_msg",ordinal,timestamp:new Date(40000),
    payload:{type:"task_started",turn_id}})+"\n";
  fs.writeFileSync(file,'{"type":"session_meta","payload":{"id":"indexed"}}\n'+event(43,"late"));
  assert.equal(lookup("indexed",file).status,"completed");
  fs.appendFileSync(file,event(46,"known"));
  assert.equal(lookup("indexed",file).status,"completed");
  fs.appendFileSync(file,event(47,"fresh"));
  assert.equal(lookup("indexed",file).turn_id,"fresh");
  db.prepare("UPDATE thread_history_projection_state SET next_rollout_byte_offset=?").run(fs.statSync(file).size);
  db.exec("UPDATE thread_turns SET turn_id='fresh',status='failed',completed_at=50");
  assert.equal(lookup("indexed",file).status,"failed");
});

test("a full 260-entry window still sends only the newly appended suffix", async t=>{
  const {bridge,say,read,row} = fixture(t);
  for(let i=0;i<260;i++) say("message-"+i);
  await bridge.refreshActivity();
  const a = await read();
  say("new message");
  const b = await read(a.revision);
  assert.equal(b.drop,1);
  assert.equal(b.keep,259);
  assert.equal(b.entries.length,1);
  assert.deepEqual(a.entries.slice(b.drop,b.drop+b.keep).concat(b.entries),(await read()).entries);
  row.turnId="next";
  await bridge.refreshActivity();
  assert.equal((await read(b.revision)).entries.length,260);
});

test("audit history reuses old rows and preserves pending actions across writes", async t=>{
  const {bridge,file,write,read} = fixture(t);
  const home = path.dirname(file);
  const oldHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = home;
  t.after(()=>{ if (oldHome == null) delete process.env.CODEX_HOME; else process.env.CODEX_HOME=oldHome; });
  delete bridge._readGuardianReviewsForThread;
  const audit = path.join(home,"audit.jsonl");
  const db = new DatabaseSync(path.join(home,"state_5.sqlite"));
  db.exec("CREATE TABLE threads(id,rollout_path,updated_at,thread_source)");
  db.prepare("INSERT INTO threads VALUES('audit',?,42,'guardian_review')").run(audit);
  db.close();
  fs.writeFileSync(audit,JSON.stringify({parent_thread_id:"sample"})+"\n");
  const add = (role,text)=>fs.appendFileSync(audit,JSON.stringify({type:"response_item",
    payload:{type:"message",role,content:[{text}]}})+"\n");
  add("user",'Planned action JSON: {"type":"command","command":"who"}');
  write({type:"function_call",call_id:"call",name:"test"});
  await bridge.refreshActivity();
  const a = await read();
  assert.equal(a.reviewCenter.guardianReviews.length,0);
  add("assistant",'{"outcome":"allow"}');
  const b = await read();
  assert.equal(b.reviewCenter.guardianReviews[0].actionDetail,"who");
  assert.equal(b.entries[1].items.length,1);
  write({type:"function_call_output",call_id:"call",output:"done"});
  const delta = await read(b.revision);
  assert.equal(delta.entries[1].reuse,1);
  assert.equal(delta.reviewCenter.fromEntries,true);
  assert.equal(delta.reviewCenter.guardianReviews,undefined);
  assert.equal((await read()).reviewCenter.guardianReviews.length,1);
});

test("agent-owned command output advances independently of desktop log writes", async t=>{
  const {bridge,events,read,row} = fixture(t);
  bridge._handleNotification("turn/started",{threadId:row.id,turn:{id:"owned"}});
  const params = {threadId:row.id,turnId:"owned",item:{id:"cmd",type:"commandExecution",command:"test"}};
  bridge._handleNotification("item/started",params);
  await bridge.refreshActivity();
  const a = await read();
  assert.equal(a.entries[0].status,"running");
  bridge._handleNotification("item/commandExecution/outputDelta",{threadId:row.id,itemId:"cmd",delta:"hello"});
  await bridge.refreshActivity();
  const b = await read(a.revision);
  assert.equal(b.entries[0].output,"hello");
  assert.equal(a.entries[0].output,undefined);
  assert.equal(events.at(-1).activity.turnId,"owned");
  assert.equal(bridge.getSnapshot().conversations[0].activeTurnId,"owned");
});
