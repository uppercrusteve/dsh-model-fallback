[![CI](https://github.com/uppercrusteve/dsh-model-fallback/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/uppercrusteve/dsh-model-fallback/actions/workflows/ci.yml)

# 模型回退（dsh-model-fallback）

按默认配置，平时使用主模型 **DeepSeek-V4.1-Flash-1214**；流量高峰期该模型报错时，
自动回退到备用模型 **Qwen4-35B-A3B**，避免回合因此失败。主/备模型 id 都可以在配置中修改；默认值只有在与你的供应商提供的模型 id 一致时才会命中。

## 工作原理

插件挂在 DSH 的 `llm/stream` 瀑布上，观察每一次流式模型调用：

| 情况 | 行为 |
| --- | --- |
| 主模型正常 | 原样放行，不做任何事 |
| 主模型在**尚未产出任何内容**前失败，且错误属于限流/过载/服务端类（429、5xx、408、425、无状态的传输错误） | 同一请求自动改用备用模型重发，错误不会上浮 |
| 客户端配置错误（400/401/403/404 等） | 原样透传，不回退 |
| 用户取消（aborted） | 原样透传，不回退 |
| 已开始产出内容后才出错 | 原样透传，不回退（避免重复内容） |
| 回退后再次出错 | 错误原样显示，不再级联 |

回退发生时写一条 warn 日志，并累计计数；回退后消息的模型元数据会显示
实际应答的备用模型，界面上可以直接看出发生过回退。

## 配置

在插件行（**Plugins → 模型回退**）的 config 中修改：

```yaml
enabled: true            # 总开关（/modelfallback on|off 可临时切换）
primary:
  model: DeepSeek-V4.1-Flash-1214   # 必填：主模型 id
  # provider: your-provider-id       # 可选：固定供应商；缺省匹配任意供应商
fallback:
  model: Qwen4-35B-A3B               # 必填：备用模型 id，须与主模型不同
  # provider: your-fallback-provider # 可选：固定回退供应商；缺省与出错请求同供应商
errorScope: server-side  # server-side（默认，仅 429/5xx/超时等）或 all（所有错误）
```

## 命令

- `/modelfallback status` — 查看配置、开关与本次进程的回退统计
- `/modelfallback on` / `/modelfallback off` — 全局开关（持续到本次 DSH 进程结束）

## 与默认模型的关系

本插件只负责“出错回退”，不负责“平时用哪个模型”。默认模型由
**agent-default-model** 配置（或界面里的模型菜单）决定；要实现
“平时固定使用 DeepSeek-V4.1-Flash-1214”，请把默认模型选为
你的供应商所提供的 `DeepSeek-V4.1-Flash-1214`。两者配合即为完整方案。

## 限制

- 回退只重发一次，不重试主模型本身（重试由官方 llm-retry 按供应商策略处理）。
- 备用模型沿用原请求的 `reasoningEffort` 等控制项；若备用模型不支持该
  档位，错误会原样显示。
- 开关与统计是进程级的，重启 DSH 后恢复配置默认值。

## 安装

- 要求：DSH `0.3.0-rc.4`（`package.json` 声明 `engines.dsh: ^0.3.0-rc.4`）；更新版本的 DSH 可能需要调整。
- 这是一个本地 bundle，没有 npm 运行时依赖。在 DSH 的 **Plugins / 插件** 页面或通过插件管理器的 `install_bundle` 指向本仓库目录安装；卸载或重装也在插件页面完成。
- 默认主/备模型在 `cordis.patch.yml` 中配置；请按你的供应商实际提供的模型 id 修改。

## 测试

```bash
node --test test/model-fallback.test.mjs
```

单元测试只使用 Node 内置的 `node:test` 与伪造的 Host 接口，不需要启动 DSH。已验证环境：Node.js 24（Windows）。

`test/integration.test.mjs` 是针对真实 DSH 运行时的集成测试：需要设置 `DSH_INSTALL_DIR`，并用 Electron 的 Node 模式（`ELECTRON_RUN_AS_NODE=1`）运行，具体见文件头注释；缺少 DSH 安装时该文件不会自动执行。

GitHub Actions 的 CI workflow 在 `ubuntu-24.04` 上对 Node 20 / 22 / 24 分别执行 `node --check index.js` 与这组 17 个单元测试；集成测试依赖本机 DSH 安装，不在 CI 中运行（本地 8/8 通过）。

## 许可

[MIT](LICENSE)
