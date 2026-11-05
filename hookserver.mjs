// Localhost server the PermissionRequest hook talks to. Writes {port, secret} to a file only the hook reads.
import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const send = (res, code, obj) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(obj)); };

export async function startHookServer({ isReady, onPrompt, onWifi, onTailscale, file = path.join(os.homedir(), ".desk-deck", "hook.json") }) {
  const secret = crypto.randomBytes(32).toString("hex");
  const server = http.createServer(async (req, res) => {
    const nonce = String(req.headers["x-deck-nonce"] ?? "");
    const mac = who => crypto.createHmac("sha256", secret).update(who + ":" + nonce).digest("hex");
    const given = Buffer.from(String(req.headers["x-deck-auth"] ?? "")), want = Buffer.from(mac("client"));
    if (!nonce || given.length !== want.length || !crypto.timingSafeEqual(given, want)) return send(res, 403, { error: "forbidden" });
    res.setHeader("x-deck-proof", mac("server")); // proves to the hook that we know the secret
    try {
      if (req.method === "GET" && req.url === "/ready") return send(res, 200, { ready: !!isReady() });
      if (req.method === "POST" && req.url === "/prompt") {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        const ac = new AbortController();
        res.on("close", () => { if (!res.writableFinished) ac.abort(); }); // client hung up before a reply
        const output = await onPrompt(body, ac.signal);
        if (!res.destroyed) send(res, 200, { output: output ?? null });
        return;
      }
      if (req.method === "POST" && req.url === "/wifi") {
        if (!onWifi) return send(res, 501, { error: "no wifi" });
        const chunks = [];
        for await (const c of req) chunks.push(c);
        return send(res, 200, { result: await onWifi(JSON.parse(Buffer.concat(chunks).toString("utf8"))) }); // body holds the password: never logged
      }
      if (req.method === "POST" && req.url === "/tailscale") {
        if (!onTailscale) return send(res, 501, { error: "no tailscale" });
        const chunks = [];
        for await (const c of req) chunks.push(c);
        return send(res, 200, { result: await onTailscale(JSON.parse(Buffer.concat(chunks).toString("utf8"))) }); // body holds the auth key: never logged
      }
      send(res, 404, { error: "not found" });
    } catch { if (!res.headersSent) send(res, 500, { error: "failed" }); else res.destroy(); }
  });
  await new Promise((ok, no) => { server.once("error", no); server.listen(0, "127.0.0.1", ok); });
  const { port } = server.address();
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify({ port, secret }), { mode: 0o600 });
  return {
    port,
    close: () => new Promise(ok => {
      fs.rmSync(file, { force: true });
      server.close(() => ok());
      server.closeAllConnections(); // ends in-flight /prompt waits
    }),
  };
}
