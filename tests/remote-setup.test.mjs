import assert from "node:assert/strict";
import test from "node:test";
import { createRemoteSetup } from "../agent/remote-setup.mjs";

const params = {agentPid:process.pid, conversationId:"desktop-thread", confirmed:true};
const bridge = {online:true, threadsMap:new Map([[params.conversationId,{desktop:{turnId:"active"}}]]), desktop:{owned:()=>false}};

test("open the desktop settings only, with no user strings, pairing secrets or status claims", async () => {
  const calls = [];
  const setup = createRemoteSetup({platform:"win32",run:async (...args)=>{calls.push(args);return {stdout:"sensitive"};}});
  const result = await setup(params,bridge);
  assert.deepEqual(result,{ok:true});
  assert.equal(calls.length,1);
  const [file,args,opts] = calls[0];
  assert.match(file,/\\System32\\WindowsPowerShell\\v1\.0\\powershell\.exe$/);
  assert.deepEqual(args,["-NoProfile","-NonInteractive","-Command","Start-Process -FilePath 'codex://settings/connections/computer' -ErrorAction Stop"]);
  assert.ok(opts.windowsHide && opts.timeout);
  await assert.rejects(setup(params,bridge),/刚刚/);
  assert.equal(calls.length,1);
});

test("unconfirmed, stale, non-desktop, foreign, unavailable and arbitrary URI requests never open anything", async () => {
  let calls = 0;
  const run = async () => { calls++; };
  const setup = createRemoteSetup({platform:"win32",run});
  for (const change of [{agentPid:process.pid+1},{confirmed:false},{url:"codex://threads/new"},{conversationId:"unknown"}]) {
    await assert.rejects(setup({...params,...change},bridge));
  }
  await assert.rejects(setup(params,{...bridge,online:false}));
  await assert.rejects(setup(params,{...bridge,desktop:{owned:()=>true}}));
  for (const state of [{desktop:{},archived:true},{}]) {
    await assert.rejects(setup(params,{...bridge,threadsMap:new Map([[params.conversationId,state]])}));
  }
  await assert.rejects(createRemoteSetup({platform:"linux",run})(params,bridge));
  assert.equal(calls,0);
});

test("launcher failure returns manual steps and no system output",async()=>{
  const setup = createRemoteSetup({platform:"win32",run:async ()=>{throw Error("private details");}});
  await assert.rejects(setup(params,bridge),err=>!err.message.includes("private") && err.message.includes("控制此电脑"));
});
