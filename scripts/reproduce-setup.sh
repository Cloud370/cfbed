#!/usr/bin/env bash
# cfbed 可复现初始化、部署、CLI 安装与端到端验收脚本
# 用法：
#   ./scripts/reproduce-setup.sh                 # 默认 cloud 账号交互或沿用已有 .env
#   ./scripts/reproduce-setup.sh --account alt   # 部署 wrangler.jsonc 中 env.alt 账号
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

ACCOUNT="cloud"
SKIP_SMOKE="0"
while [[ $# -gt 0 ]]; do
  case "$1" in
    --account)
      ACCOUNT="$2"
      shift 2
      ;;
    --skip-smoke)
      SKIP_SMOKE="1"
      shift
      ;;
    *)
      echo "未知参数: $1" >&2
      exit 2
      ;;
  esac
done

echo "==> 1/5 安装依赖并构建 CLI"
npm install
npm run build

echo "==> 2/5 检查 Wrangler OAuth 登录状态（无需手动配置 CF API Token 权限）"
if [[ "$ACCOUNT" == "cloud" ]]; then
  if ! WRANGLER_HIDE_BANNER=true ./node_modules/.bin/wrangler whoami --json >/dev/null 2>&1; then
    echo "本机尚未登录 Cloudflare。无需手动创建 API Token，先运行以下任一命令完成浏览器 OAuth 授权：" >&2
    echo "  本机终端：npx wrangler login" >&2
    echo "  SSH / 容器：npx wrangler login --device" >&2
    echo "登录完成后重新运行 $0 即可继续。" >&2
    exit 3
  fi
fi

echo "==> 3/5 初始化并部署账号: ${ACCOUNT}（自动建 R2 桶、下发单密码 Secret、写入本地 0600 Profile）"
node dist/cli.js setup --account "$ACCOUNT"

echo "==> 4/5 全局链接 cfbed CLI 命令"
npm link

if [[ "$SKIP_SMOKE" != "1" ]]; then
  echo "==> 5/5 运行端到端功能验收并清理临时测试数据"
  node scripts/smoke-test.mjs --profile "$ACCOUNT"
fi

echo "✅ 全部完成！可执行 \`cfbed --help\` 或打开配置的域名使用。"
