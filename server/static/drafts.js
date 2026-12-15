// Text and receipt IDs are saved synchronously. Large attachments live in IndexedDB.
class ChatDrafts {
  constructor(warn) {
    this.warn = warn;
    this.cache = new Map();
  }

  storage(key) { return "ai-online.draft." + (this.scope || "") + key; }

  async attachments(key, write) {
    this.db ??= new Promise((resolve, reject) => {
      const request = indexedDB.open("ai-online.drafts" + (this.scope || ""), 1);
      request.onupgradeneeded = () => request.result.createObjectStore("images");
      request.onerror = () => reject(request.error);
      request.onsuccess = () => resolve(request.result);
    });
    const db = await this.db;
    return new Promise((resolve, reject) => {
      const tx = db.transaction("images", write ? "readwrite" : "readonly");
      const store = tx.objectStore("images");
      const op = !write ? store.get(key) : write.length ? store.put(write, key) : store.delete(key);
      tx.oncomplete = () => resolve(op.result);
      tx.onabort = () => reject(tx.error);
    });
  }

  get(key) {
    if (this.cache.has(key)) return this.cache.get(key);
    let data;
    try { data = JSON.parse(localStorage.getItem(this.storage(key))); } catch {}
    const draft = { text: data?.text || "", ticket: data?.ticket, images: [] };
    this.cache.set(key, draft);
    if (data?.count) {
      draft.loading = this.attachments(key).then(images => {
        if (images?.length !== data.count) throw Error();
        draft.images = images;
      }).catch(() => {
        draft.ticket = null;
        this.warn("草稿附件恢复失败，请核对后重新添加", "error");
      }).finally(() => { draft.loading = null; });
    }
    return draft;
  }

  save(key, imagesChanged = false) {
    const { text, images, ticket } = this.get(key);
    const warn = () => {
      if (!this.warned) this.warn("浏览器存储不可用，草稿可能仅在本页保留", "error");
      this.warned = true;
    };
    try {
      if (text || images.length || ticket) {
        localStorage.setItem(this.storage(key), JSON.stringify({ text, ticket, count: images.length }));
      } else {
        localStorage.removeItem(this.storage(key));
      }
    } catch { warn(); }
    if (imagesChanged) this.attachments(key, images.slice()).catch(warn);
  }

  clear(key) {
    const previous = this.get(key);
    this.cache.set(key, { text: "", images: [] });
    this.save(key, previous.images.length > 0);
  }
}
