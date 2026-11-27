# 修复与变更记录

## 2026-11-28 · v0.2.0（PROXYIP 中转兜底）

- 新增可选环境变量 `PROXYIP`：直连回程零字节（目标站在 Cloudflare 自家网络上被平台封锁）时，自动改走中转重连并重发首包；不设置时行为与 v0.1.1 完全一致。
- 触发判据来自 2026-11-28 凌晨探针实测：CF 托管目标的连接能建立、首包能发出，但回程正文 0 字节、约 0.3 秒关闭——封锁在读侧发作，故以「直连流结束/出错且已回字节 == 0」为切换点（与 edgetunnel 系实现的无数据重试判据一致）。
- 线上验证（正式节点）：google:80 直连 4098 字节 0.28s；iptest.us:80 经中转兜底回 4098 字节 200 OK；v2rayN 真机 251ms，X / ChatGPT 可达。
- 同夜运维记录：旧域名因注册商侧 NS 委派失效死亡（522），域名迁移至另一家免费域名服务；Worker 对象再次出现创建即损坏（本次症状 522 而非 1101），删号重建治根。

## 2026-11-27 · v0.1.1（Blob 消息修复）

- 修复：当前 Workers 运行时以 Blob（而非 ArrayBuffer）交付 WS 二进制消息，旧处理导致真实 VLESS 流量静默挂起；改为先把 Blob 转字节再解析。本地 workerd 夹具端到端验证通过后上线，真机 227ms 跑通。

## 2026-11-26 · v0.1.0（MVP 立项）

- 项目创建：cf-keystone 立项，代码先存本地仓库，验证可用后再公开到 GitHub。
- 内核 `src/worker.js` 第一版：
  - VLESS over WebSocket，UUID 鉴权（常数时间比较）；
  - 支持 WebSocket early data（sec-websocket-protocol）；
  - 地址类型支持 IPv4 / 域名 / IPv6；
  - 订阅生成：`GET /<UUID>` 返回 base64 订阅，按 `PREFERRED_IPS` 生成多条链接；
  - 可选 `WS_PATH` 隐藏入口，非入口路径的 WS 请求返回 404；
  - 非订阅、非 WS 的普通请求统一返回 `OK`，不暴露服务信息。
- 已知限制：仅 TCP（VLESS 命令 1）；UDP 未实现。
- 部署方式：手动粘贴到 Cloudflare Worker 在线编辑器，或 wrangler；不使用任何 API Token 托管方案。
