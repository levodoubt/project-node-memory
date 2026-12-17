# project-node-memory

> 简体中文 · [English](README_EN.md)

把 **Markdown 目录当成知识库** 的 DSH 插件：为 Agent 提供 11 个 `kb_*` 工具，为人类提供「项目节点知识库」面板，并提供可在 DSH 外使用的 `nodekb` CLI。

没有索引数据库、向量或后台扫描。知识库就是项目中的 `.nodekb/` 目录；卸载插件后，内容仍是普通 Markdown。

它与 MCP 项目 [nodekb](https://github.com/levodoubt/nodekb) 共用知识库，后者可以用于 DSH 外的其它 Harness。

- **先读结构再读正文**：`kb_read mode=toc` 提供有界目录；按 TID 读取整支、单节点、行窗或命中行。
- **稳定寻址与单一真源**：文件、段和显式 `<node>` 都有 TID；结构引用使用 `[[node="…"]]`，共享值使用 `<tscl>` 与 `[[tscl="…"]]`。
- **写入闭环**：`kb_write` 校验路径与结构，写后立即诊断，无 error 时自动快照。
- **可维护的改名与归档**：文件或定义改名会重写真实引用；`kb_hide` 可归档文件、目录、段和显式节点。
- **三档自检**：errors 表示结构损坏，warnings 表示漂移或规则违规，advice 提供可操作的优化建议。
- **零第三方运行时依赖**：引擎只使用 Node.js 内置模块。

## 环境与安装

- Node.js 18+
- DSH `>=0.1.5-rc.1`

```bash
dsh plugin add project-node-memory
```

从源码开发：

```bash
npm pack
dsh plugin add ./project-node-memory-<版本>.tgz
```

请安装打包后的 `.tgz`，不要直接安装源码目录；目录安装是 link 依赖，移动或删除源码会影响 DSH 启动。Host 侧改动需要重启 DSH，面板改动在重新安装后热载。

## Agent 使用链路

插件默认注册一段简短系统提示词，引导 Agent 使用 `.nodekb/` 和 `kb_*`。它只负责起步规则，完整写法由随包技能 `project-node-memory-guide` 按需加载。

典型流程：

```text
kb_list → kb_read mode=toc → kb_search / kb_read
kb_init → kb_write → kb_diag
```

随包技能通过宿主 `skills` 服务注册，并携带 `resourceBase` 指向技能目录，因此入口中的 `references/*.md` 可以按相对路径读取。`prompt.enabled=false` 可关闭常驻提示词，`skill.enabled=false` 可关闭技能注册；两者互不影响工具。

`/nodekb/api/prompt` 与 `/nodekb/api/skill` 可检查实际注册状态。宿主接入细节和排查经验见随包技能的 `references/host.md`。

## 配置

全部可选，写在 `cordis.patch.yml` 中本插件的 `config:` 下：

| 键               | 默认                                                                                   | 作用                                                                |
| ---------------- | -------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| `workspace`      | 自动判定                                                                               | 覆盖工作区；工具调用优先使用会话头中的 cwd                          |
| `libraries`      | 无                                                                                     | `名字: 目录`，登记工作区外的库；目录可以是技能目录或 `.nodekb` 本身 |
| `registries`     | 全局与工作区默认注册表                                                                 | 额外的 `kb_registry.json`                                           |
| `exclude`        | 见下                                                                                   | 自动发现时忽略的目录名，支持 `*` 与 `!pattern`                      |
| `prompt.enabled` | `true`                                                                                 | 是否注册系统提示词段落                                              |
| `skill.enabled`  | `true`                                                                                 | 是否注册随包技能                                                    |
| `git`            | `true`                                                                                 | 是否允许写入、改名、归档和初始化后的自动快照                        |
| `advice`         | `{ display: true, minFragNodes: 10, fragChars: 500, longSection: 10000, maxItems: 5 }` | 改进建议开关、阈值与条数；`limit` 显式覆盖条数，`0` 为不限          |

默认排除 `tmp`、`tmp_*`、`temp*`、`.tmp*`、`*_probe`、`nodekb_lab`、`__pycache__`、`_release_assets`、`venv`。额外名字与默认名单叠加，`!tmp_keep` 可强制放行：

```yaml
config:
  exclude: ['tmp_*', '!tmp_keep', 'scratch']
```

## 库定位与注册

所有库工具通过 `kb` 接受**名字或路径**。省略时依次尝试工作区根 `.nodekb/`、工作区内唯一发现的库、注册表中唯一的库。

自动发现有界搜索这些位置：

```text
<工作区>/.nodekb
<工作区>/.dsh/skills/<技能>/.nodekb
<工作区>/<子目录>/.nodekb
<工作区>/<子目录>/.dsh/skills/<技能>/.nodekb
```

注册表读取顺序为：`config.libraries` → `config.registries` → `~/.dsh/nodekb/registry.json` → `<工作区>/kb_registry.json` → `<工作区>/.nodekb/kb_registry.json`。

`kb_register` 默认写当前项目的 `kb_registry.json`，适合随项目提交；`global: true` 写用户全局注册表 `~/.dsh/nodekb/registry.json`，供其它工作区按名访问。全局同名登记不覆盖，完全相同的登记幂等。`hidden: true` 的注册项仍可按名读取，但默认不出现在列表和面板选择器中。

工作区判定、全局文件权限和故障排查见 `references/host.md`。

## 工具

| 工具            | 当前能力                                                                                                 |
| --------------- | -------------------------------------------------------------------------------------------------------- |
| `kb_list`       | 列出可用库、来源、别名和本次解析的工作区；支持 `format: "json"`                                          |
| `kb_read`       | 读取整支、节点、目录或元信息；支持行窗、找词、归档节点和结构化输出；也可按定义 ID 读取定义               |
| `kb_search`     | 中文 2-gram、多词加权与子串兜底；支持类型、分页、行级命中、归档节点和结构化输出                          |
| `kb_diag`       | 输出 errors / warnings / advice 三档 report；`strict` 把 warnings 计入失败，JSON 模式按 `exit_code` 判断 |
| `kb_backlinks`  | 反查节点或 `<tscl>` 定义的引用位置                                                                       |
| `kb_write`      | `append` / `replace` / `create` / `node` / `def` 五种模式；写后诊断并按规则快照                          |
| `kb_rename`     | 文件或定义改名并重写真实引用；支持 dry-run，报告并发跳过、部分写入和写后诊断                             |
| `kb_hide`       | 归档或恢复文件、文件夹、段和显式节点；保留 TID 与引用                                                    |
| `kb_init`       | 幂等创建 `.nodekb` 骨架；`dir` 必须是库目录本身                                                          |
| `kb_register`   | 项目级或全局登记已有库                                                                                   |
| `kb_vcs_status` | 查看内嵌 git 最近快照和未提交改动；`count` 默认 5、最多 50                                               |

读类工具 `kb_list` / `kb_read` / `kb_search` / `kb_backlinks` / `kb_diag` 均支持 `format: "json"`。工具完整 description 和参数文本见根目录审阅流程生成的审阅稿；写法细则以随包技能为准。

## 节点与写入规则

```md
## 3.1 编译契约
<node name="fact:abi" type="fact" parent="doc:03-build">
正文
</node>

[[node="doc:03-build:3.1"]]
[[tscl="fact:abi"]]

<tscl id="fact:abi">
共享值
</tscl>
```

- 顶层显式节点缺省挂文件节点，嵌套显式节点缺省挂外层节点，`##` 段恒挂文件节点。
- ```与 ~~~ 围栏以及行内代码中的标签和引用不解析，也不会被改名重写。

  ```
- `mode=node` 就地改一个显式节点或段；`mode=def` 只改定义体；整篇重写使用路径加 `mode=replace`。
- 路径必须是小写 `.md`，并通过词法与真实路径边界检查。点目录和点文件不按维护链路写入，`.hidden/` 归档写入需要 `allow_hidden: true`。
- 成功写入、改名、归档和初始化可自动快照；读操作不快照，写后有 error 或定义改名部分落盘时不快照。

完整语法、写入限制和归档语义见技能的 `references/syntax.md` 与 `references/write.md`。

## 诊断与库规矩

- **errors**：悬空引用、重复 TID 或定义、命名空间冲突、循环、孤儿、树环、未闭合结构、隐藏支中的定义等。
- **warnings**：旧语法、位置型链接、内容重复、不可解析的 TID 文本、未被引用的定义、库规则违规等。
- **advice**：碎片文件、可提取的重复值、缺入口或 H1、长段、疑似误写的定义；每条带 `fix`，不影响退出码。

`.nodekb/diag_ignore.json` 提供 `blocks`、`lines`、`tids`、`warnings`、`advice` 五组豁免。

可选 `.nodekb/rules.json` 声明库内规范：

```json
{
  "refStyle": { "default": "plain", "doc": "expand" },
  "limits": { "bytes": { "default": 12288, "lessons": 4096 } },
  "advice": { "excludeDirs": { "merge-fragments": ["git-history"] } },
  "layout": { "sentenceLine": { "default": false, "doc": true } }
}
```

规则只检查并报告，不自动改写。完整字段、目录匹配和豁免语义见 `references/rules.md` 与 `references/diag.md`。

## 面板

面板提供三列工作区：

- **左栏**：节点树、检索结果和图设置。检索命中高亮，点击结果会在右栏预览并滚动到第一处命中。
- **中栏**：电路板、上下树或左右树视图。电路板按目录模块布局，焊盘表示叶子节点，排线来自真实 `[[node=]]` / `[[tscl=]]` 引用；悬停或选中时先筛选相关边再布线。支持下钻、面包屑、类型筛选和显示参数调整。
- **右栏**：Markdown 预览、源码、节点属性、反查引用和文件改名。`<tscl>` 定义以所属文件下的虚拟定义项展示，不计入真实节点或结构边。

Markdown 渲染支持代码、表格、引用和常用 LaTeX 子集，公式通过浏览器 MathML 显示。右栏单次最多渲染 10000 字符。诊断视图同时显示结构自检与版本快照；`~~~` 与 ``` 围栏均受支持。

面板只读，数据来自 `/nodekb/api/*`。界面细节与维护经验见 `references/panel.md`。

## 命令行

DSH 外可直接使用同一引擎：

```bash
nodekb list --all
nodekb read doc:03-semantics --kb about-node-memory --find 行号
nodekb search "回归闸门" --kb F:/proj --lines
nodekb diag --kb F:/proj --json
nodekb diag --kb F:/proj --out out.json
nodekb write doc:05-x --kb F:/proj --file 新正文.md --mode replace
nodekb rename doc:05-x 06-x --kb F:/proj --dry-run
nodekb rename --batch 计划.json --kb F:/proj --dry-run
nodekb vcs log --kb F:/proj --count 5
```

- `--kb` 接受库名、库目录或包含 `.nodekb` 的目录；显式路径即授权，不受工具层工作区白名单限制。
- 插件启动时把生效配置写至 `~/.dsh/nodekb/config.json`，CLI 与工具层据此使用一致的库名和 advice 配置。
- `--json` 输出结构化结果，`--out <文件>` 以 UTF-8 落盘；`.json` 后缀隐含结构化输出。
- 退出码：0 成功，1 无命中或无变更，2 参数、定位、校验或结构错误。
- 可通过 `project-node-memory/engine` 或 `project-node-memory/engine/mdlib.js` 导入引擎。

## 自检与运行状态

```bash
npm run check
```

安装后可通过以下端点检查实际运行状态：

| 端点                        | 用途                   |
| --------------------------- | ---------------------- |
| `/nodekb/api/version`       | 当前处理器版本         |
| `/nodekb/api/tools`         | 工具注册成功与失败清单 |
| `/nodekb/api/prompt`        | 系统提示词注册状态     |
| `/nodekb/api/skill`         | 随包技能注册状态       |
| `/nodekb/api/client-report` | 浏览器槽位注册进度     |
| `/nodekb/api/where`         | 工作区判定依据与结果   |
| `/nodekb/api/vcs`           | 只读版本快照状态与历史 |

## 边界与卸载

- 不抓取会话、不自动记忆、不后台扫描；只有显式写入才改变知识内容。
- 工具写入限制在库内，并检查真实路径；普通文件编辑工具不受这些规则约束。
- 缓存按文件 `mtime/size` 签名失效，不依赖 `fs.watch`。
- 卸载后 `.nodekb/` 仍是普通 Markdown；通用 nodekb 可继续读取同一格式，重新安装无需迁移。

## License

MIT
