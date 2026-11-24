# 生成目录，请勿直接修改

本目录的 32 个引擎模块由 `node scripts/sync-engine.cjs` 从 `src/main/` 同步而来。
要改引擎逻辑请改 `src/main/`，然后重跑同步脚本。

例外（手写维护，同步脚本不会覆盖）：storage.js 平台适配层、factories.js 装配工厂。

- 同步模块：32 个
- 排除模块：ai-window.js, capture.js, config-store.js, feed-window.js, hotpool-shot.js, hotpool-window.js, sector-window.js, taskbar.js
- 代码表：11 个 JSON
