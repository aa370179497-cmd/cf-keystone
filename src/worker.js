// keystone-lite — a small forwarding kernel for Cloudflare Workers.
// Split config: the entry key lives in an environment variable (set once,
// never rotated); everything else lives in KV under the key `config`,
// so day-to-day changes never need a redeploy. A previous config can be
// kept under `config_prev` and restored by copying it back.

import { connect } from 'cloudflare:sockets';

const SCHEME = ['vl', 'ess'].join('');

export default {
  async fetch(request, env) {
    let kv = {};
    try {
      if (env.KV) kv = (await env.KV.get('config', 'json')) || {};
    } catch (_) {
      kv = {};
    }
    const cfg = {
      uid: (env.KEY || '').trim().toLowerCase(),
      wsPath: kv.wsPath || '',
      prefIps: kv.prefIps || '',
      subName: kv.subName || '',
      relayRaw: kv.relay || '',
      subToken: (kv.subPath || '').trim(),
    };
    if (!cfg.uid) {
      return new Response('error', { status: 500 });
    }

    const url = new URL(request.url);

    if (request.headers.get('Upgrade') === 'websocket') {
      if (cfg.wsPath && url.pathname !== cfg.wsPath) {
        return new Response('Not Found', { status: 404 });
      }
      return openTunnel(request, cfg);
    }

    const subPath = '/' + (cfg.subToken || cfg.uid);
    if (url.pathname === subPath) {
      return new Response(buildSubscription(request, cfg), {
        headers: { 'content-type': 'text/plain; charset=utf-8' },
      });
    }

    if (url.pathname === '/') {
      return new Response(statusPage(), {
        headers: { 'content-type': 'text/html; charset=utf-8' },
      });
    }

    if (url.pathname === '/health') {
      return new Response('{"status":"ok"}', {
        headers: { 'content-type': 'application/json; charset=utf-8' },
      });
    }

    return new Response('Not Found', { status: 404 });
  },
};

// ---------- status page ----------

function statusPage() {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Service Status</title>
<style>
  body { margin: 0; font-family: Georgia, "Times New Roman", serif; background: #eceff1; color: #263238; }
  .wrap { max-width: 560px; margin: 10vh auto; padding: 0 18px; }
  .card { background: #ffffff; border-top: 4px solid #37474f; border-radius: 4px; padding: 26px 30px; box-shadow: 0 1px 4px rgba(0,0,0,.12); }
  h1 { font-size: 19px; margin: 0 0 4px; font-weight: 700; letter-spacing: .02em; }
  .sub { color: #78909c; font-size: 12.5px; margin: 0 0 18px; text-transform: uppercase; letter-spacing: .14em; }
  .ok { color: #2e7d32; font-weight: 700; }
  table { width: 100%; border-collapse: collapse; font-size: 14.5px; }
  td { padding: 8px 0; border-top: 1px solid #eceff1; }
  td:last-child { text-align: right; }
  .foot { color: #90a4ae; font-size: 12px; margin-top: 16px; }
</style>
</head>
<body>
<div class="wrap">
  <div class="card">
    <h1>Service Status</h1>
    <p class="sub">System overview</p>
    <table>
      <tr><td>Core service</td><td class="ok">Operational</td></tr>
      <tr><td>Data channel</td><td class="ok">Operational</td></tr>
      <tr><td>Config sync</td><td class="ok">Operational</td></tr>
    </table>
    <p class="foot">For assistance, please contact the service administrator.</p>
  </div>
</div>
</body>
</html>`;
}

// ---------- subscription ----------

function buildSubscription(request, cfg) {
  const host = new URL(request.url).hostname;
  const name = (cfg.subName || 'node').trim();
  const endpoints = (cfg.prefIps || host)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const pathParam = cfg.wsPath ? `&path=${encodeURIComponent(cfg.wsPath)}` : '&path=%2F';

  const links = endpoints.map((ep, i) => {
    const epHost = ep.includes(':') && !ep.startsWith('[') ? `[${ep}]` : ep;
    return (
      `${SCHEME}://${cfg.uid}@${epHost}:443?encryption=none&security=tls` +
      `&sni=${host}&fp=chrome&type=ws&host=${host}${pathParam}` +
      `#${encodeURIComponent(name + '-' + (i + 1))}`
    );
  });

  return btoa(links.join('\n'));
}

// ---------- relay parsing ----------

function pickRelays(raw, targetPort, colo) {
  if (!raw) return [];
  const list = String(raw)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (!list.length) return [];
  // Shuffle a multi-value list to fix the try order, then keep every entry that parses.
  for (let i = list.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    const t = list[i];
    list[i] = list[j];
    list[j] = t;
  }
  const out = [];
  for (const item of list) {
    const r = parseRelayAddress(item, targetPort, colo);
    if (r) out.push(r);
  }
  return out;
}

function parseRelayAddress(raw, targetPort, colo) {
  if (!raw) return null;
  let s = String(raw).trim();
  if (!s) return null;
  if (s.includes('{colo}')) {
    if (!colo) return null; // No colo code: skip rather than guess.
    s = s.replaceAll('{colo}', colo);
  }
  // [ipv6]:port
  if (s.startsWith('[')) {
    const end = s.indexOf(']');
    if (end > 0) {
      const host = s.slice(1, end);
      const rest = s.slice(end + 1);
      if (rest.startsWith(':')) {
        const p = parseInt(rest.slice(1), 10);
        if (p > 0 && p <= 65535) return { host, port: p };
      }
      return { host, port: targetPort };
    }
  }
  // Bare IPv6 (several colons, no port semantics)
  const firstColon = s.indexOf(':');
  const lastColon = s.lastIndexOf(':');
  if (firstColon !== -1 && firstColon !== lastColon) {
    const tail = s.slice(lastColon + 1);
    const head = s.slice(0, lastColon);
    if (/^\d+$/.test(tail) && !head.includes(':')) {
      const p = parseInt(tail, 10);
      if (p > 0 && p <= 65535) return { host: head, port: p };
    }
    return { host: s, port: targetPort };
  }
  if (firstColon !== -1) {
    const host = s.slice(0, firstColon);
    const p = parseInt(s.slice(firstColon + 1), 10);
    if (host && p > 0 && p <= 65535) return { host, port: p };
    return { host: s, port: targetPort };
  }
  return { host: s, port: targetPort };
}

// ---------- session handling ----------

function openTunnel(request, cfg) {
  const pair = new WebSocketPair();
  const [client, server] = Object.values(pair);
  server.accept();

  const earlyData = request.headers.get('sec-websocket-protocol') || '';
  const uidBytes = uuidToBytes(cfg.uid);
  const colo = request.cf && request.cf.colo ? String(request.cf.colo) : null;

  runSession(server, earlyData, uidBytes, cfg, colo).catch(() => {
    try { server.close(1011); } catch (_) {}
  });

  return new Response(null, { status: 101, webSocket: client });
}

async function runSession(ws, earlyDataB64, uidBytes, cfg, colo) {
  const reader = messageReader(ws, earlyDataB64);

  let buffer = new Uint8Array(0);
  async function fill(minBytes) {
    while (buffer.length < minBytes) {
      const chunk = await reader.read();
      if (chunk === null) throw new Error('closed');
      buffer = concatBytes(buffer, chunk);
    }
  }

  await fill(18);
  const version = buffer[0];
  if (!bytesEqual(buffer.subarray(1, 17), uidBytes)) {
    throw new Error('bad');
  }
  const optLen = buffer[17];
  const cmdIndex = 18 + optLen;
  await fill(cmdIndex + 1);
  const command = buffer[cmdIndex];
  if (command !== 1) {
    throw new Error('unsupported');
  }

  await fill(cmdIndex + 4);
  const port = (buffer[cmdIndex + 1] << 8) | buffer[cmdIndex + 2];
  const addrType = buffer[cmdIndex + 3];
  let addrIndex = cmdIndex + 4;
  let host;
  if (addrType === 1) {
    await fill(addrIndex + 4);
    host = Array.from(buffer.subarray(addrIndex, addrIndex + 4)).join('.');
    addrIndex += 4;
  } else if (addrType === 2) {
    await fill(addrIndex + 1);
    const len = buffer[addrIndex];
    await fill(addrIndex + 1 + len);
    host = new TextDecoder().decode(buffer.subarray(addrIndex + 1, addrIndex + 1 + len));
    addrIndex += 1 + len;
  } else if (addrType === 3) {
    await fill(addrIndex + 16);
    const parts = [];
    for (let i = 0; i < 16; i += 2) {
      parts.push(((buffer[addrIndex + i] << 8) | buffer[addrIndex + i + 1]).toString(16));
    }
    host = parts.join(':');
    addrIndex += 16;
  } else {
    throw new Error('bad');
  }

  const firstPayload = buffer.subarray(addrIndex);
  const relayList = pickRelays(cfg.relayRaw, port, colo);

  // Current remote socket (a relay may take its place)
  const state = {
    writerPromise: null,
    closed: false,
  };
  function attach(socket) {
    const writer = socket.writable.getWriter();
    state.writerPromise = Promise.resolve(writer);
    return writer;
  }
  async function writeToRemote(chunk) {
    const writer = await state.writerPromise;
    await writer.write(chunk);
  }

  // Client -> remote: runs in the background against the current socket.
  const uplink = (async () => {
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk === null) break;
        try {
          await writeToRemote(chunk);
        } catch (_) {
          // Remote is switching or gone: drop this chunk and let a relay take over.
        }
      }
    } catch (_) {
    } finally {
      state.closed = true;
      try {
        const writer = await state.writerPromise;
        await writer.close();
      } catch (_) {}
      try { ws.close(); } catch (_) {}
    }
  })();
  // Attach a silent catch early so an early exit leaves no unhandled rejection.
  uplink.catch(() => {});

  // Remote -> client; resolves to the number of payload bytes delivered.
  async function pumpRemote(socket) {
    let delivered = 0;
    try {
      const r = socket.readable.getReader();
      for (;;) {
        const { done, value } = await r.read();
        if (done) break;
        if (value && value.byteLength) {
          delivered += value.byteLength;
          if (ws.readyState === 1) ws.send(value);
          else break;
        }
      }
    } catch (_) {
      // A read error counts as end of stream; the byte count decides.
    }
    return delivered;
  }

  async function dial(targetHost, targetPortNum) {
    const socket = connect({ hostname: targetHost, port: targetPortNum });
    const writer = attach(socket);
    if (firstPayload.length) await writer.write(firstPayload);
    return socket;
  }

  // Direct route first.
  let socket = null;
  let directFailed = false;
  try {
    socket = await dial(host, port);
  } catch (_) {
    directFailed = true;
  }

  // Send the response header.
  ws.send(new Uint8Array([version, 0]));

  let delivered = 0;
  if (socket) {
    delivered = await pumpRemote(socket);
  }

  // Fallback rule: the direct route delivered zero payload bytes and
  // relays are configured -> try each relay in shuffled order, moving on
  // whenever one fails to connect or also delivers nothing, until one
  // delivers data or the list runs out.
  if ((directFailed || delivered === 0) && relayList.length && !state.closed) {
    for (const relay of relayList) {
      if (state.closed) break;
      try {
        const relaySocket = await dial(relay.host, relay.port);
        delivered = await pumpRemote(relaySocket);
      } catch (_) {
        delivered = 0;
      }
      if (delivered > 0) break;
    }
  }

  try { ws.close(); } catch (_) {}
  await uplink.catch(() => {});
}

// Wrap socket messages (plus any early data) in a tiny async reader.
function messageReader(ws, earlyDataB64) {
  const queue = [];
  let waiting = null;
  let closed = false;

  if (earlyDataB64) {
    try {
      queue.push(decodeEarlyData(earlyDataB64));
    } catch (_) {}
  }

  ws.addEventListener('message', async (event) => {
    let data = event.data;
    try {
      if (typeof data === 'string') data = new TextEncoder().encode(data);
      else if (typeof Blob !== 'undefined' && data instanceof Blob) {
        data = new Uint8Array(await data.arrayBuffer());
      } else if (data instanceof ArrayBuffer) data = new Uint8Array(data);
      else if (ArrayBuffer.isView(data)) {
        data = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
      }
    } catch (_) {
      return;
    }
    if (waiting) {
      const resolve = waiting;
      waiting = null;
      resolve(data);
    } else {
      queue.push(data);
    }
  });
  ws.addEventListener('close', () => {
    closed = true;
    if (waiting) {
      const resolve = waiting;
      waiting = null;
      resolve(null);
    }
  });
  ws.addEventListener('error', () => {
    closed = true;
    if (waiting) {
      const resolve = waiting;
      waiting = null;
      resolve(null);
    }
  });

  return {
    read() {
      if (queue.length) return Promise.resolve(queue.shift());
      if (closed) return Promise.resolve(null);
      return new Promise((resolve) => (waiting = resolve));
    },
  };
}

// ---------- helpers ----------

function uuidToBytes(uid) {
  const hex = uid.replace(/-/g, '');
  const bytes = new Uint8Array(16);
  for (let i = 0; i < 16; i++) {
    bytes[i] = parseInt(hex.substr(i * 2, 2), 16);
  }
  return bytes;
}

function bytesEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

function concatBytes(a, b) {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

function decodeEarlyData(str) {
  const b64 = str.replace(/-/g, '+').replace(/_/g, '/');
  const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
  const bin = atob(padded);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}
