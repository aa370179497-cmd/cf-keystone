# 修复与变更记录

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
