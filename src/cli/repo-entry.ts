import { getBool, getString, printJson, runMainEntry } from './index.js';
import { runDeployCommand, runSetupCommand } from './setup.js';

runMainEntry({
  extraHelpLines: '  setup / deploy            基于本地 Wrangler OAuth 一键初始化与部署（支持自定义个人密码）',
  extraCommandHelp: {
    setup: `用法: cfbed setup [--account cloud] [--password <pass>] [--public-url https://...] [--check] [--skip-deploy] [--json]

复用本机已登录的 Wrangler OAuth（无需手动配置 CF API Token 权限；未登录时直接退出并给出 npx wrangler login / --device 指引，不阻塞终端）：
自动建 R2 桶、自动管理独立加密密钥 VAULT_KEY、部署 Worker，并写入本地 0600 凭据与 CLI Profile。
支持 --check 只读预检环境就绪状态，支持 --password（或 --token）设置自定义个人登录密码；非交互模式未提供密码时自动生成随机密码。`,
    deploy: `用法: cfbed deploy [--account cloud] [--json]

读取本地 .env（或 .env.<account>）凭据重新部署 Worker。`,
  },
  extraCommands: {
    async setup(_args, flags, asJson) {
      const res = await runSetupCommand({
        account: getString(flags, 'account') || 'cloud',
        token: getString(flags, 'password', 'token'),
        publicUrl: getString(flags, 'public-url'),
        skipDeploy: getBool(flags, 'skip-deploy'),
        checkOnly: getBool(flags, 'check'),
        json: asJson,
      });
      if (asJson) {
        printJson(res);
      } else if (res.checkOnly) {
        console.log(`部署环境就绪 (${res.account}):`);
        console.log(`  Worker: ${res.worker}`);
        console.log(`  存储桶: ${res.bucket}`);
        console.log(`  认证:   ${res.authType || 'Wrangler OAuth'}`);
        console.log(`  域名:   ${res.customDomainUrl || '(默认 workers.dev)'}`);
      } else {
        console.log(`初始化完成 (${res.account}):`);
        console.log(`  地址:   ${res.endpoint}`);
        console.log(`  存储桶: ${res.bucket}${res.createdBucket ? ' (已自动创建)' : ''}`);
        console.log(`  配置:   ${res.envFile} (0600) + 本地 CLI profile "${res.profileSaved}"`);
        if (res.generatedVaultKey) {
          console.log('  密钥库: 已自动生成独立 VAULT_KEY 并写入本地 0600 文件（后续可随时更换登录密码）');
        }
        if (res.generatedToken && res.adminToken) {
          console.log(`  密码:   ${res.adminToken}`);
          console.log('  (请妥善保存该登录密码，网页端与 CLI 共用此密码)');
        }
      }
    },
    async deploy(_args, flags, asJson) {
      const res = await runDeployCommand({ account: getString(flags, 'account') || 'cloud' });
      if (asJson) printJson(res);
      else console.log(`部署完成 (${res.account}): ${res.endpoint}`);
    },
  },
});
