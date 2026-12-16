# DSH 宿主接入与运行排查

本页是 project-node-memory 的宿主专属说明；通用节点语义见其它参考文档。

## 提示词与技能

- 系统提示词只负责让 Agent 知道 `.nodekb/`、`kb_*` 和起步流程；完整规则留在技能中，避免把低频细则常驻每轮上下文。
- 插件通过 `ctx.skills.register()` 注册随包技能，并传 `resourceBase: { kind: "directory", path }`，否则宿主无法解析入口里的 `references/*.md` 相对路径。
- 技能注册在内存中，禁用插件即撤回，不向用户技能根目录复制文件。DSH 的目录发现本身不会扫描 npm 包内部的 `skills/`。
- `systemPrompt` 与 `skills` 都是可选服务，使用动态注入；服务缺失不影响工具与面板。
- 检查 `GET /nodekb/api/prompt` 和 `GET /nodekb/api/skill`，不要只凭源码存在判断注册成功。

## 工作区判定

实际优先级：

1. `exec.workspace`，然后 `exec.cwd`（面板请求可显式带目录）。
2. 工具会话头 `exec.agent.id → sessions.get(id).header.cwd`。
3. 仅无 `exec` 的面板请求：最近一次工具记住的工作区。
4. `config.workspace`。
5. `DSH_NODEKB_WORKSPACE`。
6. 进程 cwd。

工具的写允许范围是会话工作区、全部已登记工作区与已注册库。`kb_init` 会拒绝把库误建到另一个已登记工作区；确需在那里操作时，应在该项目会话中执行。

`GET /nodekb/api/where` 返回各输入与最终来源。面板没有工具会话上下文，所以默认跟随最近一次工具工作区；手动选择只影响面板。

## 注册表与状态文件

读取顺序：`config.libraries` → `config.registries` → `~/.dsh/nodekb/registry.json` → `<工作区>/kb_registry.json` → `<工作区>/.nodekb/kb_registry.json`。

- 项目登记写 `<工作区>/kb_registry.json`，同名可覆盖。
- `global: true` 写 `~/.dsh/nodekb/registry.json`；同名不同 path/hidden 拒绝覆盖，完全相同幂等，坏 JSON 或无法安全合并的结构拒绝改写。
- 全局注册表、CLI 配置与已见库索引按私有文件处理：文件模式 `0o600`，新建父目录和默认状态目录 `0o700`。Windows 的 mode 位不等于 ACL，不能把 chmod 成功当作 ACL 审计。
- `~/.dsh/nodekb/index.json` 只记录最近打开过的库，用于列表提示，不参与名字解析。
- 升级提醒状态在 `.nodekb/.plugin-state.json`，并通过库内 `.git/info/exclude` 排除；`.git` 普通文件指针不跟随，避免写到库外。

## 缓存与文件约定

宿主缓存最多 8 个库，按文件数、总大小、最大 mtime 和相对文件名摘要失效；改名后还会主动清缓存。维护链路约定文件与目录不以点开头，`.hidden/` 只用于归档。

当前点路径有已知收尾边界：解析器会读点文件，但宿主缓存签名和文件改名引用遍历不覆盖所有点路径。不要把正常维护文档命名成 `.foo.md`；点文件维护链路完成前，外部修改此类文件后应重开插件或清缓存再核对。

## 运行状态端点

| 端点 | 用途 |
| --- | --- |
| `/nodekb/api/version` | 当前活动处理器版本 |
| `/nodekb/api/tools` | 每个工具的注册结果 |
| `/nodekb/api/prompt` | 常驻提示词状态 |
| `/nodekb/api/skill` | 技能状态与正文字符数 |
| `/nodekb/api/client-report` | 浏览器槽位注册进度 |
| `/nodekb/api/where` | 工作区判定证据 |
| `/nodekb/api/vcs?action=status&count=5` | 只读版本快照 |
| `/nodekb/api/vcs?action=log&count=5` | 只读历史 |

工具逐条注册，单个 schema 被宿主拒绝不会带走其它工具。路由重复注册时通过跳板转发到最新处理器；排查热载问题要同时看 `/version` 与实际路由结果。

## 宿主 API 隔离

- 必需静态注入只有 `tools` 与 `webServer`。
- `systemPrompt`、`skills`、`sessions`、`workspaceRegistry` 按可选服务处理。
- 浏览器入口依赖 `window.__ModuleLoader__.load({id,factory})`，模块 ID 必须等于 `package.json.name`。
- 面板槽位使用宿主官方 `ctx.slots.inject`；失败写 `/client-report`，不静默假装成功。
- 引擎不导入 DSH 包，CLI 与工具共享 `lib/engine/*`；宿主适配集中在 `lib/host/`。
