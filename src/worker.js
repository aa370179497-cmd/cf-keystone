// cf-keystone — 自用 Cloudflare Workers 代理微内核（MVP）
// 协议：VLESS over WebSocket + TLS（由 Cloudflare 终止）
// 设计原则：
//   1. 不依赖任何 API Token，手动部署，配置只走环境变量
//   2. 优选 IP 写死在环境变量里，绝不自动切换（杜绝出口乱跳）
//   3. UUID 是唯一的钥匙；可选 WS_PATH 把入口藏起来防扫描
//
// 环境变量：
//   UUID           必填，本人的 UUID，同时也是订阅路径 /<UUID>
//   WS_PATH        可选，WebSocket 入口路径，如 /my-secret-path；不填则任意路径可连
//   PREFERRED_IPS  可选，逗号分隔的优选 IP/域名列表，用于生成订阅；不填则用当前域名
//   SUB_NAME       可选，订阅里节点名前缀，默认 cf-keystone
//
// 已知限制（MVP）：仅 TCP（命令 1）；UDP 后续版本再加，客户端请用远程 DNS/DoH。

import { connect } from 'cloudflare:sockets';

export default {
  async fetch(request, env) {
    const uuid = (env.UUID || '').trim().toLowerCase();
    if (!uuid) {
      return new Response('UUID not configured', { status: 500 });
    }

    const url = new URL(request.url);

    // WebSocket 入口
    if (request.headers.get('Upgrade') === 'websocket') {
      if (env.WS_PATH && url.pathname !== env.WS_PATH) {
        return new Response('Not Found', { status: 404 });
      }
      return handleWebSocket(request, uuid);
    }

    // 订阅：GET /<UUID>
    if (url.pathname === '/' + uuid) {
      return new Response(buildSubscription(request, env, uuid), {
        headers: { 'content-type': 'text/plain; charset=utf-8' },
      });
    }

    // 其余路径一律装普通站点，不暴露任何信息
    return new Response('OK', { status: 200 });
  },
};

// ---------- 订阅生成 ----------

function buildSubscription(request, env, uuid) {
  const host = new URL(request.url).hostname;
  const name = (env.SUB_NAME || 'cf-keystone').trim();
  const endpoints = (env.PREFERRED_IPS || host)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const pathParam = env.WS_PATH ? `&path=${encodeURIComponent(env.WS_PATH)}` : '&path=%2F';

  const links = endpoints.map((ep, i) => {
    // IPv6 地址在 URL 里要加方括号
    const epHost = ep.includes(':') && !ep.startsWith('[') ? `[${ep}]` : ep;
    return (
      `vless://${uuid}@${epHost}:443?encryption=none&security=tls` +
      `&sni=${host}&fp=chrome&type=ws&host=${host}${pathParam}` +
      `#${encodeURIComponent(name + '-' + (i + 1))}`
    );
  });

  // 通用订阅格式：每行一条链接，整体 base64
  return btoa(links.join('\n'));
}

// ---------- WebSocket / VLESS 处理 ----------

function handleWebSocket(request, uuid) {
  const pair = new WebSocketPair();
  const [client, server] = Object.values(pair);
  server.accept();

  const earlyData = request.headers.get('sec-websocket-protocol') || '';
  const uuidBytes = uuidToBytes(uuid);

  processVless(server, earlyData, uuidBytes).catch(() => {
    try { server.close(1011, 'internal error'); } catch (_) {}
  });

  return new Response(null, { status: 101, webSocket: client });
}

async function processVless(ws, earlyDataB64, uuidBytes) {
  const reader = wsToReader(ws, earlyDataB64);

  // 累积字节直到能完整解析 VLESS 头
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
    throw new Error('only TCP (command=1) is supported in MVP');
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

  // 连接目标
  const remote = connect({ hostname: host, port });
  const writer = remote.writable.getWriter();
  if (firstPayload.length) await writer.write(firstPayload);

  // 回 VLESS 响应头
  ws.send(new Uint8Array([version, 0]));

  // 远端 -> 客户端
  const remoteToWs = remote.readable.pipeTo(
    new WritableStream({
      write(chunk) {
        if (ws.readyState === 1) ws.send(chunk);
      },
      close() {
        try { ws.close(); } catch (_) {}
      },
    })
  );

  // 客户端后续数据 -> 远端
  const wsToRemote = (async () => {
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk === null) break;
        await writer.write(chunk);
      }
    } catch (_) {
      // 连接结束或出错，落到 finally 收尾
    } finally {
      try { await writer.close(); } catch (_) {}
      try { ws.close(); } catch (_) {}
    }
  })();

  await Promise.race([remoteToWs, wsToRemote]).catch(() => {});
}

// 把 WebSocket 消息（含 early data）包装成一个简单的异步读取器
function wsToReader(ws, earlyDataB64) {
  const queue = [];
  let waiting = null;
  let closed = false;

  if (earlyDataB64) {
    try {
      queue.push(base64urlToBytes(earlyDataB64));
    } catch (_) {
      // early data 解码失败就忽略，后续消息里通常还有完整头
    }
  }

  ws.addEventListener('message', async (event) => {
    let data = event.data;
    // 注意：新版 Workers 运行时里，二进制消息的 event.data 是 Blob，必须先转字节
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
