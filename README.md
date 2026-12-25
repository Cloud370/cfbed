# cfbed

极简、零数据库的 Cloudflare R2 个人图床、短链映射与 AI 友好的双运行时 CLI。

只依赖 **1 个 R2 Bucket + 1 个 Worker + Static Assets**——不用 D1、不用 KV、不用构建前端框架，尽量吃满 Cloudflare 免费额度，兼顾博客配图、GitHub PR 录屏（MP4 / WebM / GIF）、外链管控、短链分享，以及和朋友/团队一起轻协作。

## 为什么做它

- **零数据库**：路径本身就是分组（`blog/2026-12/cover.webp`、`pr/demo.mp4`、`u/alice/...`），配置、短链与协作者以独立小 JSON 存在 `_cfbed/` 前缀下，O(1) 读写、无写冲突。
- **自定义密码，改密无痛**：管理员登录密码 `ADMIN_TOKEN` 支持直接设成你顺手的个人密码；背后由 `setup` 自动生成独立的 `VAULT_KEY`（AES-256-GCM 加密与 HMAC 签名派生），日后随时更换管理员密码也不会作废已有协作者密钥或临时签名外链。
- **极简双角色协作（密钥用户 + GitHub OAuth 统一）**：
  - **管理员（`admin`）**：全站可见、不限空间与短链。
  - **协作者（`member`）**：无论是后台新建的密钥用户还是 GitHub 登录的开发者，统一使用 `cfbu_<id>.<secret>` 令牌，自动隔离在 `u/<username>/` 目录，受可配置的**单人空间软限额**（默认 500 MB）与**短链条数软上限**（默认 50 条）约束。
  - 管理员在后台随时可查看/复制、重置、禁用或删除协作者（支持一键顺带清空该用户目录）。
- **跨网络 CLI 登录 & AI Agent Skill**：
  - `cfbed login <url>` 采用 R2 阅后即焚一次性票据，**完全不依赖 `127.0.0.1` 回调**——本机、远程 SSH/VPS、Docker 容器和 AI 对话里都能一次登录永久复用。
  - 内置 `skills/cfbed/` 标准 Skill 包，支持 **`npx skills add <owner>/<repo>`** 一键安装，附带**零依赖 Node.js CLI**（优先）与 **Python 3 纯标准库 CLI**（兜底）。
- **媒体与安全细节一步到位**：
  - 完整支持 PNG / JPG / WebP / AVIF / GIF / SVG 与 MP4 / WebM（Worker 原生 `Range 206` 拖动播放 + 95 MiB 流式上传；CLI 可选 `--via r2` 直传最大 5 GiB）。
  - SVG / HTML 等非安全内联格式自动附带 `Content-Security-Policy: sandbox` 隔离，防止同域 XSS。
  - 静态管理页与 `/api.md` 通过 Workers Static Assets 直出，打开后台不消耗 Worker 请求额度。

## 快速部署（3 分钟上线）

### 1. 准备配置

```bash
git clone <your-repo-url> cfbed
cd cfbed
cp wrangler.jsonc.example wrangler.jsonc
npm install
```

按需编辑 `wrangler.jsonc` 中的 `bucket_name` 与可选自定义域名 `routes`（本机需先执行一次 `npx wrangler login`）。

### 2. 一键初始化并部署

```bash
# 方式 A：设置自定义个人管理员密码
npm run setup -- --password 'YourPassword123!'

# 方式 B：交互输入（或直接回车自动生成随机高熵密码）
npm run setup
```

`setup` 会自动完成：
1. 检查并创建 R2 Bucket；
2. 自动生成并持久化独立加密密钥 `VAULT_KEY`；
3. 通过临时 `--secrets-file` 下发凭据并部署 Worker（命令行不留明文）；
4. 以 `0600` 权限保存本地 `.env` 与 `~/.config/cfbed/config.json` 默认 Profile。

安装全局 `cfbed` 命令：

```bash
npm run build
npm link
```

## 可选：开启 GitHub OAuth 协作登录

如果希望朋友或开发者直接用 GitHub 账号登录并获得自己的 `u/<github-login>/` 目录：

1. 在 GitHub **Settings → Developer settings → OAuth Apps → New OAuth App** 创建应用：
   - **Homepage URL**：`https://<你的域名>`
   - **Authorization callback URL**：`https://<你的域名>/api/auth/github/callback`
2. 将得到的凭据写入本地 `.env`：
   ```env
   GITHUB_CLIENT_ID=Ov23li...
   GITHUB_CLIENT_SECRET=...
   # 可选：只允许指定 GitHub 用户名登录（逗号分隔，留空则不限制）
   GITHUB_ALLOWED_USERS=alice,bob
   ```
3. 运行 `npm run deploy` 即可生效。未配置时，登录页自动隐藏 GitHub 登录按钮，保持极简界面。

## 给 AI 助手装上 Skill（`npx skills`）

本仓库直接遵循标准 Skill 目录结构（`skills/cfbed/`），内置 **Node.js（优先）+ Python 3（兜底）** 两份零依赖便携脚本：

```bash
npx skills add <owner>/<repo>
```

也可以直接复制目录到本机 Skills 路径（例如 `~/.agents/skills/cfbed`）或运行 `npm run pack:skill` 打包带走。

AI 在首次使用时会自动执行 `whoami --json` 检查登录态：
- 本机已登录 → 直接上传/查图/建短链，不重复索要密码；
- 尚未登录 → 引导一次性 `cfbed login <你的域名>`（支持非阻塞 `--start`/`--complete` 跨网络网页确认或 `--token` 直填），登录一次后写入 `~/.config/cfbed/config.json`（`0600`）长期复用。

## 常用 CLI 命令

所有命令均支持 `--json` 与 `--help`（完整接口文档也可在部署后直接访问 `https://<你的域名>/api.md`）：

```bash
# 登录（支持跨网络浏览器/GitHub 授权，或直接填密码/协作者密钥）
cfbed login https://img.example.com
cfbed login https://img.example.com --token '<密码或密钥>'
cfbed whoami --json

# 上传单张或多张媒体（可选 --webp 本地压缩、--shorten 顺手建短链）
cfbed up ./cover.png -g blog --webp
cfbed up ./a.png ./b.png -g blog -f markdown
cfbed up ./demo.mp4 -g pr --shorten -f html

# 从 URL 或管道上传
cfbed up https://example.com/banner.png -g ai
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

# 统计与外链防盗链策略
cfbed stats
cfbed policy set --referers "blog.example.com,*.example.com" --allow-empty-referer true
cfbed policy set --member-quota-mb 500 --member-max-links 50

# 统一协作者管理（仅管理员）
cfbed user create "Alice" --username alice --quota 500
cfbed user list
cfbed user secret <userId>
cfbed user reset <userId>
cfbed user remove <userId> --purge-files
```

无 Node.js 环境时，直接将 `cfbed` 替换为 `python3 skills/cfbed/scripts/cfbed.py`，配置与 `--json` 输出结构完全一致。

如需 0 Worker 请求消耗上传超大文件（最高 5 GiB），可给 Profile 配置 R2 S3 密钥并加上 `--via r2`：

```bash
cfbed profile add r2fast --mode r2 \
  --account-id <ACCOUNT_ID> \
  --bucket cfbed-media \
  --r2-key <R2_ACCESS_KEY_ID> \
  --r2-secret <R2_SECRET_ACCESS_KEY> \
  --public-url https://img.example.com
cfbed up ./huge-demo.mp4 -p r2fast
```

## 本地开发与验证

```bash
# 启动本地开发 Worker（无需联网 R2）
npm run dev -- --var ADMIN_TOKEN:local-dev-pass

# 全套检查：TypeScript + CLI/Skill 构建 + Vitest 单元测试 + Python 语法检查 + Wrangler dry-run
npm run check

# 对已部署实例运行全链路验收（测试完毕自动清理临时数据）
npm run smoke
```

## License

[MIT](./LICENSE)
