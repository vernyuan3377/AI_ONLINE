import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import {CodexBridge,resolveCodexCommand} from "../agent/codex-bridge.mjs";

test("explicit desktop CLI takes precedence over an installed managed app-server", t=>{
  const home = fs.mkdtempSync(path.join(os.tmpdir(),"ai-cli-"));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const managed = path.join(home,"packages","app-server-daemon","current","bin","codex.exe");
  const desktop = path.join(home,"Desktop CLI","codex.exe");
  for (const exe of [managed,desktop]) {
    fs.mkdirSync(path.dirname(exe),{recursive:true});
    fs.writeFileSync(exe,"");
  }
  const cfg = text => fs.writeFileSync(path.join(home,"config.toml"),text);
  cfg("CODEX_CLI_PATH = '"+desktop+"'");
  assert.deepEqual(resolveCodexCommand(home),{command:desktop,args:["app-server"]});
  cfg("CODEX_CLI_PATH = "+JSON.stringify(desktop)+" # desktop");
  assert.equal(resolveCodexCommand(home).command,desktop);
  cfg("# CODEX_CLI_PATH = '"+desktop+"'");
  assert.equal(resolveCodexCommand(home).command,managed);
  cfg("CODEX_CLI_PATH = '"+desktop+"'");
  fs.unlinkSync(desktop);
  assert.equal(resolveCodexCommand(home).command,managed);
});

const model = "gpt-6.3-astra";
const send = {conversationId:"fixture",mode:"start",prompt:"follow up"};
function setup({provider="openai",account="chatgpt",catalog}={}) {
  const bridge = new CodexBridge();
  bridge.models = [{model:"gpt-6.2-astra"}];
  bridge.desktop.read = () => new Map();
  const calls = [];
  bridge.request = async (method,params) => {
    calls.push({method,params});
    if (method==="thread/resume") return {thread:{id:"fixture"},model,modelProvider:provider};
    if (method==="thread/settings/update") return {};
    if (method==="account/read") return {account:{type:account}};
    if (method==="model/list") return catalog ? catalog(params) : {data:bridge.models};
    if (method==="turn/start") return {turn:{id:"turn"}};
    throw Error("unexpected "+method);
  };
  return {bridge,calls};
}

test("a confirmed unsupported ChatGPT model is rejected before sending, with no downgrade or duplicate",async()=>{
  const {bridge,calls}=setup();
  await assert.rejects(bridge.sendMessage(send), /gpt-6.3-astra.*消息未发送/);
  assert.equal(calls.filter(c=>c.method==="turn/start").length,0);
  assert.deepEqual(bridge.activeTurns.size,0);
  const reply=await bridge.sendMessage({...send,model:"gpt-6.2-astra"});
  assert.equal(reply.turnId,"turn");
  assert.deepEqual(calls.filter(c=>c.method==="turn/start").map(c=>c.params.model),["gpt-6.2-astra"]);
});

test("a supported original model resumes once and is not replaced by the default",async()=>{
  const {bridge,calls}=setup();
  bridge.models.push({id:model});
  await bridge.sendMessage(send);
  assert.equal(bridge.loadedModels.get("fixture").model,model);
  assert.deepEqual(calls.map(c=>c.method),["thread/resume","thread/settings/update","turn/start"]);
  assert.equal(calls.at(-1).params.model,null);
});

test("hidden or paginated models, API keys, custom providers and transient lookup failures remain usable",async()=>{
  for (const options of [
    {catalog:p=>p.cursor ? {data:[{model,hidden:true}]} : {data:[{id:"other"}],nextCursor:"more"}},
    {account:"apiKey"}, {provider:"fixture"}, {catalog:()=>{throw Error("offline");}}
  ]) {
    const {bridge,calls}=setup(options);
    await bridge.sendMessage(send);
    assert.equal(calls.filter(c=>c.method==="turn/start").length,1);
    if (options.provider) assert.equal(calls.some(c=>c.method==="account/read"),false);
    if (options.account) assert.equal(calls.some(c=>c.method==="model/list"),false);
  }
});
