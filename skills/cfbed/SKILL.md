---
name: cfbed
description: Upload images, GIFs, and MP4/WebM demo videos to a personal cfbed (Cloudflare R2) media host, manage path groups, short links, and collaborators via a zero-dependency Node.js / Python CLI.
---

# cfbed

Use the bundled zero-dependency CLI to upload media (images, GIFs, MP4/WebM PR demos), organize files by path groups, generate expiring signed URLs, create `/s/<slug>` short links, and check quota.

## 1. Choose the Runtime (Node.js First, Python 3 Fallback)

Pick the first available command and reuse it consistently (`CFBED`):

1. Global binary (if installed): `cfbed`
2. Bundled Node.js CLI (recommended — zero `node_modules`, supports optional `--webp` and `--via r2`): `node scripts/cfbed.mjs`
3. Bundled Python 3 fallback (pure stdlib, zero `pip` deps): `python3 scripts/cfbed.py`

Always prefer `--json` for structured machine-readable output.

## 2. Optimistic Execution & Lazy One-Time Login

Credentials live locally at `~/.config/cfbed/config.json` (`0600`) — never write secrets inside the skill folder or repository. (For ephemeral CI/sandbox runs, `CFBED_URL` + `CFBED_TOKEN` env vars also work without writing a config file.)

### Default — Run the target command directly
**Do NOT run `whoami` before every task.** Execute the user's requested command right away (e.g. `$CFBED up ./shot.png -g blog --json`, `$CFBED ls --json`, `$CFBED link create ...`). When the machine is already authenticated, the task finishes in a single call with zero extra round-trips.

Only call `$CFBED whoami --json` when the user explicitly asks which site/account/role they are logged in as, or when diagnosing connection issues.

### On Auth Failure Only — Decoupled One-Time Login, Then Retry
Only if the target command fails with `code: "AUTH_REQUIRED"` (no local profile), `code: "UNAUTHORIZED"` / HTTP `401` (expired or invalid token), or a "Not logged in" error:

Ask the user for their cfbed site URL (e.g. `https://img.example.com`) and pick whichever login path fits best:

- **Path 1 — Decoupled browser / GitHub one-click login (non-blocking; works locally, over SSH/VPS, and in containers)**
  1. Start a login ticket without blocking:
     ```bash
     $CFBED login https://img.example.com --start --json
     ```
  2. Send `loginUrl` to the user. Ask them to open it in any browser, sign in (with password or GitHub), click **确认授权终端**, and reply "done".
  3. Complete and save the login locally:
     ```bash
     $CFBED login https://img.example.com --complete --code "<code_from_step1>" --secret "<secret_from_step1>" --json
     ```
     (If `status` is still `"pending"`, let the user know they haven't clicked confirm yet.)

- **Path 2 — Direct password or collaborator key (fastest if the user already has one)**
  ```bash
  $CFBED login https://img.example.com --token "<password_or_cfbu_key>" --json
  ```

Once `login` succeeds, `~/.config/cfbed/config.json` is saved as the default profile (`0600`). **Immediately retry the user's original command**, and every future task will succeed directly without prompting again.

## 3. Common Commands

```bash
# Upload one or multiple files (supports PNG/JPG/WebP/GIF/SVG/MP4/WebM)
$CFBED up ./shot.png -g blog --json
$CFBED up ./a.png ./b.png -g blog -f markdown

# Local WebP compression before upload (Node.js CLI + optional sharp; auto-skips GIF/SVG/video)
$CFBED up ./shot.png -g blog --webp --json

# Upload PR demo video / GIF and get ready-to-paste markup or short link
$CFBED up ./demo.mp4 -g pr --shorten --json
$CFBED up ./demo.mp4 -g pr -f html          # <video src="..." controls playsinline></video>
$CFBED up ./demo.gif -g pr -f markdown      # ![...](...)

# Upload from remote URL or stdin
$CFBED up https://example.com/banner.png -g ai --json
cat shot.png | $CFBED up - --ext png -g ai --json

# List, search, move group, or delete
$CFBED ls -g blog --json
$CFBED ls --search banner --json
$CFBED mv blog/2026-12/shot-abc123.webp --group archive --json
$CFBED rm blog/2026-12/shot-abc123.webp --json

# Visibility control & expiring signed links
$CFBED access private/2026-12/doc.png --private --json
$CFBED access blog/2026-12/shot-abc123.webp --disable --json
$CFBED sign private/2026-12/doc.png --ttl 2h --json

# Short links (external URLs redirect 302; hosted media defaults to proxy)
$CFBED link create https://example.com/docs --slug docs --note "docs" --json
$CFBED link create pr/2026-12/demo-xyz.mp4 --slug demo --json
$CFBED link list --json

# Quota & path-group breakdown
$CFBED stats --json

# Collaborator management (admin role only)
$CFBED user list --json
$CFBED user create "Alice" --username alice --quota 1024 --json
$CFBED user secret <userId> --json
$CFBED user reset <userId> --json
$CFBED user remove <userId> --purge-files --json
```

## Notes for Agents

- `--json` writes `{ "ok": true, ... }` to stdout, or `{ "ok": false, "error": "...", "exitCode": 2|3, "code"?: "AUTH_REQUIRED"|"UNAUTHORIZED"|... }` to stderr.
- Exit codes: `0` success, `2` invalid arguments/config (`code: "AUTH_REQUIRED"` when not logged in), `3` network/auth/remote error (`code: "UNAUTHORIZED"` on HTTP `401`).
- Collaborator accounts (`role: "member"`) are automatically isolated inside `u/<username>/` and subject to soft storage & short-link quotas (default 1 GB / 500 links); remind collaborators when relevant that links are public by default and admins can view/manage all files.
