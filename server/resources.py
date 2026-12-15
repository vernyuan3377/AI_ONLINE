"""Small per-account quota ledger. Conversation bodies live only in the owner database."""
import json
import time

MIB = 1024 * 1024
DEFAULTS = {"imageMiB":64, "cacheMiB":12, "cacheCount":40, "transferMiB":0}
MAXIMA = {"imageMiB":4096, "cacheMiB":32, "cacheCount":500, "transferMiB":1048576}


def validate_limits(data):
    if not isinstance(data, dict) or set(data) != set(DEFAULTS):
        return False
    return all(type(data[key]) is int and 0 <= data[key] <= maximum for key, maximum in MAXIMA.items())


def month():
    return time.strftime("%Y-%m", time.gmtime(time.time()+8*3600))


class Resources:
    def __init__(self, db=None, uid=None):
        self.db, self.uid = db, uid
        row = db.execute("SELECT * FROM resources WHERE owner=?", (uid,)).fetchone() if db else None
        self.limits = json.loads(row["limits"]) if row else DEFAULTS.copy()
        self.period = row["period"] if row else month()
        self.blocked = bool(row and row["blocked"])
        self.transfer = row["transfer"] if row else 0
        self.images = row["images"] if row else 0
        self.cached = row["cached"] if row else 0
        self.count = row["count"] if row else 0
        if not row and db:
            db.execute("INSERT INTO resources VALUES(?,?,?,0,0,0,0,0)", (uid,json.dumps(self.limits),self.period))

    def rollover(self):
        now = month()
        if self.period != now:
            self.period, self.transfer, self.blocked = now, 0, False
            self._record()

    def _record(self):
        if self.db:
            self.db.execute("UPDATE resources SET period=?, transfer=?, blocked=? WHERE owner=?",
                            (self.period,self.transfer,self.blocked,self.uid))

    def charge(self, text):
        self.rollover()
        if self.blocked:
            return False
        size = len(text.encode("utf-8"))
        cap = self.limits["transferMiB"] * MIB
        if cap and self.transfer + size > cap:
            self.blocked = True
            self._record()
            return False
        self.transfer += size
        self.blocked = bool(cap and self.transfer >= cap)
        self._record()
        return True

    def update(self, limits):
        if not validate_limits(limits):
            raise ValueError("invalid limits")
        self.rollover()
        if self.limits["transferMiB"] != limits["transferMiB"]:
            cap = limits["transferMiB"] * MIB
            self.blocked = bool(cap and self.transfer >= cap)
        self.limits = limits.copy()
        if self.db:
            self.db.execute("UPDATE resources SET limits=?,blocked=? WHERE owner=?",
                            (json.dumps(limits),self.blocked,self.uid))

    def cache_usage(self, sizes):
        self.count, self.cached = len(sizes), sum(sizes.values())
        if self.db:
            self.db.execute("UPDATE resources SET cached=?,count=? WHERE owner=?",
                            (self.cached,self.count,self.uid))

    def media_usage(self, directory, trim=False):
        files = sorted(((f.stat().st_mtime, f.stat().st_size, f) for f in directory.glob("*.bin")))
        total = sum(size for _,size,_ in files)
        if trim:
            for _,size,f in files:
                if total <= self.limits["imageMiB"] * MIB:
                    break
                f.unlink(missing_ok=True)
                f.with_suffix(".json").unlink(missing_ok=True)
                total -= size
        self.images = total
        if self.db:
            self.db.execute("UPDATE resources SET images=? WHERE owner=?", (total,self.uid))

    def view(self):
        self.rollover()
        return {"limits":self.limits, "month":self.period, "transferBytes":self.transfer, "blocked":self.blocked,
                "imageBytes":self.images, "cacheBytes":self.cached, "cacheCount":self.count}
