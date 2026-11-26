# cf-keystone

自用 Cloudflare Workers 代理微内核。和合伙人一起手搓的项目：代码全公开，每一行都知道在干什么。

## 为什么再造一个

市面上的同类项目（比如 CFPilot）功能多，但有三个我们受不了的点：

1. 全自动部署要交出 Cloudflare API Token，等于把整个账号的钥匙给出去；
2. 自动优选、自动换 IP，出口跳来跳去，很多网站要二次连接；
3. 代码是黑箱，出了问题不知道从哪查。

cf-keystone 的取舍正好反过来：

- **手动部署**，不碰 API Token，配置只走环境变量；
- **优选 IP 写死**，用自己测过好用的几个，不自动切换，出口稳；
- **代码极简**，一个文件就是全部内核，出问题能自己看懂。

## 功能（MVP）

- VLESS over WebSocket + TLS（Cloudflare 终止）
- UUID 鉴权，可选隐藏入口路径 `WS_PATH` 防扫描
- 内置订阅生成：访问 `/<你的UUID>` 得到 base64 订阅（v2rayNG / Shadowrocket / sing-box 等通用格式）
- 仅 TCP；UDP 在后续版本考虑（客户端请使用远程 DNS / DoH）

## 部署（手动，约 3 分钟）

1. 登录 Cloudflare 控制台 → Workers & Pages → 创建 Worker，随便起个名；
2. 把 `src/worker.js` 的全部内容粘贴进在线编辑器，保存并部署；
3. 给 Worker 加环境变量（设置 → 变量）：
   - `UUID`：必填，自己生成一个 UUID（可用任意在线工具或 `uuidgen`）；
   - `WS_PATH`：可选，如 `/my-secret-path`，客户端 path 要填同一个；
   - `PREFERRED_IPS`：可选，逗号分隔，如 `1.2.3.4,5.6.7.8`，填你测过好用的优选 IP；
   - `SUB_NAME`：可选，节点名前缀；
4. （推荐）给 Worker 绑定自己的域名：设置 → 域和路由 → 添加自定义域。没有域名用 `*.workers.dev` 也能跑，但国内直连体验一般；
5. 订阅地址就是 `https://<你的域名>/<UUID>`，导入客户端即可。

命令行部署也可以：仓库里有 `wrangler.toml.example`，复制成 `wrangler.toml` 填好后 `npx wrangler deploy`。注意这条路同样不需要把 Token 交给任何第三方程序，wrangler 登录走 Cloudflare 官方授权。

## 安全说明

- UUID 就是密码，泄露了就换一个（改环境变量即可，全网立即生效）；
- 订阅地址 `/<UUID>` 谁拿到谁能用，别外传；
- 本项目仅供个人自用与学习交流，请遵守当地法律法规和 Cloudflare 服务条款。

## 路线图

- [x] MVP：VLESS+WS、订阅、优选 IP 固定
- [ ] Trojan 支持
- [ ] 多 UUID（不同设备分开）
- [ ] UDP / DNS 转发评估
- [ ] 极简管理页（可选，坚决不做 Token 托管）

## 许可

MIT
