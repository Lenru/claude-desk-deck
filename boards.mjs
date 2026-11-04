import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function boardStore(file = path.join(os.homedir(), ".desk-deck", "boards.json")) {
  // read fresh every call so --forget-board needs no restart
  // only a missing file is empty; a corrupt one must throw or the next put drops every board
  const read = () => {
    try { return JSON.parse(fs.readFileSync(file, "utf8")); }
    catch (e) { if (e.code === "ENOENT") return {}; throw e; }
  };
  const write = m => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(m, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, file);
  };
  return {
    get: id => read()[id] ?? null,
    bySerial(serialHex) {
      const hit = Object.entries(read()).find(([, v]) => v.serial === serialHex);
      return hit ? { boardId: hit[0], hostsKey: hit[1].hostsKey } : null;
    },
    put(id, rec) { const m = read(); m[id] = { serial: rec.serial, hostsKey: rec.hostsKey }; write(m); },
    forget(id) {
      const m = read(), n = Object.keys(m).length;
      if (id === undefined) write({}); else { delete m[id]; write(m); }
      return id === undefined ? n : n - Object.keys(m).length;
    },
  };
}
