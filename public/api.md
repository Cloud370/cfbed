# cfbed API 文档

服务地址使用读取本文件时的协议和主机名。本文档可直接 `GET /api.md` 读取，方便浏览器、脚本与 AI 查阅。

所有受保护的 `/api/*` 接口均使用 `Authorization: Bearer <TOKEN>` 鉴权。
系统采用极简双角色模型：
- **管理员（`admin`）**：使用自定义密码或随机密钥 `ADMIN_TOKEN`，拥有全站管理权限，无配额限制。
- **协作者（`member`）**：无论是管理员手动创建还是通过 GitHub OAuth 登录，均使用 `cfbu_<id>.<secret>` 令牌，数据自动隔离在 `u/<username>/` 目录下，受空间与短链软限额保护。

## 快速开始

```bash
BASE_URL='https://img.example.com'

# 上传图片到 blog 分组（支持 multipart/form-data 或原始二进制 body）
curl -fsS -X POST -H "Authorization: Bearer $TOKEN" \
  -F "file=@./cover.webp" -F "group=blog" \
  "$BASE_URL/api/upload"

# 创建外部短链
curl -fsS -X POST -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"target":"https://example.com/docs","slug":"docs","note":"参考文档"}' \
  "$BASE_URL/api/links"
```

## 健康检查、身份与登录

- `GET /api/health` — 公开健康检查，返回服务版本、账号名、是否已配置及 `githubOAuth` 状态。
- `GET /api/whoami` — 返回当前角色（`admin` / `member`）、名称、目录限制（`allowedPrefix`）、空间/短链限额、公网基址与短链前缀。
- `GET /api/auth/github/start` — 发起 GitHub OAuth 协作登录（可选 `?cli_code=<code>` 同步授权终端）。
- `GET /api/auth/github/callback` — GitHub OAuth 回调地址。
- `POST /api/auth/cli/start` — 发起跨网络终端登录（无需 `127.0.0.1`），返回 `{ code, secret, loginUrl, githubOAuth, expiresAt }`。
- `POST /api/auth/cli/approve` — 已登录用户在网页端显式点击确认后批准终端：`{ "code": "..." }`。
- `POST /api/auth/cli/poll` — 终端在请求体提交 `{ "code": "...", "secret": "..." }` 轮询授权状态，批准后原子认领并阅后即焚返回 `{ status: "approved", token, url, role, name }`。

## 媒体管理

### POST /api/upload

支持两种请求体：
1. `multipart/form-data`：字段 `file`（必填），可选 `group`、`prefix`、`key`、`filename`、`flat`（`1` 不按年月建目录）、`visibility`（`public` | `private`）、`shorten`（`1` 顺手生成短链）、`slug`。
2. 原始二进制体：`Content-Type: image/webp` / `video/mp4` 等，以上参数通过查询字符串或 `X-Filename` 请求头传递。

单文件通过 Worker 流式上传上限为 95 MiB（CLI 直连 R2 模式支持最大 5 GiB）。返回 `201 Created`：`{ "ok": true, "object": { key, group, size, etag, contentType, uploaded, visibility, effectiveVisibility, disabled, owner, url, previewUrl, markdown }, "shortUrl"?: "..." }`。

### GET /api/objects

按路径分组/前缀或关键词列举文件（按上传时间降序）。

| 参数 | 说明 |
| --- | --- |
| `group` | 按零数据库路径分组筛选，如 `blog`、`private`、`u/alice` 或 `default`（根目录） |
| `prefix` | 按精确路径前缀筛选 |
| `q` | 按 key、原文件名或上传者子串搜索 |
| `limit` | 每页数量，默认 `60`，最大 `200` |
| `page` | 页码（从 `1` 开始）；传入后优先启用全局按上传时间降序分页，额外返回 `page`、`limit`、`total`、`totalPages`、`hasPrev`、`hasNext`、`truncated`（超 20,000 对象截断时同时返回 `nextCursor` 供游标续读） |
| `summary` | 传 `1` 且处于无 `group` / `prefix` / `q` 筛选、未截断的 `page` 分页模式时，顺带返回轻量侧栏摘要 `summary`（含 `totalObjects`、`totalBytes`、`quotaBytes`、`usedPercent`、`usedGb`、`quotaGb`、`groups` 等，省去额外 `/api/stats` 扫桶） |
| `fresh` | 传 `1` 时跳过短暂列举缓存（用于 `page` 分页模式强制刷新） |
| `cursor` | 游标分页模式下的下一页游标（未传 `page` 时生效） |

### GET /api/objects/{key}

获取单个文件元信息。

### PATCH /api/objects/{key}

修改可见性、禁用状态或移动到其他路径分组（自动驱逐边缘缓存）。

```json
{
  "visibility": "private",
  "disabled": false,
  "moveToGroup": "blog"
}
```

也支持直接传 `"moveToKey": "blog/custom.webp"`。

### DELETE /api/objects/{key}

删除单个文件并驱逐边缘缓存。

### POST /api/objects/batch-delete

批量删除（最多 200 条）：`{ "keys": ["a.png", "blog/b.webp"] }`。

### POST /api/sign

为私有文件或任意对象生成带过期时间的 HMAC-SHA256 临时签名外链。

```json
{ "key": "private/doc.png", "ttl": "1h" }
```

## 短链映射

访问 `GET /s/{slug}` 自动跳转到外部网址（默认 `302`），或直接代理输出站内媒体（默认 `proxy`，可选 `redirect`）。

- `GET /api/links` — 列举短链（支持 `?q=` 搜索；协作者仅见自己创建的短链）。
- `POST /api/links` — 创建短链：`{ "target": "https://... 或 站内key", "slug"?: "自定义短码", "mode"?: "proxy"|"redirect", "statusCode"?: 302, "ttl"?: "7d", "note"?: "备注" }`。
- `GET /api/links/{slug}` — 查看单条短链详情。
- `PATCH /api/links/{slug}` — 更新目标、过期时间、备注或禁用状态（`disabled: true/false`）。
- `DELETE /api/links/{slug}` — 删除短链。

## 统计与分组概览

- `GET /api/stats`（加 `?fresh=1` 跳过 20 秒缓存）— 返回对象总数、短链总数、已用容量与占比、全部路径分组 `groups`、扩展名分布 `byExtension`；协作者仅统计本人目录及个人软限额；管理员配置 Cloudflare Analytics 令牌时附带当月 R2 A/B 类操作数。

## 外链策略与协作者管理（仅管理员）

- `GET /api/policy` / `PUT /api/policy` — 读取或更新站点策略：
  - `publicAccess`: 全局外链总开关
  - `allowedReferers`: Referer 域名白名单数组（支持 `example.com` 与 `*.example.com`，空数组表示不限制）
  - `allowEmptyReferer`: 是否允许空 Referer
  - `privatePrefixes`: 私有目录前缀列表（如 `["private/"]`）
  - `cacheMaxAge`: 公开文件缓存秒数
  - `defaultGroup`: 默认上传分组
  - `publicBaseUrl`: 自定义外链基址
  - `githubLoginEnabled`: 是否允许 GitHub OAuth 协作登录
  - `memberQuotaMb`: 协作者默认空间软限额（MB，`0` 表示不限制）
  - `memberMaxLinks`: 协作者默认短链软上限（`0` 关闭，`-1` 不限）
- `GET /api/users` — 列举全部协作者（含手动密钥用户与 GitHub 用户）及各自 `u/<username>/` 文件数与体积。
- `POST /api/users` — 创建手动密钥协作者：`{ "displayName": "Alice", "username"?: "alice", "quotaMb"?: 1024 }`，返回明文 `token` 与 `user`。
- `GET /api/users/{id}/secret` — 解密并查看协作者密钥（依赖独立 `VAULT_KEY`）。
- `POST /api/users/{id}/rotate` — 重置协作者密钥，旧令牌立即失效。
- `PATCH /api/users/{id}` — 启用/禁用协作者、修改展示名或单人空间限额（`quotaMb: null` 恢复继承默认）。
- `DELETE /api/users/{id}` — 删除协作者（加 `?purgeFiles=1` 同时清理其 `u/<username>/` 下全部文件）。

## 错误格式

统一返回 `{ "ok": false, "error": "说明", "code"?: "..." }`，常见状态码：`400` 参数无效、`401` 凭据无效、`403` 权限不足或防盗链拦截、`404` 不存在、`409` 冲突、`410` 已过期、`413` 超出单文件或空间限额、`429` 达到短链软上限、`503` 服务未配置。
