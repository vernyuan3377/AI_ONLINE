import assert from "node:assert/strict";
import test from "node:test";
import { CodexBridge } from "../agent/codex-bridge.mjs";

const conversationId = "session";
const native = { conversationId, clientMessageId:"mobile-123456789", expectedTurnId:"turn-A", prompt:"next" };

function setup() {
  const bridge = new CodexBridge();
  bridge.online = true;
  const info = {turnId:"turn-A"};
  const calls = [];
  bridge.desktop.read = () => new Map([[conversationId, info]]);
  bridge.request = async (method, params) => {
    calls.push(method);
    if (method === "thread/list") return {data:params.archived ? [] : [{id:conversationId,originator:"Codex Desktop"}]};
    if (method === "thread/read") return {thread:{turns:[{id:info.turnId,status:"inProgress",items:[]}]}};
    if (method === "thread/queue/list") return {data:[]};
    throw new Error("unexpected " + method);
  };
  bridge._readGuardianReviewsForThread = () => [];
  bridge._detectThreadPermissionMode = () => "on-request";
  return { bridge, calls, info };
}

test("desktop observation cannot claim a turn, switch permissions, fork, archive, interrupt or review",async () => {
  const {bridge,calls} = setup();
  await bridge.refreshThreads();
  const detail = await bridge.getConversation(conversationId);
  assert.equal(detail.status,"running");
  assert.equal(detail.desktop.turnId,"turn-A");
  assert.equal(bridge.activeTurns.size,0);
  await assert.rejects(bridge.interruptConversation(conversationId),/桌面/);
  await assert.rejects(bridge.sendMessage({...native,mode:"start"}),/桌面/);
  await assert.rejects(bridge.sendMessage({...native,mode:"steer"}),/原回合/);
  await assert.rejects(bridge.setApprovalMode({...native,approvalPolicy:"never"}),/桌面/);
  await assert.rejects(bridge.startCodeReview(native),/桌面/);
  await assert.rejects(bridge.updateConversation({...native,archived:true}),/桌面/);
  await assert.rejects(bridge.deleteConversation(conversationId),/桌面/);
  assert.deepEqual(calls,["thread/list","thread/list","thread/read","thread/queue/list"]);
});

test("refuse a changed turn between list and enqueue, missing history, bad receipt and foreign cancellation",async () => {
  const {bridge,info,calls} = setup();
  await bridge.refreshThreads();
  bridge.desktop.request = async method => {
    calls.push(method);
    assert.equal(method,"thread/queue/list");
    info.turnId = "turn-B";
    return {data:[{id:"pc",clientUserMessageId:"pc-id",input:[{type:"text",text:"PC"}]}]};
  };
  await assert.rejects(bridge.desktop.enqueue(native),/回合已变化/);
  await assert.rejects(bridge.desktop.cancel({conversationId,id:"pc"}),/仅能撤回/);
  await assert.rejects(bridge.desktop.enqueue({...native,clientMessageId:null}),/编号/);
  bridge.desktop.read = () => {throw Error("history locked")};
  await assert.rejects(bridge.desktop.enqueue(native),/无法确认/);
  await assert.rejects(bridge.sendMessage({...native,mode:"start"}),/无法确认/);
  assert.deepEqual(calls,["thread/list","thread/list","thread/queue/list","thread/queue/list"]);
});

test("idle Desktop writer conflict never opens a copy or repairs a live rollout", async () => {
  const {bridge,info,calls} = setup();
  delete info.turnId;
  await bridge.refreshThreads();
  const request = bridge.request;
  bridge.request = async (method,params) => {
    if (method === "thread/resume") throw Error("already has an active writer");
    return request(method,params);
  };
  await assert.rejects(bridge.sendMessage({...native,mode:"start"}),/未创建副本/);
  assert.ok(!calls.includes("thread/fork"));
});

test("an Agent-owned turn in a desktop-origin thread keeps its usual controls",async () => {
  const {bridge} = setup();
  bridge.activeTurns.set(conversationId,"mine");
  await bridge.refreshThreads();
  const [c] = bridge.getSnapshot().conversations;
  assert.equal(c.activeTurnId,"mine");
  assert.equal(c.desktop.turnId,undefined);
  await assert.rejects(bridge.desktop.enqueue(native),/回合已变化/);
});

test("an idle writer can remain loaded by this Agent after unsubscribe", async () => {
  const {bridge,info}=setup();
  delete info.turnId;
  Object.assign(info,{writerLocked:true,lastTurnId:"old"});
  const orig=bridge.request;
  bridge.request=async(method,params)=>{
    if (method!=="thread/loaded/list") return orig(method,params);
    return params.cursor ? {data:[conversationId]} : {data:["other"],nextCursor:"second"};
  };
  await bridge.refreshThreads();
  const [c]=bridge.getSnapshot().conversations;
  assert.ok(!c.desktop.writerLocked);
  await assert.rejects(bridge.desktop.enqueue({...native,expectedTurnId:undefined,expectedIdleTurnId:"old"}),/归属已变化/);
});

test("a stale idle-send cannot target a released, archived, new or running desktop writer",async()=>{
  for (const change of [{writerLocked:false},{archived:true},{lastTurnId:"different"},{turnId:"started"}]) {
    const {bridge,info}=setup();
    delete info.turnId;
    Object.assign(info,{writerLocked:true,lastTurnId:"old"});
    const calls=[];
    bridge.desktop.request=async method=>{
      calls.push(method);
      if (method==="thread/loaded/list" && calls.includes("thread/queue/list")) Object.assign(info,change);
      return {data:[]};
    };
    await bridge.refreshThreads();
    assert.equal(bridge.getSnapshot().conversations[0].desktop.writerLocked,true);
    await assert.rejects(bridge.desktop.enqueue({...native,expectedTurnId:undefined,expectedIdleTurnId:"old"}),/回合已变化/);
    assert.ok(!calls.includes("thread/queue/add"));
  }
});
