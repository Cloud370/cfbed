# AGENTS.md — AI Deployment & Usage Guide for cfbed

This repository ships both the `cfbed` Cloudflare Worker + R2 backend and its dual-runtime CLI / Agent Skill. Follow these decoupled conventions when helping a user deploy or use `cfbed`.

## 1. Deploying `cfbed` (Zero Manual CF Token Permissions, Decoupled Steps)

**Never ask the user to manually create a Cloudflare API Token or click through dashboard permissions.**
Wrangler OAuth (`npx wrangler login`) already covers R2 bucket creation, Worker deployment, secret uploads, and custom domain routes. (`CLOUDFLARE_API_TOKEN` in `.env` is strictly optional for monthly R2 analytics op counts only.)

Follow this non-blocking, decoupled flow:

1. **Prepare `wrangler.jsonc`** (if missing):
   ```bash
   cp wrangler.jsonc.example wrangler.jsonc
   ```
   Optionally adjust `bucket_name` and `routes` (custom domain hosted on the same Cloudflare account).
2. **Run setup directly** (non-blocking; do not spawn an interactive login inside `setup`):
   ```bash
   npm install
   # Pass the user's chosen admin password, or omit --password to auto-generate one:
   npm run setup -- --password '<admin-password>' --json
   ```
   (Use `npm run setup -- --check --json` if you want a read-only readiness check first.)
3. **Handle structured failures cleanly (decoupled)**:
   - `code: "CF_LOGIN_REQUIRED"` — Hand the user the OAuth login command and stop to let them authorize independently (never ask for a manual API token):
     - Local machine: `npx wrangler login`
     - Remote SSH / VPS / container (no localhost browser callback): `npx wrangler login --device`
     - Named extra Cloudflare account: `npx wrangler auth create <account>`
     Once the user confirms they finished browser login, re-run `npm run setup -- ... --json`.
   - `code: "ACCOUNT_ID_REQUIRED"` — The Cloudflare login spans multiple accounts. Show the returned `accounts` list, ask which one to use, add `"account_id"` to `wrangler.jsonc`, and re-run `npm run setup`.
   - `code: "CONFIG_MISSING"` — Copy `wrangler.jsonc.example` to `wrangler.jsonc` first.
4. **Optional GitHub OAuth**: Only if the user asks for GitHub collaborator login, have them create a GitHub OAuth App (`https://<domain>/api/auth/github/callback`), write `GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET` into local `.env` (`0600`), and run `npm run deploy`.

## 2. Everyday CLI Usage (Optimistic Execution)

- Run target commands (`cfbed up`, `cfbed ls`, `cfbed link`, `cfbed sign`, etc.) directly with `--json`. **Do not run `cfbed whoami` before every command.**
- Only enter the decoupled `cfbed login <url> --start --json` -> user approval -> `--complete` (or `--token`) flow if the command returns `code: "AUTH_REQUIRED"` or `code: "UNAUTHORIZED"`, then immediately retry the original command.

## 3. Repository Rules

- Run `npm run check` before committing or deploying (TypeScript, CLI + Skill builds, Vitest suite, Python syntax check, Wrangler dry-run).
- Never commit `.env`, `.env.*`, `wrangler.jsonc`, or personal domains / account IDs / secrets.
