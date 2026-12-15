// Only lines inside a unified hunk are selectable. Removed lines refer to the old file.
function gitDiffPath(value) {
  let path = value.split("\t")[0];
  if (path.startsWith('"') && path.endsWith('"')) {
    // Git quotes non-ASCII filenames as octal UTF-8 bytes by default.
    const bytes = [];
    for (const part of path.slice(1, -1).match(/\\[0-7]{3}|\\.|[^\\]+/g) || []) {
      if (/^\\[0-7]{3}$/.test(part)) bytes.push(parseInt(part.slice(1), 8));
      else bytes.push(...new TextEncoder().encode(part.startsWith("\\")
        ? ({ "\\t": "\t", "\\n": "\n", "\\r": "\r" }[part] ?? part.slice(1)) : part));
    }
    path = new TextDecoder().decode(new Uint8Array(bytes));
  }
  return path === "/dev/null" ? "" : path.replace(/^[ab]\//, "");
}

function parseUnifiedDiff(diff) {
  let oldPath = "", newPath = "", oldLine, newLine, oldCount = 0, newCount = 0, hunk = 0;
  const lines = String(diff || "").split(/\r?\n/);
  const rows = [];
  for (const line of lines.slice(0, 2500)) {
    const row = { line, type: "meta", index: rows.length };
    rows.push(row);
    if (line.startsWith("diff --git ")) {
      oldPath = newPath = "";
      oldCount = newCount = 0;
      continue;
    }
    const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (header) {
      hunk++;
      oldLine = Number(header[1]);
      oldCount = Number(header[2] ?? 1);
      newLine = Number(header[3]);
      newCount = Number(header[4] ?? 1);
      row.type = "hunk";
    } else if (!oldCount && !newCount) {
      if (line.startsWith("--- ")) {
        // A recorded Codex fileChange can have one path header followed directly by a hunk.
        oldPath = newPath = lines[row.index + 1]?.startsWith("@@ ") ? line.slice(4) : gitDiffPath(line.slice(4));
      }
      if (line.startsWith("+++ ")) newPath = gitDiffPath(line.slice(4));
    } else if (/^[ +-]/.test(line)) {
      const del = line[0] === "-", add = line[0] === "+";
      if ((!add && !oldCount) || (!del && !newCount)) continue;
      row.hunk = hunk;
      row.type = del ? "del" : add ? "add" : "context";
      row.path = del ? oldPath : newPath;
      row.side = del ? "旧" : "新";
      row.number = del ? oldLine : newLine;
      if (!add) { row.old = oldLine++; oldCount--; }
      if (!del) { row.new = newLine++; newCount--; }
    }
  }
  if (lines.length > 2500) rows.push({ type: "hunk", line: "已折叠剩余 " + (lines.length - 2500) + " 行" });
  return rows;
}

class DiffAnnotations {
  constructor(options) {
    Object.assign(this, options);
    this.books = new Map();
    this.el = id => document.getElementById(id);
    this.el("submitAnnotations").onclick = () => this.send();
  }

  reset() {
    this.book = null;
    this.el("annotationBar").classList.add("hidden");
    this.el("annotationModal").classList.add("hidden");
  }

  bookFor(key) {
    if (!this.books.has(key)) {
      let saved;
      try { saved = JSON.parse(localStorage.getItem("ai-online.review." + (this.scope || "") + key)); } catch {}
      this.books.set(key, { key, conversation: this.activeKey(), notes: saved?.notes || [], ticket: saved?.ticket, busy: false });
    }
    return this.books.get(key);
  }

  persist(book) {
    try {
      const key = "ai-online.review." + (this.scope || "") + book.key;
      if (book.notes.length) localStorage.setItem(key, JSON.stringify({ notes: book.notes, ticket: book.ticket }));
      else localStorage.removeItem(key);
    } catch { this.toast("浏览器存储不足，批注仅在本页保留", "error"); }
  }

  render(diff) {
    this.history = diff.history;
    this.book = this.bookFor(this.activeKey() + (this.history ? ".change." + this.history.ts : ""));
    this.scope = JSON.stringify([diff.cwd, diff.branch]);
    this.rows = parseUnifiedDiff(diff.diffText);
    this.elements = new Map();
    const viewer = this.el("reviewDiffContent");
    if (diff.diffText) {
      const fragment = document.createDocumentFragment();
      for (const row of this.rows) {
        const el = document.createElement(row.path ? "button" : "div");
        el.className = "review-line diff-line-" + row.type;
        if (row.path) {
          el.type = "button";
          el.onclick = () => this.edit(row);
          el.title = row.path + " · " + row.side + " " + row.number + " · 添加批注";
          for (const value of [row.old, row.new]) {
            const span = document.createElement("span");
            span.textContent = value || "";
            el.append(span);
          }
          this.elements.set(row.index, el);
        }
        const code = document.createElement("code");
        code.textContent = row.line || " ";
        el.append(code);
        fragment.append(el);
      }
      viewer.replaceChildren(fragment);
      viewer.scrollTop = viewer.scrollLeft = 0;
      const files = new Map();
      for (const row of this.rows) {
        if (!row.path) continue;
        if (!files.has(row.path)) files.set(row.path, { index: row.index, add: 0, del: 0 });
        if (row.type === "add" || row.type === "del") files.get(row.path)[row.type]++;
      }
      const chips = this.el("reviewDiffFiles");
      if (files.size) {
        chips.replaceChildren();
        for (const [name, stats] of files) {
          const chip = document.createElement("button");
          chip.type = "button";
          chip.className = "model-chip diff-jump";
          chip.textContent = name + "  +" + stats.add + " −" + stats.del;
          chip.onclick = () => this.elements.get(stats.index)?.scrollIntoView({ block: "center" });
          chips.append(chip);
        }
        for (const file of diff.files || []) {
          if (files.has(gitDiffPath(file.replace(/^\S+\s+/, "")))) continue;
          const span = document.createElement("span");
          span.className = "model-chip";
          span.textContent = file;
          chips.append(span);
        }
      }
      if (diff.truncated || this.rows.length > 2500) {
        this.el("reviewDiffMeta").textContent += " · 仅统计已显示行";
      }
    }
    this.paint();
  }

  range(row) {
    const range = [];
    for (const r of this.rows.slice(row.index, row.index + 20)) {
      if (r.hunk !== row.hunk || r.path !== row.path || r.side !== row.side ||
          r.number !== row.number + range.length) break;
      range.push(r);
    }
    return range;
  }

  locate(note) {
    if (note.scope !== this.scope) return null;
    const first = this.rows.find(r => r.path === note.path && r.side === note.side && r.number === note.start);
    if (!first) return null;
    const range = this.range(first).slice(0, note.end - note.start + 1);
    return range.at(-1)?.number === note.end && range.map(r => r.line).join("\n") === note.code ? range : null;
  }

  label(note) {
    return note.path + " · " + note.side + " " + note.start + (note.end === note.start ? "" : "–" + note.end);
  }

  paint() {
    const book = this.book;
    if (!book) return;
    const locked = book.busy || !!book.ticket;
    const list = this.el("annotationList");
    list.replaceChildren();
    let stale = false;
    this.el("annotationBar").classList.toggle("hidden", !this.elements.size && !book.notes.length);
    for (const el of this.elements.values()) {
      el.classList.remove("annotated");
      el.disabled = locked;
    }
    book.notes.forEach((note, i) => {
      const range = this.locate(note);
      if (!range) stale = true;
      else range.forEach(r => this.elements.get(r.index).classList.add("annotated"));
      const item = document.createElement("div");
      const add = (text, fn) => {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "btn btn-sm btn-ghost";
        b.disabled = locked;
        b.textContent = text;
        b.onclick = fn;
        item.append(b);
      };
      add((range ? "" : "已变化 · ") + this.label(note) + " · " + note.comment, () => {
        if (range) this.elements.get(range[0].index).scrollIntoView({ block: "center" });
        this.edit(range?.[0], note);
      });
      add("删除", () => { book.notes.splice(i, 1); this.persist(book); this.paint(); });
      list.append(item);
    });
    this.el("annotationHint").textContent = book.ticket ? "请核对发送回执，避免重复提交" :
      stale ? "原代码已变化，请删除失效批注并重新选行" : "点选代码行添加批注，可连续选择 20 行";
    const submit = this.el("submitAnnotations");
    submit.disabled = book.busy || !book.notes.length || (stale && !book.ticket);
    const target = this.context();
    submit.textContent = book.busy ? "正在核对…" : book.ticket ? "核对回执" :
      (target.expectedIdleTurnId !== undefined ? "交给桌面" : target.mode === "desktop" ? "排入下一轮" :
        target.mode === "steer" ? "立即引导" : "发送批注") + " (" + book.notes.length + ")";
    if (book.ticket && !book.busy) {
      const unlock = document.createElement("button");
      unlock.type = "button";
      unlock.className = "btn btn-sm btn-ghost";
      unlock.textContent = "已核对会话，解锁批注";
      unlock.onclick = () => {
        if (!confirm("确定已核对原消息？解锁后重新发送可能导致重复执行。")) return;
        book.ticket = null;
        this.persist(book);
        this.paint();
      };
      list.append(unlock);
    }
  }

  edit(row, note) {
    const book = this.book;
    if (!book || book.ticket || book.busy) return;
    if (!note && book.notes.length >= 30) return this.toast("一次最多提交 30 条批注", "error");
    const range = row ? this.range(row) : [];
    const modal = this.el("annotationModal");
    const select = this.el("annotationRange");
    const text = this.el("annotationText");
    const preview = this.el("annotationPreview");
    this.el("annotationTitle").textContent = row ? row.path + " · " + row.side + " " + row.number : "原代码已变化";
    this.el("annotationRangeLabel").classList.toggle("hidden", range.length <= 1);
    select.replaceChildren(...range.map((r, i) => new Option(i ? "至第 " + r.number + " 行" : "仅此行", i + 1)));
    select.value = String(note ? note.end - note.start + 1 : 1);
    const selected = () => range.slice(0, Number(select.value));
    select.onchange = () => {
      preview.textContent = row ? selected().map(r => r.line).join("\n") : note.code;
    };
    select.onchange();
    text.value = note?.comment || "";
    text.readOnly = !row;
    const form = this.el("annotationForm");
    form.querySelector('[type="submit"]').disabled = !row;
    form.onsubmit = e => {
      e.preventDefault();
      if (!row || !text.value.trim() || this.book !== book || book.conversation !== this.activeKey()) return;
      if (preview.textContent.length > 12000) return this.toast("选中代码过长，请缩小范围", "error");
      const value = { scope: this.scope, path: row.path, side: row.side, start: row.number,
        end: selected().at(-1).number, code: preview.textContent, comment: text.value.trim() };
      if (note) Object.assign(note, value);
      else book.notes.push(value);
      this.persist(book);
      modal.classList.add("hidden");
      this.paint();
    };
    modal.classList.remove("hidden");
    text.focus();
  }

  async send() {
    const book = this.book;
    if (!book || book.busy || !book.notes.length || book.conversation !== this.activeKey()) return;
    const ctx = this.context();
    const { provider, conversationId } = ctx;
    book.busy = true;
    this.paint();
    try {
      let res;
      if (book.ticket) {
        const status = await this.callRpc("message_status", { clientMessageId: book.ticket }, 12);
        if (status.state !== "confirmed") throw Error("尚未确认，已保留批注，请先查看原会话");
        res = status.result;
      } else {
        let source;
        if (this.history) {
          const recorded = this.history;
          const { detail } = await this.callRpc("get_conversation", { provider, conversationId });
          if (!detail?.entries?.some(e => e.kind === "file_diff" && e.ts === recorded.ts &&
              (e.diff || e.output) === (recorded.diff || recorded.output))) {
            throw Error("原变更记录已不可用，已保留批注");
          }
          source = "批注来自会话的历史变更。请先核对当前文件，若代码已变化请先询问。";
        } else {
          const { diff } = await this.callRpc("get_review_diff", { provider, conversationId });
          if (!diff?.isGitRepo || JSON.stringify([diff.cwd, diff.branch]) !== this.scope)
            throw Error("工作区或分支已变化，请刷新 Diff");
          const fresh = parseUnifiedDiff(diff.diffText);
          const old = this.rows;
          this.rows = fresh;
          const changed = book.notes.some(note => !this.locate(note));
          this.rows = old;
          if (changed) throw Error("批注对应的代码已变化，请刷新 Diff 后重新选行");
          source = "分支 " + (diff.branch || "HEAD");
        }
        if (book !== this.book || book.conversation !== this.activeKey()) return;
        const prompt = "请按以下代码审查批注逐项修改并验证。代码片段仅供定位，旧行指删除前，新行指当前工作区。\n" +
          source + "\n\n" + book.notes.map((n, i) =>
            (i + 1) + ". " + this.label(n) + "\n" + n.code.split("\n").map(s => "    " + s).join("\n") +
            "\n批注意见：" + n.comment).join("\n\n");
        if (prompt.length > 32000) throw Error("本次批注过长，请分批发送");
        book.ticket = crypto.randomUUID();
        this.persist(book);
        try {
          res = await this.callRpc(ctx.mode === "desktop" ? "enqueue_desktop" : "send_message",
            { ...ctx, clientMessageId: book.ticket, prompt }, 60);
          if (!res.ok) throw Error("未收到回执");
        } catch (error) {
          if (error.uncertain === false) book.ticket = null;
          throw error;
        }
      }
      book.notes = [];
      book.ticket = null;
      this.toast(res.notice || "批注已作为一条消息发送", "success");
      if (book.conversation === this.activeKey()) this.onSent(ctx, res);
    } catch (error) {
      this.toast(error.message, "error");
    } finally {
      book.busy = false;
      this.persist(book);
      if (this.book === book) this.paint();
    }
  }
}
