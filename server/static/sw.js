// Root-scoped worker only handles notifications. No app pages, credentials or API responses are cached.
const messages = {
  completed: "任务已完成", failed: "任务执行失败", interrupted: "任务已中断",
  unknown: "任务结果待核对", paused: "队列已暂停", approval: "有请求等待审批",
  question: "有问题等待回答", test: "测试通知已送达",
};
self.addEventListener("push", event => {
  const notice = event.data?.json() || {};
  const engine = { codex: "Codex", antigravity: "Antigravity" }[notice.provider];
  event.waitUntil(self.registration.showNotification("AI Online" + (engine ? " · " + engine : ""), {
    body: messages[notice.kind] || "请查看任务中心",
    tag: "ai-" + notice.eventId,
    icon: "/static/icon.svg",
    data: notice,
  }));
});

self.addEventListener("notificationclick", event => {
  event.notification.close();
  const task = event.notification.data || {};
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    const app = windows.find(w => new URL(w.url).pathname === "/");
    if (app) {
      app.postMessage({ type: "open_notice", task });
      await app.focus();
    } else {
      const url = new URL("/", self.location.origin);
      if (task.provider && task.conversationId) {
        url.hash = new URLSearchParams({ provider: task.provider, task: task.conversationId, kind: task.kind }).toString();
        if (task.accountId) url.hash += "&account=" + encodeURIComponent(task.accountId);
      }
      await self.clients.openWindow(url.href);
    }
  })());
});
