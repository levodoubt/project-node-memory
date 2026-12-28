# 版本升级说明

当前版本 1.8.1-fix1。本页仅记录上次正式发布后的改动。

## 1.8.1-fix1 — DSH 0.4 工作区兼容（仅 DSH 侧）

DSH 0.4 的 workspace domain v3 记录只带 `defaultEnvironmentId`，插件改为经 `workspaceRegistry.environments.mainDirectory(id)` 取主目录（老记录自带的 `path` 仍兼容），恢复面板的工作区列表与跨工作区路径读取。通用版 `nodekb`（MCP/CLI/WebUI）无改动，因此不递增版本号，只加 `-fix1` 后缀区分。
