import tls from "node:tls";

const HEAD_MAX = 1024;
const BAD = "HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n";
const UPGRADE = "HTTP/1.1 101 Switching Protocols\r\nUpgrade: deck-link\r\nConnection: Upgrade\r\n\r\n";
const log = (...a) => { if (!process.env.NODE_TEST_CONTEXT) console.log(new Date().toISOString(), ...a); };

const validHead = head => {
  const [line, ...hs] = head.split("\r\n");
  return line === "GET /v1/link HTTP/1.1" && hs.some(h => /^upgrade:\s*deck-link\s*$/i.test(h));
};

// makeSession(write, { boardId, onBoard, socket }) returns a session with feed()
export function startListener({ pki, boards, makeSession, port = 7341, host = "0.0.0.0" }) {
  const server = tls.createServer({
    key: pki.serverKeyPem, cert: pki.serverCertPem, ca: [pki.caPem],
    requestCert: true, rejectUnauthorized: true, minVersion: "TLSv1.3",
  }, socket => {
    socket.on("error", () => {});
    const rec = boards.bySerial(String(socket.getPeerCertificate().serialNumber ?? "").toLowerCase());
    if (!rec) return socket.destroy();
    const { boardId } = rec;
    socket.setTimeout(5000, () => socket.destroy());
    let buf = Buffer.alloc(0), s = null;
    socket.on("data", chunk => {
      if (s) return s.feed(chunk);
      buf = Buffer.concat([buf, chunk]);
      const end = buf.indexOf("\r\n\r\n");
      if (end < 0 && buf.length <= HEAD_MAX) return;
      if (end < 0 || end + 4 > HEAD_MAX || !validHead(buf.subarray(0, end).toString("latin1"))) return socket.end(BAD);
      socket.setTimeout(0);
      socket.setKeepAlive(true, 10000);
      socket.write(UPGRADE);
      const rest = buf.subarray(end + 4);
      s = makeSession(b => { if (socket.writable) socket.write(Buffer.from(b)); }, {
        boardId, socket,
        onBoard: id => { if (id !== boardId) { log("wifi: board id mismatch"); socket.destroy(); return false; } },
      });
      if (rest.length) s.feed(rest);
    });
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      server.on("error", e => log("wifi: listener error", e.message));
      resolve({
      port: server.address().port,
      close: () => new Promise(r => { server.close(r); server.closeAllConnections?.(); }),
      });
    });
  });
}
