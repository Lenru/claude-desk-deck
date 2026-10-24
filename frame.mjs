// Deck Link framing (docs/link/protocol.md in brushknight/agents-deck):
//   COBS( 0xDE 0xC1 | 0x01 | <Frame protobuf> | CRC16 hi | CRC16 lo ) 0x00

const MAGIC = [0xde, 0xc1, 0x01];

// CRC-16/CCITT-FALSE: poly 0x1021, init 0xFFFF, no reflection, no final xor.
export function crc16(bytes) {
  let crc = 0xffff;
  for (const b of bytes) {
    crc ^= b << 8;
    for (let i = 0; i < 8; i++) crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
  }
  return crc;
}

export function cobsEncode(data) {
  const out = [0];
  let code = 1, codeAt = 0;
  for (const b of data) {
    if (b === 0) { out[codeAt] = code; codeAt = out.length; out.push(0); code = 1; continue; }
    out.push(b);
    if (++code === 0xff) { out[codeAt] = code; codeAt = out.length; out.push(0); code = 1; }
  }
  out[codeAt] = code;
  return Uint8Array.from(out);
}

export function cobsDecode(data) {
  const out = [];
  for (let i = 0; i < data.length;) {
    const code = data[i++];
    if (code === 0) return null;
    for (let k = 1; k < code; k++) { if (i >= data.length) return null; out.push(data[i++]); }
    if (code < 0xff && i < data.length) out.push(0);
  }
  return Uint8Array.from(out);
}

// protobuf bytes -> bytes on the wire, delimiter included
export function pack(pb) {
  const body = [...MAGIC, ...pb];
  const crc = crc16(body);
  return Uint8Array.from([...cobsEncode([...body, crc >> 8, crc & 0xff]), 0]);
}

// Feed it serial bytes; it calls onFrame(protobufBytes) per valid frame and
// ignores everything else (an ESP32 boot log, a corrupt frame).
export function reader(onFrame) {
  let buf = [];
  return chunk => {
    for (const b of chunk) {
      if (b !== 0) { if (buf.length < 8192) buf.push(b); continue; }
      const raw = buf.length ? cobsDecode(buf) : null;
      buf = [];
      if (!raw || raw.length < 5 || raw[0] !== MAGIC[0] || raw[1] !== MAGIC[1] || raw[2] !== MAGIC[2]) continue;
      const end = raw.length - 2;
      if (crc16(raw.subarray(0, end)) !== ((raw[end] << 8) | raw[end + 1])) continue;
      onFrame(raw.slice(3, end));
    }
  };
}
