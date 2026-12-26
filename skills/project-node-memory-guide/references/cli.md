# DSH `nodekb` 命令行

本页面向 project-node-memory 随包 CLI。安装后运行 `nodekb …`；在源码目录也可运行 `node bin/nodekb.mjs …`。

## 命令

| 命令 | 作用 |
| --- | --- |
| `nodekb list [--all] [--json]` | 默认列工作区库；`--all` 列全部注册范围与隐藏项，文本末尾另提示其它已见库 |
| `nodekb read <TID\|定义ID>` | `--node/--toc/--raw`、`--offset/--limit`、`--find`、`--hidden` |
| `nodekb search <查询>` | `--type`、`--limit/--offset`、`--snippet`、`--lines`、`--hidden` |
| `nodekb backlinks <TID\|定义ID>` | 反查节点或定义的引用 |
| `nodekb diag [--strict]` | 三档自检；支持 `--json` 与 `--out` |
| `nodekb write <TID\|定义ID\|路径>` | `--mode append/replace/create/node/def`；`--content`、`--file` 或 `--stdin`；`--allow-hidden` |
| `nodekb rename <目标\|tscl:旧ID> <新文件名\|新ID>` | `--dry-run`；文件或定义改名 |
| `nodekb rename --batch <计划.json>` | 批量改名，逐条重读，中途失败即停；先 `--dry-run` |
| `nodekb vcs [status\|log\|commit]` | 内嵌 git；`--count`，提交用 `--message` |

公共参数：`--kb <库名|库目录|任意目录>`、`--json`、`--out <文件>`、`--cwd <目录>`。`--kb` 也可写成 `--lib`。省略时使用 `--cwd` 或进程当前目录。

DSH CLI **没有** `init`、`register`、`dump` 或 `webui` 子命令；建库与登记使用 `kb_init` / `kb_register` 工具。plan 只读预演，禁用 --out。

## 库名与配置

- 显式路径就是授权，不受工具层工作区白名单限制；按名字解析时使用当前目录发现结果与注册表。
- 插件启动时把 `registries` / `libraries` / `workspace` / `exclude` / `advice` 写到 `~/.dsh/nodekb/config.json`，CLI 启动时读取，因此工具层与 CLI 的库名和 advice 配置一致。
- `NODEKB_CONFIG` 可指定另一份配置。多 DSH profile 会共用默认文件；需要精确指定时使用 `--kb <路径>` 或独立 `NODEKB_CONFIG`。
- `--out` 直接以 UTF-8 写文件；文件名以 `.json` 结尾时自动采用结构化输出，避免 Windows 管道中的中文编码问题。

## 读写与诊断

- `--toc` 默认展开两层；`--find` 整串没中按词退让，命中行号是当次文件快照坐标。
- 归档读取/检索用 `--hidden`，归档写入用 `--allow-hidden`；CLI 没有 `hide` 子命令。
- `mode=def` 的 target 是精确定义 ID；定义改名目标写 `tscl:<旧ID>`，新名为完整定义 ID。
- 批量计划接受 `[{target,new_name}]`、`{"renames":[…]}` 或 `[["a","b"]]`。
- 成功写入/改名按规则快照；写后有 error 或定义改名部分落盘时不快照，部分写入会附写后诊断。
- `diag --json` 返回完整 report（含 advice.fix）；文本模式打印摘要、errors、warnings 与 advice.message。
- 退出码：0 成功；1 无命中、无变更或部分写入；2 参数、库定位、校验或自检错误。

## 按需阅读与拆分

`search --profile ranked --scope doc` 限定子树。用 `read <ref> --auto`，按需加 --cursor。旧引擎使用 --limit 3 --snippet 100 与 read --find。

`diag --profile reading [--scope TID] [--limit 5] [--cursor C] [--json]` 按文件筛查。

`plan 计划.json --reading [--json]` 仅 dry-run。示例计划为 `[{"op":"split","from":"doc:a","nodes":["doc:a:2"],"to":"doc/b.md","pointer":true}]`。move 使用 node 和已有目标 to。检查最大正文、文件、子树、首屏和页数。目录页不含下钻。JSON 核对旧地址复用、定义迁移和反链，另查库外引用。冲突或新增错误退出 2。
