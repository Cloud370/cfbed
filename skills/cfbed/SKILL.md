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

## 2. One-Time Login State Machine (Never Repeatedly Ask for Tokens)

Credentials live locally at `~/.config/cfbed/config.json` (`0600`) — never write secrets inside the skill folder or repository.

Follow this exact 3-step flow:

### Step A — Check existing login first
Always run:
```bash
$CFBED whoami --json
```
- If `ok: true`: the machine is already authenticated. **Proceed directly to the user's upload/link/list task without asking for any URL or token.**
- Only if `whoami` fails (`exitCode: 2` no profile, or `401` expired/invalid): proceed to Step B.

### Step B — Guide a one-time login (works locally, over SSH/VPS, and in containers)
Ask the user for their cfbed site URL (e.g. `https://img.example.com`) and pick whichever login path fits best:

- **Path 1 — Cross-network browser / GitHub one-click login (no `127.0.0.1` required)**
  1. Start a non-blocking login session:
     ```bash
     $CFBED login https://img.example.com --start --json
     ```
  2. Share `loginUrl` with the user. Ask them to open it in any browser, sign in (with password or GitHub), and click **确认授权终端**, then reply "done".
  3. Complete and persist the login locally:
     ```bash
     $CFBED login https://img.example.com --complete --code "<code_from_step1>" --secret "<secret_from_step1>" --json
     ```
     (If `status` is still `"pending"`, let the user know they haven't clicked confirm yet.)

- **Path 2 — Direct password or collaborator key (fastest if user already has one)**
  ```bash
  $CFBED login https://img.example.com --token "<password_or_cfbu_key>" --json
  ```

### Step C — Execute the task
Once `login` succeeds, `~/.config/cfbed/config.json` is saved as the default profile (`0600`) and every future conversation works immediately from Step A.

(For ephemeral CI/sandbox runs, `CFBED_URL` + `CFBED_TOKEN` env vars also work without writing a config file.)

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

- `--json` writes `{ "ok": true, ... }` to stdout, or `{ "ok": false, "error": "..." }` to stderr.
- Exit codes: `0` success, `2` invalid arguments/config, `3` network/auth/remote error.
- Collaborator accounts (`role: "member"`) are automatically isolated inside `u/<username>/` and subject to soft storage & short-link quotas; remind collaborators when relevant that links are public by default and admins can view/manage all files.
