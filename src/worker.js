// cf-keystone v0.2.0（2026-11-28 发布：PROXYIP 中转兜底，线上实测通过）
// 在 v0.1.1 基础上新增：可选 PROXYIP 中转兜底，专治「目标站在 Cloudflare 自家
// 网络上时，直连回程零字节」的问题。
//
// 实测依据（2026-11-28 01:25，本地探针经线上节点实测）：
//   google:80 正常回 4098 字节；x.com / chatgpt.com / iptest.us 的 443 端口
//   一律只回 VLESS 响应头 2 字节、随即关闭、回程正文 0 字节，耗时约 0.3 秒。
//   => 封锁在「读」这一侧发作：连接能建立、首包能发出，只是读不到任何数据。
//   => 兜底触发点：直连流结束/出错且回程字节数 == 0 时，改走中转重连并重发首包。
//   （与 edgetunnel 系成熟实现的「无数据重试」判据一致。）
//
// 环境变量（新增 PROXYIP，其余同 v0.1.1）：
//   UUID           必填
//   WS_PATH        可选
//   PREFERRED_IPS  可选，仅用于订阅生成
//   SUB_NAME       可选
//   PROXYIP        可选，中转地址：host / host:port / [ipv6]:port / 裸IPv6，
//                  支持 {colo} 占位符（替换为本次请求落地的 CF 机房代码）；
//                  不带端口时用目标端口。不设置 = 行为与 v0.1.1 完全一致。
//
// 注意：走中转时，中转机能看到目标地址与流量元数据（TLS 正文仍是端到端加密）。
// 用谁的中转是部署者的决定；本代码只提供接口。

import { connect } from 'cloudflare:sockets';

export default {
  async fetch(request, env) {
    const uuid = (env.UUID || '').trim().toLowerCase();
    if (!uuid) {
      return new Response('UUID not configured', { status: 500 });
    }

    const url = new URL(request.url);

    if (request.headers.get('Upgrade') === 'websocket') {
      if (env.WS_PATH && url.pathname !== env.WS_PATH) {
        return new Response('Not Found', { status: 404 });
      }
      return handleWebSocket(request, uuid, env);
    }

    if (url.pathname === '/' + uuid) {
      return new Response(buildSubscription(request, env, uuid), {
        headers: { 'content-type': 'text/plain; charset=utf-8' },
      });
    }

    return new Response('OK', { status: 200 });
  },
};

// ---------- 订阅生成（与 v0.1.1 相同） ----------

function buildSubscription(request, env, uuid) {
  const host = new URL(request.url).hostname;
  const name = (env.SUB_NAME || 'cf-keystone').trim();
  const endpoints = (env.PREFERRED_IPS || host)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const pathParam = env.WS_PATH ? `&path=${encodeURIComponent(env.WS_PATH)}` : '&path=%2F';

  const links = endpoints.map((ep, i) => {
    const epHost = ep.includes(':') && !ep.startsWith('[') ? `[${ep}]` : ep;
    return (
      `vless://${uuid}@${epHost}:443?encryption=none&security=tls` +
      `&sni=${host}&fp=chrome&type=ws&host=${host}${pathParam}` +
      `#${encodeURIComponent(name + '-' + (i + 1))}`
    );
  });

  return btoa(links.join('\n'));
}

// ---------- PROXYIP 解析 ----------

function parseProxyIP(raw, targetPort, colo) {
  if (!raw) return null;
  let s = String(raw).trim();
  if (!s) return null;
  if (s.includes('{colo}')) {
    if (!colo) return null; // 拿不到机房代码就不用猜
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
  // 裸 IPv6（多个冒号且没有端口语义）
  const firstColon = s.indexOf(':');
  const lastColon = s.lastIndexOf(':');
  if (firstColon !== -1 && firstColon !== lastColon) {
    // 形如 host:port 的域名/IPv4 不会有两个以上冒号；两个以上按裸 IPv6 处理，
    // 但末段是纯数字且前面只有一段时是 host:port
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

// ---------- WebSocket / VLESS 处理 ----------

function handleWebSocket(request, uuid, env) {
  const pair = new WebSocketPair();
  const [client, server] = Object.values(pair);
  server.accept();

  const earlyData = request.headers.get('sec-websocket-protocol') || '';
  const uuidBytes = uuidToBytes(uuid);
  const colo = request.cf && request.cf.colo ? String(request.cf.colo) : null;

  processVless(server, earlyData, uuidBytes, env, colo).catch(() => {
    try { server.close(1011, 'internal error'); } catch (_) {}
  });

  return new Response(null, { status: 101, webSocket: client });
}

async function processVless(ws, earlyDataB64, uuidBytes, env, colo) {
  const reader = wsToReader(ws, earlyDataB64);

  let buffer = new Uint8Array(0);
  async function fill(minBytes) {
    while (buffer.length < minBytes) {
      const chunk = await reader.read();
      if (chunk === null) throw new Error('stream closed');
      buffer = concatBytes(buffer, chunk);
    }
  }

  await fill(18);
  const version = buffer[0];
  if (!bytesEqual(buffer.subarray(1, 17), uuidBytes)) {
    throw new Error('invalid uuid');
  }
  const optLen = buffer[17];
  const cmdIndex = 18 + optLen;
  await fill(cmdIndex + 1);
  const command = buffer[cmdIndex];
  if (command !== 1) {
    throw new Error('only TCP (command=1) is supported');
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
    throw new Error('unknown address type');
  }

  const firstPayload = buffer.subarray(addrIndex);
  const relay = parseProxyIP(env.PROXYIP, port, colo);

  // 当前远端连接（可被兜底替换）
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

  // 客户端后续数据 -> 远端（后台跑，写向当前连接）
  const wsToRemote = (async () => {
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk === null) break;
        try {
          await writeToRemote(chunk);
        } catch (_) {
          // 远端正在切换/已断：丢弃这一片，等待兜底接管（握手阶段客户端
          // 在收到服务端数据前基本不会续发，风险与成熟实现相同）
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

  // 远端 -> 客户端，返回实际送达的字节数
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
      // 读出错按流结束处理，字节数说了算
    }
    return delivered;
  }

  async function dial(targetHost, targetPortNum) {
    const socket = connect({ hostname: targetHost, port: targetPortNum });
    const writer = attach(socket);
    if (firstPayload.length) await writer.write(firstPayload);
    return socket;
  }

  // 先直连
  let socket = null;
  let directFailed = false;
  try {
    socket = await dial(host, port);
  } catch (_) {
    directFailed = true;
  }

  // 回 VLESS 响应头
  ws.send(new Uint8Array([version, 0]));

  let delivered = 0;
  if (socket) {
    delivered = await pumpRemote(socket);
  }

  // 兜底判据：直连一个正文字节都没送回来，且配置了中转
  if ((directFailed || delivered === 0) && relay && !state.closed) {
    try {
      const relaySocket = await dial(relay.host, relay.port);
      delivered = await pumpRemote(relaySocket);
    } catch (_) {
      // 中转也失败，落到收尾
    }
  }

  try { ws.close(); } catch (_) {}
  await wsToRemote.catch(() => {});
}

// 把 WebSocket 消息（含 early data）包装成一个简单的异步读取器
// （与 v0.1.1 相同，含 Blob -> 字节的修复）
function wsToReader(ws, earlyDataB64) {
  const queue = [];
  let waiting = null;
  let closed = false;

  if (earlyDataB64) {
    try {
      queue.push(base64urlToBytes(earlyDataB64));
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

// ---------- 小工具 ----------

function uuidToBytes(uuid) {
  const hex = uuid.replace(/-/g, '');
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

function base64urlToBytes(str) {
  const b64 = str.replace(/-/g, '+').replace(/_/g, '/');
  const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
  const bin = atob(padded);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}
