import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import fs from "node:fs";

function worker(tabs) {
  const events = {}, calls = [];
  const self = { location: { origin: "https://console.example" },
    addEventListener: (type, fn) => { events[type] = fn; },
    registration: { showNotification: async (...args) => calls.push(args) },
    clients: { matchAll: async () => tabs, openWindow: async url => calls.push(url) },
  };
  vm.runInNewContext(fs.readFileSync(new URL("../server/static/sw.js", import.meta.url), "utf8"),
    { self, URL, URLSearchParams });
  return { calls, fire(name, params) {
    let pending;
    events[name]({ ...params, waitUntil: p => { pending = p; } });
    return pending;
  } };
}

const task = { kind: "approval", eventId: "one", provider: "codex", conversationId: "task-1" };

test("notification text contains only provider and event; tap opens same-origin task", async () => {
  const { fire, calls } = worker([]);
  await fire("push", { data: { json: () => task } });
  assert.equal(calls[0][0], "AI Online · Codex");
  assert.equal(calls[0][1].body, "有请求等待审批");
  assert.equal(calls[0][1].tag, "ai-one");
  await fire("notificationclick", { notification: { data: task, close() {} } });
  const url = new URL(calls[1]);
  assert.equal(url.origin, "https://console.example");
  assert.equal(new URLSearchParams(url.hash.slice(1)).get("task"), "task-1");
});

test("tap focuses an open app and sends task information without reloading the page", async () => {
  const messages = [];
  const { fire, calls } = worker([{ url: "https://console.example/", postMessage: m => messages.push(m),
    focus: async () => messages.push("focused") }]);
  await fire("notificationclick", { notification: { data: task, close() {} } });
  assert.equal(messages[0].task.conversationId, "task-1");
  assert.equal(messages[1], "focused");
  assert.equal(calls.length, 0);
});

test("system notification requires opt-in, supports test, preference change and revocation", async () => {
  const requests = [], el = {}, storage = {};
  let permission = 0, unsubscribed = 0;
  const sub = { endpoint:"https://web.push.apple.com/fixture", unsubscribe: async () => { unsubscribed++; } };
  const registration = { pushManager: { getSubscription: async () => null, subscribe: async () => sub } };
  const worker = { register: async () => {}, ready: Promise.resolve(registration), addEventListener() {} };
  const Notification = { requestPermission: async () => { permission++; return "granted"; } };
  const ctx = { navigator:{ serviceWorker:worker }, location:{ hash:"" }, URLSearchParams, atob,
    window: { isSecureContext:true, Notification, PushManager:{} }, Notification,
    document:{getElementById: id => el[id] ||= {}}, localStorage:{ getItem:k=>storage[k],setItem:(k,v)=>{storage[k]=v;} } };
  const Notices = vm.runInNewContext(fs.readFileSync(new URL("../server/static/notifications.js",import.meta.url),"utf8") +
    "\nActivityNotices;", ctx);
  const notices = new Notices({ toast(){}, open(){}, apiFetch: async (_, options) => {
    requests.push(options);
    return { publicKey: "YWJj", ok:true };
  } });
  notices.connected();
  await notices.prepare();
  assert.equal(permission, 0);
  await el.enablePush.onclick();
  assert.equal(permission, 1);
  assert.equal(requests.at(-1).method, "PUT");
  el.noticeApprovals.checked = false;
  await el.noticeApprovals.onchange();
  assert.equal(JSON.parse(requests.at(-1).body).approvals, false);
  await el.testPush.onclick();
  assert.equal(requests.at(-1).method, "POST");
  await el.enablePush.onclick();
  assert.equal(requests.at(-1).method, "DELETE");
  assert.equal(unsubscribed, 1);
});
