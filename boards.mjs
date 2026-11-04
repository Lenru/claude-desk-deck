import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function boardStore(file = path.join(os.homedir(), ".desk-deck", "boards.json")) {
  // read fresh every call so --forget-board needs no restart
  const read = () => { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return {}; } };
  const write = m => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(m, null, 2), { mode: 0o600 });
  };
  return {
    get: id => read()[id] ?? null,
    bySerial(serialHex) {
      const hit = Object.entries(read()).find(([, v]) => v.serial === serialHex);
      return hit ? { boardId: hit[0], hostsKey: hit[1].hostsKey } : null;
    },
    put(id, rec) { const m = read(); m[id] = { serial: rec.serial, hostsKey: rec.hostsKey }; write(m); },
    forget(id) { if (id === undefined) return write({}); const m = read(); delete m[id]; write(m); },
  };
}
