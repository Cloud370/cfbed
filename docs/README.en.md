<div align="center">

<img src="../public/favicon.svg" width="64" height="64" alt="cfbed logo" />

<h1>cfbed</h1>

<p><strong>Zero-database Cloudflare R2 media host, short-link mapper, and dual-runtime AI CLI.</strong><br />One R2 bucket and one Worker — no D1, no KV — built for blogs, PR screen recordings, light collaboration, and AI-assisted uploads.</p>

<p>
  <a href="../README.md">简体中文</a> ·
  <strong>English</strong>
</p>

<p>
  <a href="../LICENSE"><img src="https://img.shields.io/badge/License-MIT-1a1a18?style=flat-square" alt="MIT License" /></a>
  <img src="https://img.shields.io/badge/Cloudflare-Workers_%2B_R2-d4542a?style=flat-square&logo=cloudflare&logoColor=white" alt="Cloudflare Workers and R2" />
  <img src="https://img.shields.io/badge/Database-Zero_(Pure_R2)-2f7a4d?style=flat-square" alt="Zero Database" />
  <img src="https://img.shields.io/badge/CLI-Node.js_%2B_Python_3-3474e2?style=flat-square" alt="Dual Runtime CLI" />
  <img src="https://img.shields.io/badge/Agent_Skill-npx_skills-63636d?style=flat-square" alt="Agent Skill" />
</p>

<br />

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../.github/readme/hero-dark.webp" />
  <source media="(prefers-color-scheme: light)" srcset="../.github/readme/hero-light.webp" />
  <img src="../.github/readme/hero-light.webp" width="100%" alt="cfbed gallery workspace" />
</picture>

<sub>Adapts automatically to GitHub's light and dark theme · Zero-build static UI served directly via Cloudflare Static Assets (0 Worker requests).</sub>

</div>

---

## Highlights

<table>
  <tr>
    <td width="50%" valign="top">
      <strong>Zero database, paths are groups</strong><br />
      No D1 and no KV. Top-level object prefixes double as groups (<code>blog/</code>, <code>pr/</code>, <code>private/</code>, <code>u/alice/</code>), while policy, short links, and collaborators live as small O(1) JSON objects under <code>_cfbed/</code>.
    </td>
    <td width="50%" valign="top">
      <strong>Custom admin password + separate VAULT_KEY</strong><br />
      Set <code>ADMIN_TOKEN</code> to any personal password you like. <code>setup</code> generates an independent <code>VAULT_KEY</code> for AES-256-GCM secret encryption and HMAC signing, so changing your admin password never breaks collaborator keys or signed URLs.
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <strong>Unified collaborators &amp; GitHub OAuth</strong><br />
      Manually issued secret users and GitHub OAuth users share one <code>cfbu_</code> token model isolated under <code>u/&lt;name&gt;/</code>, with generous default soft quotas (<strong>1 GB</strong> storage, <strong>500</strong> short links; admins unlimited).
    </td>
    <td width="50%" valign="top">
      <strong>Cross-network CLI login + dual-runtime Skill</strong><br />
      <code>cfbed login &lt;url&gt;</code> uses burn-on-read R2 tickets with zero <code>127.0.0.1</code> callback dependency — works locally, over SSH/VPS, and in containers. Installable via <code>npx skills add Cloud370/cfbed</code> (Node.js primary + Python 3 stdlib fallback).
    </td>
  </tr>
</table>

### Closer Look

<table>
  <tr>
    <td width="50%" align="center">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="../.github/readme/detail-dark.webp" />
        <source media="(prefers-color-scheme: light)" srcset="../.github/readme/detail-light.webp" />
        <img src="../.github/readme/detail-light.webp" width="100%" alt="Media detail modal with share tools" />
      </picture>
      <br />
      <sub><strong>Media Detail &amp; Share Tools</strong> · Quick copy, segmented TTL signed links, proxy short links &amp; access controls</sub>
    </td>
    <td width="50%" align="center">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="../.github/readme/collab-dark.webp" />
        <source media="(prefers-color-scheme: light)" srcset="../.github/readme/collab-light.webp" />
        <img src="../.github/readme/collab-light.webp" width="100%" alt="Unified collaborators and soft quota settings" />
      </picture>
      <br />
      <sub><strong>Unified Collaborators</strong> · GitHub &amp; secret members, per-user usage, decrypt/rotate secret &amp; 1 GB default soft quota</sub>
    </td>
  </tr>
</table>

---

## Quick Start

Requires **Node.js 22+** and a Cloudflare account (the free tier includes 10 GB R2 storage and 10M Class B reads/month).

> [!TIP]
> **No manual Cloudflare API Token or permission checklist required.**
> A single OAuth sign-in via `npx wrangler login` (or `npx wrangler login --device` over SSH/VPS/containers) covers R2 bucket creation, secrets upload, Worker deployment, and custom domains. Both humans and AI agents can also run `npm run setup -- --json` directly — if Cloudflare auth is missing, it fails fast with a decoupled `CF_LOGIN_REQUIRED` prompt instead of blocking or asking for manual API tokens.

```bash
git clone https://github.com/Cloud370/cfbed.git
cd cfbed
cp wrangler.jsonc.example wrangler.jsonc
npm install

# One-time Cloudflare OAuth login (use `--device` over SSH/containers)
npx wrangler login

# Deploy with your own custom admin password (or omit --password to auto-generate)
npm run setup -- --password 'YourPassword123!'

# Optional: link the global `cfbed` CLI
npm run build && npm link
```

### Optional: GitHub OAuth Collaboration

Create a GitHub [OAuth App](https://github.com/settings/applications/new) with:
- **Homepage URL**: `https://<your-domain>`
- **Authorization callback URL**: `https://<your-domain>/api/auth/github/callback`

Add `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` (and optional comma-separated `GITHUB_ALLOWED_USERS`) to local `.env`, then run `npm run deploy`.

---

## Agent Skill & CLI

Install the dual-runtime Skill (zero-dependency Node.js CLI + Python 3 stdlib fallback). Agents run target commands directly without an extra pre-flight `whoami` call, and only trigger the decoupled one-time login flow on `AUTH_REQUIRED` / `UNAUTHORIZED` errors:

```bash
npx skills add Cloud370/cfbed
```

Common commands (all support `--json` and `--help`; full HTTP API docs are served at `/api.md`):

```bash
cfbed login https://img.example.com
cfbed whoami --json
cfbed up ./cover.png -g blog --webp
cfbed up ./demo.mp4 -g pr --shorten -f html
cfbed link create https://example.com/docs --slug docs
cfbed sign private/doc.png --ttl 2h
cfbed stats
cfbed user create "Alice" --username alice --quota 1024
```

## Verification

```bash
npm run check   # TypeScript + CLI/Skill build + 23 unit/integration tests + Python syntax + Wrangler dry-run
npm run smoke   # Live end-to-end smoke test (auto-cleans test artifacts)
```

## License

Released under the [MIT License](../LICENSE).
