<div align="center">

<img src="./public/favicon.svg" width="64" height="64" alt="cfbed logo" />

<h1>cfbed</h1>

<p><strong>零数据库的 Cloudflare R2 个人图床、短链映射与双运行时 AI CLI。</strong><br />只需 1 个 R2 存储桶与 1 个 Worker，无需 D1/KV，优雅兼顾日常博客、PR 录屏、多人轻协作与 AI 助手自动上传。</p>

<p>
  <strong>简体中文</strong> ·
  <a href="./docs/README.en.md">English</a>
</p>

<p>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-1a1a18?style=flat-square" alt="MIT License" /></a>
  <img src="https://img.shields.io/badge/Cloudflare-Workers_%2B_R2-d4542a?style=flat-square&logo=cloudflare&logoColor=white" alt="Cloudflare Workers and R2" />
  <img src="https://img.shields.io/badge/Database-Zero_(Pure_R2)-2f7a4d?style=flat-square" alt="Zero Database" />
  <img src="https://img.shields.io/badge/CLI-Node.js_%2B_Python_3-3474e2?style=flat-square" alt="Dual Runtime CLI" />
  <img src="https://img.shields.io/badge/Agent_Skill-npx_skills-63636d?style=flat-square" alt="Agent Skill" />
</p>

<p>
  <a href="#核心亮点">核心亮点</a> ·
  <a href="#界面预览">界面预览</a> ·
  <a href="#快速部署">快速部署</a> ·
  <a href="#agent-skill与双运行时-cli">Agent Skill</a> ·
  <a href="#常用-cli-命令">CLI 命令</a> ·
  <a href="#架构设计">架构设计</a>
</p>

<br />

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./.github/readme/hero-dark.webp" />
  <source media="(prefers-color-scheme: light)" srcset="./.github/readme/hero-light.webp" />
  <img src="./.github/readme/hero-light.webp" width="100%" alt="cfbed 图库管理界面预览" />
</picture>

<sub>自动适配 GitHub 浅色 / 深色主题 · 零构建原生前端，经 Cloudflare Static Assets 免费直出（打开后台 0 Worker 消耗）。</sub>

</div>

---

## 核心亮点

很多自建图床要么重度依赖数据库和容器，要么只给个裸接口不好管理。`cfbed` 把整套能力压进 **单 Worker + 纯 R2 对象存储** 里，既轻巧又顺手：

<table>
  <tr>
    <td width="50%" valign="top">
      <strong>零数据库，路径即分组</strong><br />
      不用 D1，也不用 KV。对象路径第一级就是分组（如 <code>blog/</code>、<code>pr/</code>、<code>private/</code>、<code>u/alice/</code>），策略、短链与协作者以独立小 JSON 存在 <code>_cfbed/</code> 下，O(1) 读写、无写冲突。
    </td>
    <td width="50%" valign="top">
      <strong>自定义个人密码 + 独立 VAULT_KEY</strong><br />
      管理员登录密码 <code>ADMIN_TOKEN</code> 可以设成顺手的个人密码；<code>setup</code> 会自动生成独立的 <code>VAULT_KEY</code>（AES-256-GCM 加密与签名派生），日后随时改密码也不会作废协作者密钥或历史签名外链。
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <strong>统一协作者与 GitHub OAuth</strong><br />
      手工创建的密钥用户与 GitHub OAuth 登录用户共用同一套 <code>cfbu_</code> 令牌与 <code>u/&lt;name&gt;/</code> 目录隔离，默认单人 <strong>1 GB</strong> 空间软限额与 <strong>500 条</strong>短链上限（管理员不限），后台随时可查看、复制、重置或一键清文件删除。
    </td>
    <td width="50%" valign="top">
      <strong>跨网络 CLI 登录 + 双运行时 Agent Skill</strong><br />
      <code>cfbed login &lt;url&gt;</code> 基于 R2 阅后即焚票据，不依赖 <code>127.0.0.1</code> 回调，本机、SSH/VPS 与容器均可一次登录长期复用；通过 <code>npx skills add</code> 即可为 AI 助手装上零依赖 Node.js（优先）+ Python 3（兜底）CLI。
    </td>
  </tr>
</table>

---

## 界面预览

<table>
  <tr>
    <td width="50%" align="center">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="./.github/readme/detail-dark.webp" />
        <source media="(prefers-color-scheme: light)" srcset="./.github/readme/detail-light.webp" />
        <img src="./.github/readme/detail-light.webp" width="100%" alt="媒体详情面板与临时签名短链工具" />
      </picture>
      <br />
      <sub><strong>媒体详情与外链工具</strong> · 快捷复制、分段时长临时签名、代理短链与权限管控分区清晰</sub>
    </td>
    <td width="50%" align="center">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="./.github/readme/collab-dark.webp" />
        <source media="(prefers-color-scheme: light)" srcset="./.github/readme/collab-light.webp" />
        <img src="./.github/readme/collab-light.webp" width="100%" alt="统一协作者与软配额管理面板" />
      </picture>
      <br />
      <sub><strong>统一协作者管理</strong> · GitHub 与密钥用户统一视图、目录用量、查看/重置密钥与 1 GB 默认软限额</sub>
    </td>
  </tr>
</table>

<details>
<summary><strong>查看更多预览：短链映射与自定义下拉组件</strong></summary>
<br />
<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./.github/readme/links-dark.webp" />
    <source media="(prefers-color-scheme: light)" srcset="./.github/readme/links-light.webp" />
    <img src="./.github/readme/links-light.webp" width="90%" alt="短链映射与自定义有效期下拉菜单" />
  </picture>
  <br />
  <sub>外部网址默认 <code>302</code> 跳转，站内图片/视频默认 <code>proxy</code> 直出，支持自定义短码、到期时间与实时启停开关。</sub>
</p>
</details>

---

## 快速部署

需要 **Node.js 22+** 与一个 Cloudflare 账号（免费层即含 10 GB R2 存储与每月千万级读操作）。

> [!TIP]
> **无需去 Cloudflare 后台手动创建 API Token 或勾选一堆权限！**
> 只需要用 `npx wrangler login` 在浏览器点一下 OAuth 授权，就能完成自动建 R2 桶、下发 Secret、部署 Worker 与绑定自定义域名（SSH / VPS / 容器等无浏览器环境改用 `npx wrangler login --device`，完全免 `localhost` 回调）。
> 如果让 AI 助手帮你部署，步骤也是完全解耦的：直接运行 `npm run setup -- --json`，未登录时会立刻返回结构化指引交由你单独授权，绝不卡死终端，也不会催你手配 API Token。

### 1. 克隆并准备配置

```bash
git clone https://github.com/Cloud370/cfbed.git
cd cfbed
cp wrangler.jsonc.example wrangler.jsonc
npm install
```

按需修改 `wrangler.jsonc` 中的 `bucket_name` 与可选自定义域名 `routes`（单 Cloudflare 账号连 `account_id` 都可以不填）。

### 2. 一键授权 Cloudflare 并部署

```bash
# 仅首次需要：浏览器一键 OAuth 授权（SSH / 容器环境用 `npx wrangler login --device`）
npx wrangler login

# 方式 A：使用自定义个人管理员密码
npm run setup -- --password 'YourPassword123!'

# 方式 B：交互输入（直接回车自动生成高熵随机密码；非交互/AI 模式可直接加 --json）
npm run setup
```

`setup` 会自动检测登录状态、建好 R2 Bucket、生成独立 `VAULT_KEY`、通过临时 `--secrets-file` 下发凭据并部署 Worker，同时以 `0600` 权限写入本地 `.env` 与 `~/.config/cfbed/config.json`。`.env` 中的 `CLOUDFLARE_API_TOKEN` 纯属可选项（仅用于统计面板拉取本月 R2 读写次数），留空完全不影响部署与日常使用。

如需全局使用 `cfbed` 命令：

```bash
npm run build
npm link
```

### 可选：开启 GitHub OAuth 协作登录

1. 在 GitHub [New OAuth App](https://github.com/settings/applications/new) 新建应用：
   - **Homepage URL**：`https://<你的域名>`
   - **Authorization callback URL**：`https://<你的域名>/api/auth/github/callback`
2. 将凭据追加到本地 `.env` 后运行 `npm run deploy`：
   ```env
   GITHUB_CLIENT_ID=Ov23li...
   GITHUB_CLIENT_SECRET=...
   # 可选：逗号分隔的 GitHub 用户名白名单；留空则允许任意 GitHub 账号按默认软限额协作
   GITHUB_ALLOWED_USERS=
   ```

未配置时，登录页自动隐藏 GitHub 按钮，保持纯密码极简界面。

---

## Agent Skill 与双运行时 CLI

仓库内置标准 Agent Skill（[`skills/cfbed/`](./skills/cfbed/)），支持直接通过 `npx skills` 安装到你的 AI 编码助手：

```bash
npx skills add Cloud370/cfbed
```

内置两份**零外部依赖**的单文件便携脚本，共用 `~/.config/cfbed/config.json`（`0600`）与一致的 `--json` 协议：

| 运行时 | 脚本路径 | 依赖 | 特点 |
| :--- | :--- | :--- | :--- |
| **Node.js（优先）** | [`skills/cfbed/scripts/cfbed.mjs`](./skills/cfbed/scripts/cfbed.mjs) | 零 `node_modules`（可选 `sharp`） | 完整功能，支持本地 `--webp`/`--avif` 压缩与 `--via r2` 5 GiB 直传 |
| **Python 3（兜底）** | [`skills/cfbed/scripts/cfbed.py`](./skills/cfbed/scripts/cfbed.py) | 零 `pip`（纯标准库） | 适用于无 Node.js 的服务器、容器或 AI 沙盒环境 |

AI 助手采用「**乐观直行 + 遇错再登录**」策略：日常直接执行上传、短链等目标命令（无需每次多跑一次 `whoami`），仅在返回 `AUTH_REQUIRED` / `UNAUTHORIZED` 鉴权异常时才触发一次解耦登录并在完成后自动重试。

---

## 常用 CLI 命令

所有命令均支持 `--json` 与 `--help`，部署后也可直接访问 `https://<你的域名>/api.md` 查阅完整 HTTP 接口文档：

```bash
# 跨网络一键登录（支持网页/GitHub 确认、AI 非阻塞 --start/--complete 或 --token 直填）
cfbed login https://img.example.com
cfbed login https://img.example.com --token '<密码或协作者密钥>'
cfbed whoami --json

# 上传单张或多张媒体（PNG/JPG/WebP/GIF/SVG/MP4/WebM，支持 URL 与标准输入）
cfbed up ./cover.png -g blog --webp
cfbed up ./a.png ./b.png -g blog -f markdown
cfbed up ./demo.mp4 -g pr --shorten -f html
cat shot.png | cfbed up - --ext png -g ai -f markdown

# 浏览、移动分组、外链控制与临时签名
cfbed ls -g blog
cfbed mv blog/2026-12/cover-abc123.webp --group archive
cfbed access private/doc.png --private
cfbed sign private/doc.png --ttl 2h

# 短链映射（外链默认 302 跳转，站内媒体默认代理直出）
cfbed link create https://example.com/docs --slug docs --note "文档"
cfbed link create pr/2026-12/demo-xyz.mp4 --slug demo
cfbed link list

# 容量统计与外链/配额策略
cfbed stats
cfbed policy set --referers "blog.example.com,*.example.com" --allow-empty-referer true
cfbed policy set --member-quota-mb 1024 --member-max-links 500

# 统一协作者管理（仅管理员）
cfbed user create "Alice" --username alice --quota 1024
cfbed user list
cfbed user secret <userId>
cfbed user reset <userId>
cfbed user remove <userId> --purge-files
```

> [!TIP]
> 上传超过 95 MiB 的超大视频或批量迁移时，可给 Profile 补充 R2 S3 密钥并使用 `--via r2` 走纯客户端 AWS SigV4 直连 R2（0 Worker 请求消耗，最高支持 5 GiB）。

---

## 架构设计

```mermaid
flowchart LR
  Browser["Web 面板 (零构建 Static Assets)\n0 Worker 请求消耗"] -->|Bearer / OAuth| Worker["单 Cloudflare Worker\n鉴权 · 防盗链 · Range 206 · SVG 沙盒 · 短链"]
  CLI["双运行时 CLI / Agent Skill\nNode.js (cfbed.mjs) · Python 3 (cfbed.py)"] -->|HTTPS API| Worker
  CLI -.->|"可选 --via r2 (SigV4 直传)"| R2
  Worker --> R2["单一 Cloudflare R2 Bucket\n媒体文件 · _cfbed/policy · links · users · cli-auth"]
```

- **强一致外链管控**：公开文件返回缓存前先经 R2 `HEAD` 核验 `disabled` / `visibility` / `ETag`，转私有、禁用或删除在全球节点即时生效。
- **媒体安全细节**：MP4 / WebM 原生支持 `Range 206` 分段拖动与 95 MiB 流式透传；SVG 等可执行脚本类型自动附带 `Content-Security-Policy: sandbox` 防止同域 XSS。
- **原子并发安全**：CLI 一次性授权票据与协作者目录认领均基于 R2 ETag 条件写入（CAS），杜绝并发重放与同名继承前任文件。

---

## 本地开发与验证

```bash
# 本地启动开发 Worker
npm run dev -- --var ADMIN_TOKEN:local-dev-pass

# 全套质量检查：TypeScript + CLI/Skill 构建 + 23 项单元/集成测试 + Python 语法 + Wrangler dry-run
npm run check

# 对已部署实例执行全链路功能验收（自动清理测试数据）
npm run smoke
```

## License

基于 [MIT License](./LICENSE) 开源。
