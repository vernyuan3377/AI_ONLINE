// The server chooses the owner from the authenticated session, never from the form.
function bindAccounts(account, apiFetch, toast) {
  const $ = id => document.getElementById(id);
  const send = (path, payload) => apiFetch(path, {method:"POST",body:JSON.stringify(payload)});
  const show = id => {
    $("settingsModal").classList.add("hidden");
    $("setCurrentPassword").value = $("setNewPassword").value = "";
    $(id).classList.remove("hidden");
  };
  function identity() {
    $("accountIdentity").textContent = account.username + (account.isAdmin ? " · 管理员" : " · 普通账户");
    $("manageAccounts").classList.toggle("hidden", !account.isAdmin);
    $("pairDevice").textContent = account.paired ? "更换电脑绑定" : "绑定电脑";
    $("accountWelcome").classList.toggle("hidden", !!account.paired);
  }
  identity();
  const fields = [
    ["imageMiB","图片缓存","imageBytes"],
    ["cacheMiB","会话缓存","cacheBytes"],
    ["cacheCount","缓存会话数","cacheCount"],
    ["transferMiB","本月中转流量","transferBytes"],
  ];
  const mib = 1024 * 1024;
  function renderStats(container, resources) {
    container.replaceChildren();
    for (const [key,label,metric] of fields) {
      const count = key === "cacheCount";
      const used = resources[metric];
      const cap = resources.limits[key];
      const unit = count ? " 个" : " MiB";
      const current = count ? used : used && used < mib/100 ? "<0.01" : Number((used/mib).toFixed(2));
      const ratio = cap ? used / (cap * (count ? 1 : mib)) : 0;
      const cell = document.createElement("div");
      cell.className = "resource-cell";
      const title = document.createElement("span");
      title.textContent = label;
      const value = document.createElement("strong");
      value.textContent = current + (cap ? " / " + cap + unit : unit + (key === "transferMiB" ? " / 不限" : " / 关闭"));
      if (!count) cell.title = used.toLocaleString() + " 字节";
      const bar = document.createElement("progress");
      bar.max = 1;
      bar.value = Math.min(1,ratio);
      bar.setAttribute("aria-label", label);
      if (ratio >= .9 || (resources.blocked && key==="transferMiB")) bar.className = "near-limit";
      cell.append(title,value,bar);
      container.append(cell);
    }
  }
  function renderUsage(resources) {
    $("resourcePanel").classList.remove("hidden");
    $("resourceTitle").textContent = account.username + " · 资源用量 · " + resources.month;
    $("transferAlert").classList.toggle("hidden", !resources.blocked);
    renderStats($("resourceSummary"), resources);
  }
  function pendingBadge(count) {
    const extra = count ? " · " + count + " 待审批" : "";
    $("resourceManage").textContent = "管理账户与资源" + extra;
    $("manageAccounts").textContent = "账户管理" + extra;
  }
  const refresh = async () => {
    try { renderUsage((await apiFetch("/api/resources")).resources); }
    catch (e) { toast(e.message,"error"); }
  };
  $("resourceRefresh").onclick = refresh;
  $("resourceManage").classList.toggle("hidden",!account.isAdmin);
  window.addEventListener("account-usage",e=>renderUsage(e.detail));
  setInterval(() => {
    if (!document.hidden && $("resourcePanel").getClientRects().length) refresh();
  },30000);
  if (account.isAdmin) {
    const badge = () => apiFetch("/api/accounts").then(r=>pendingBadge(r.applications.length)).catch(()=>{});
    badge();
    window.addEventListener("account-requests", () => {
      badge();
      if (!$("accountsModal").classList.contains("hidden")) toast("有新的账户申请，点击刷新查看");
    });
  }
  function quotaForm(user, limits, maxima, pending) {
    const form = document.createElement("form");
    form.className = "quota-form";
    for (const [key,label] of fields) {
      const field = document.createElement("label");
      field.className = "form-group";
      field.textContent = label + (key === "cacheCount" ? "（个）" : "（MiB）");
      const input = document.createElement("input");
      input.type = "number";
      input.name = key;
      input.required = true;
      input.step = 1;
      input.min = 0;
      input.max = maxima[key];
      input.value = limits[key];
      field.append(input);
      form.append(field);
    }
    const hint = document.createElement("small");
    hint.textContent = "缓存设为 0 时关闭对应缓存。流量设为 0 时不限量，每月 1 日按北京时间重置。";
    const save = document.createElement("button");
    save.type = "submit";
    save.className = "btn btn-primary btn-sm";
    save.textContent = pending ? "批准并创建账户" : "保存限额";
    form.append(hint,save);
    form.onsubmit = async e => {
      e.preventDefault();
      const next = Object.fromEntries([...new FormData(form)].map(([key,value])=>[key,Number(value)]));
      if (!pending && fields.some(([key])=>next[key]<limits[key] || (key==="transferMiB" && !limits[key] && next[key])) &&
          !confirm("调整 " + user.username + " 的限额可能清除超额云端缓存或暂停中转。本机原始文件不受影响。确认保存？")) return;
      save.disabled = true;
      try {
        await send("/api/accounts",{action:pending ? "approve" : "limits",id:user.id,limits:next});
        toast(user.username + (pending ? " 已获批准" : " 的限额已保存"),"success");
        await list();
      } catch (err) { toast(err.message,"error"); }
      finally { save.disabled = false; }
    };
    return form;
  }

  let target = null;
  function edit(user = null) {
    target = user;
    $("accountEditorTitle").textContent = user ? "重置账户密码" : "创建普通账户";
    $("accountName").value = user?.username || "";
    $("accountName").readOnly = !!user;
    $("accountPassword").value = "";
    $("accountPasswordLabel").textContent = user ? "新密码" : "初始密码";
    $("saveAccount").textContent = user ? "确认重置" : "创建并批准";
    $("cancelReset").classList.toggle("hidden", !user);
    if (user) {
      $("accountEditor").open = true;
      $("accountForm").scrollIntoView({block:"start"});
      $("accountPassword").focus();
    }
  }
  async function list() {
    try {
      const data = await apiFetch("/api/accounts");
      const waiting = $("pendingAccounts");
      pendingBadge(data.applications.length);
      waiting.classList.toggle("hidden", !data.applications.length);
      waiting.textContent = "待审批申请 · " + data.applications.length;
      for (const applicant of data.applications) {
        const card = document.createElement("section");
        card.className = "account-row pending-account";
        const heading = document.createElement("div");
        heading.className = "account-heading";
        const name = document.createElement("strong");
        name.textContent = applicant.username;
        const reject = document.createElement("button");
        reject.className = "btn btn-ghost btn-sm";
        reject.textContent = "拒绝申请";
        reject.onclick = async () => {
          if (!confirm("确认拒绝 " + applicant.username + " 的注册申请？")) return;
          try { await send("/api/accounts",{action:"reject",id:applicant.id}); await list(); }
          catch (err) { toast(err.message,"error"); }
        };
        heading.append(name,reject);
        card.append(heading,quotaForm(applicant,data.defaults,data.maxima,true));
        waiting.append(card);
      }
      const rows = $("accountRows");
      rows.replaceChildren();
      for (const user of data.accounts) {
        const card = document.createElement("section");
        card.className = "account-row";
        const name = document.createElement("strong");
        name.textContent = user.username + (user.isAdmin ? " · 管理员" : "");
        const status = document.createElement("small");
        status.textContent = !user.enabled ? "已停用" : user.resources.blocked ? "流量不足" : user.online ? "电脑在线" : user.paired ? "电脑离线" : "待绑定电脑";
        if (user.online && user.enabled) status.className = "account-online";
        const heading = document.createElement("div");
        heading.className = "account-heading";
        heading.append(name,status);
        card.append(heading);
        const stats = document.createElement("div");
        stats.className = "resource-grid";
        renderStats(stats,user.resources);
        if (user.id===account.id) renderUsage(user.resources);
        const editor = document.createElement("details");
        const summary = document.createElement("summary");
        summary.textContent = "调整资源限额";
        editor.append(summary,quotaForm(user,user.resources.limits,data.maxima,false));
        card.append(stats,editor);
        if (!user.isAdmin) {
          const actions = document.createElement("div");
          actions.className = "account-actions";
          const reset = document.createElement("button");
          reset.className = "btn btn-secondary btn-sm";
          reset.textContent = "重置密码";
          reset.onclick = () => edit(user);
          const toggle = document.createElement("button");
          toggle.className = "btn btn-sm " + (user.enabled ? "btn-danger" : "btn-primary");
          toggle.textContent = user.enabled ? "停用" : "启用";
          toggle.onclick = async () => {
            if (user.enabled && !confirm("停用 " + user.username + " 将断开该账户的网页和电脑连接，并保留历史数据。确认停用？")) return;
            toggle.disabled = true;
            try {
              await send("/api/accounts",{action:user.enabled ? "disable" : "enable",id:user.id});
              await list();
            } catch (e) { toast(e.message,"error"); }
            finally { toggle.disabled = false; }
          };
          actions.append(reset,toggle);
          card.append(actions);
        }
        rows.append(card);
      }
    } catch (e) { toast(e.message,"error"); }
  }
  $("cancelReset").onclick = () => edit();
  $("reloadAccounts").onclick = list;
  $("resourceManage").onclick = $("manageAccounts").onclick = () => {
    if (!account.isAdmin) return;
    edit();
    $("accountEditor").open = false;
    show("accountsModal");
    list();
  };
  $("accountForm").onsubmit = async e => {
    e.preventDefault();
    if (target && !confirm("重置 " + target.username + " 的密码将退出该账户的所有网页登录，电脑绑定保持不变。继续？")) return;
    $("saveAccount").disabled = true;
    try {
      const changes = target ? {action:"reset",id:target.id} : {action:"create",username:$("accountName").value.trim()};
      const {account:member} = await send("/api/accounts",{...changes,password:$("accountPassword").value});
      toast(member.username + (changes.id ? " 密码已重置" : " 已创建"),"success");
      edit();
      $("accountEditor").open = false;
      await list();
    } catch (err) { toast(err.message,"error"); }
    finally { $("saveAccount").disabled = false; }
  };

  let configUrl;
  const clearConfig = () => {
    if (configUrl) URL.revokeObjectURL(configUrl);
    configUrl = null;
    $("pairPassword").value = "";
    $("pairAgain").classList.add("hidden");
    $("pairDownload").classList.remove("hidden");
  };
  const download = () => {
    if (!configUrl) return;
    const a = document.createElement("a");
    a.href = configUrl;
    a.download = "config.json";
    a.click();
  };
  $("pairAgain").onclick = download;
  $("pairDevice").onclick = $("accountWelcome").onclick = () => {
    clearConfig();
    $("pairTitle").textContent = account.paired ? "更换电脑绑定" : "绑定电脑";
    $("pairInfo").classList.toggle("warning",!!account.paired);
    $("pairInfo").textContent = account.paired
      ? "账户 " + account.username + " 已有连接密钥。生成新配置会立即断开原电脑，旧配置将失效。"
      : "为账户 " + account.username + " 配置自己的电脑。";
    $("pairDownload").textContent = account.paired ? "更换密钥并下载配置" : "下载配置";
    show("pairModal");
  };
  $("pairForm").onsubmit = async e => {
    e.preventDefault();
    if (account.paired && !confirm("确认让原电脑的连接密钥立即失效，并下载新配置？")) return;
    $("pairDownload").disabled = true;
    try {
      const {agentToken} = await send("/api/account/pair",{password:$("pairPassword").value,replace:!!account.paired});
      account.paired = true;
      identity();
      if ($("pairModal").classList.contains("hidden")) return;
      const cfg = {serverWsUrl:"wss://" + location.host + "/ws/agent",agentToken,pollIntervalMs:8000};
      configUrl = URL.createObjectURL(new Blob([JSON.stringify(cfg,null,2)],{type:"application/json"}));
      $("pairPassword").value = "";
      $("pairAgain").classList.remove("hidden");
      $("pairDownload").classList.add("hidden");
      $("pairInfo").classList.remove("warning");
      $("pairInfo").textContent = "配置已生成。关闭窗口前可以再次下载，关闭后服务器无法找回原密钥。";
      download();
    } catch (err) { toast(err.message,"error"); }
    finally { $("pairDownload").disabled = false; }
  };
  for (const id of ["pairModal","accountsModal","settingsModal"]) {
    new MutationObserver(() => {
      if ($(id).classList.contains("hidden")) {
        if (id === "pairModal") clearConfig();
        for (const field of $(id).querySelectorAll('input[type="password"]')) field.value = "";
      }
    }).observe($(id),{attributes:true,attributeFilter:["class"]});
  }
}
