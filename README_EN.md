# project-node-memory

> [简体中文](README.md) · English

A DSH plugin that treats **a directory of Markdown as a knowledge base**: 11 `kb_*` tools for agents, a “项目节点知识库” panel for people, and a `nodekb` CLI that works outside DSH.

There is no index database, embeddings store, or background scan. The library is the `.nodekb/` directory itself and remains ordinary Markdown after uninstalling.

It shares knowledge bases with the MCP project [nodekb](https://github.com/levodoubt/nodekb), which can be used with other Harnesses outside DSH.

- **Structure before content**: use `kb_read mode=toc`, then read a subtree, one node, a line window, or matching lines by TID.
- **Stable addressing and one source of truth**: files, sections, and explicit `<node>` blocks have TIDs; `[[node="…"]]` links structure, while `<tscl>` and `[[tscl="…"]]` share values.
- **A guarded write loop**: `kb_write` validates paths and structure, diagnoses immediately, and snapshots only when there are no errors.
- **Maintainable rename and archive**: file and definition renames rewrite real references; `kb_hide` archives files, folders, sections, and explicit nodes.
- **Three-tier diagnosis**: errors mean broken structure, warnings mean drift or rule violations, and advice provides actionable improvements.
- **Zero third-party runtime dependencies**: the engine uses Node.js built-ins only.

## Requirements and installation

- Node.js 18+
- DSH `>=0.1.5-rc.1`

```bash
dsh plugin add project-node-memory
```

From source:

```bash
npm pack
dsh plugin add ./project-node-memory-<version>.tgz
```

Install the packed `.tgz`, not the source directory. A directory install is a link dependency, so moving or deleting the source can stop DSH from starting. Host changes need a DSH restart; panel changes hot-reload after reinstall.

## Agent workflow

The plugin registers a short system-prompt section that points agents to `.nodekb/` and `kb_*`. The bundled `project-node-memory-guide` skill loads the full writing rules on demand.

```text
kb_list → kb_read mode=toc → kb_search / kb_read
kb_init → kb_write → kb_diag
```

The skill is registered through the host `skills` service with a `resourceBase` pointing to its directory, so `references/*.md` links remain resolvable. Set `prompt.enabled=false` to disable the persistent prompt or `skill.enabled=false` to disable skill registration; neither disables the tools.

Check `/nodekb/api/prompt` and `/nodekb/api/skill` for actual registration state. Host integration and troubleshooting notes live in the bundled skill's `references/host.md`.

## Configuration

All settings are optional under this plugin's `config:` in `cordis.patch.yml`:

| Key | Default | Effect |
| --- | --- | --- |
| `workspace` | auto-detected | Overrides workspace resolution; tool calls prefer the session header's cwd |
| `libraries` | none | `name: directory` entries for libraries outside the workspace; either the parent or `.nodekb` directory works |
| `registries` | global and workspace defaults | Additional `kb_registry.json` files |
| `exclude` | below | Directory names skipped by discovery; supports `*` and `!pattern` |
| `prompt.enabled` | `true` | Register the system-prompt section |
| `skill.enabled` | `true` | Register the bundled skill |
| `git` | `true` | Allow auto-snapshots after writes, renames, archival, and initialization |
| `advice` | `{ display: true, minFragNodes: 10, fragChars: 500, longSection: 10000, maxItems: 5 }` | Advice switches, thresholds, and count; `limit` explicitly overrides the count and `0` means unlimited |

Discovery excludes `tmp`, `tmp_*`, `temp*`, `.tmp*`, `*_probe`, `nodekb_lab`, `__pycache__`, `_release_assets`, and `venv` by default. Additional names extend the list; `!tmp_keep` forces inclusion:

```yaml
config:
  exclude: ['tmp_*', '!tmp_keep', 'scratch']
```

## Library resolution and registration

Every library tool accepts **a name or a path** through `kb`. If omitted, resolution tries the workspace-root `.nodekb/`, the only discovered workspace library, then the only registered library.

Discovery searches these conventional locations with bounded traversal:

```text
<workspace>/.nodekb
<workspace>/.dsh/skills/<skill>/.nodekb
<workspace>/<subdir>/.nodekb
<workspace>/<subdir>/.dsh/skills/<skill>/.nodekb
```

Registry precedence is `config.libraries` → `config.registries` → `~/.dsh/nodekb/registry.json` → `<workspace>/kb_registry.json` → `<workspace>/.nodekb/kb_registry.json`.

`kb_register` writes the project `kb_registry.json` by default. With `global: true`, it writes `~/.dsh/nodekb/registry.json` for cross-workspace name resolution. Existing global names are not overwritten; identical registrations are idempotent. A `hidden: true` entry remains callable by name but is omitted from normal lists and the panel picker.

See `references/host.md` for workspace resolution, global-file permissions, and troubleshooting.

## Tools

| Tool | Current capability |
| --- | --- |
| `kb_list` | Lists libraries, origins, aliases, and the resolved workspace; supports `format: "json"` |
| `kb_read` | Reads subtree, node, outline, or metadata; supports windows, find, archived nodes, structured output, and definition IDs |
| `kb_search` | CJK 2-grams, multi-term weighting, and substring fallback; supports type, pagination, line hits, archived nodes, and JSON |
| `kb_diag` | Reports errors / warnings / advice; `strict` includes warnings in failure, and JSON mode exposes `exit_code` |
| `kb_backlinks` | Finds references to a node or `<tscl>` definition |
| `kb_write` | Five modes: `append` / `replace` / `create` / `node` / `def`; diagnoses and snapshots according to policy |
| `kb_rename` | Renames files or definitions and rewrites real references; supports dry-run and reports concurrent skips, partial writes, and diagnosis |
| `kb_hide` | Archives or restores files, folders, sections, and explicit nodes while preserving TIDs and references |
| `kb_init` | Idempotently scaffolds `.nodekb`; `dir` must be the library directory itself |
| `kb_register` | Registers an existing library at project or global scope |
| `kb_vcs_status` | Shows recent embedded-git snapshots and pending changes; `count` defaults to 5 and is capped at 50 |

Read-side tools (`kb_list`, `kb_read`, `kb_search`, `kb_backlinks`, `kb_diag`) accept `format: "json"`. The bundled skill is the authoritative usage guide; the review document contains the full tool and parameter text for release review.

## Nodes and writes

```md
## 3.1 Compile contract
<node name="fact:abi" type="fact" parent="doc:03-build">
Body
</node>

[[node="doc:03-build:3.1"]]
[[tscl="fact:abi"]]

<tscl id="fact:abi">
Shared value
</tscl>
```

- Top-level explicit nodes default to the file parent, nested explicit nodes default to the containing node, and `##` sections always belong to the file.
- Backtick and tilde fences, plus inline code, are opaque to parsing and reference rewrites.
- `mode=node` edits one explicit node or section; `mode=def` edits only a definition body; whole-file replacement uses a path with `mode=replace`.
- Paths must end in lowercase `.md` and pass lexical and realpath boundary checks. Dot directories and dot files are not accepted by the maintenance write path; `.hidden/` writes require `allow_hidden: true`.
- Successful writes, renames, archival, and initialization may snapshot. Reads never snapshot; post-write errors and partial definition renames suppress snapshots.

See `references/syntax.md` and `references/write.md` for the complete rules.

## Diagnosis and library rules

- **Errors**: dangling references, duplicate TIDs or definitions, namespace collisions, cycles, orphans, tree cycles, unclosed structures, and definitions in hidden branches.
- **Warnings**: legacy syntax, positional links, duplicate content, unresolved TID-shaped text, unreferenced definitions, and library-rule violations.
- **Advice**: fragments, repeated values worth extracting, missing entry/H1, long sections, and likely example definitions. Every item has `fix` and never affects the exit code.

`.nodekb/diag_ignore.json` supports `blocks`, `lines`, `tids`, `warnings`, and `advice` exemptions.

An optional `.nodekb/rules.json` declares local conventions:

```json
{
  "refStyle": { "default": "plain", "doc": "expand" },
  "limits": { "bytes": { "default": 12288, "lessons": 4096 } },
  "advice": { "excludeDirs": { "merge-fragments": ["git-history"] } },
  "layout": { "sentenceLine": { "default": false, "doc": true } }
}
```

Rules report violations without rewriting content. See `references/rules.md` and `references/diag.md` for all fields and matching semantics.

## Panel

The panel has three columns:

- **Left**: node tree, search results, and graph settings. Matches are highlighted; selecting one previews the node and scrolls to the first match.
- **Middle**: circuit-board, vertical-tree, or horizontal-tree view. Board modules follow directories, pads represent leaves, and traces come from real `[[node=]]` / `[[tscl=]]` references. Hover or selection filters relevant edges before routing. Drill-down, breadcrumbs, type filters, and display controls are available.
- **Right**: rendered Markdown, source, node properties, backlinks, and file rename. `<tscl>` definitions appear as virtual definition items under their owning file and do not count as real nodes or structural edges.

The renderer supports code, tables, quotes, and a common LaTeX subset through browser MathML. A preview renders at most 10,000 characters at once. The diagnosis view includes structure checks and version snapshots; both `~~~` and backtick fences are supported.

The panel is read-only and uses `/nodekb/api/*`. See `references/panel.md` for UI details and maintenance notes.

## Command line

Use the same engine outside DSH:

```bash
nodekb list --all
nodekb read doc:03-semantics --kb about-node-memory --find 行号
nodekb search "regression gate" --kb F:/proj --lines
nodekb diag --kb F:/proj --json
nodekb diag --kb F:/proj --out out.json
nodekb write doc:05-x --kb F:/proj --file new-body.md --mode replace
nodekb rename doc:05-x 06-x --kb F:/proj --dry-run
nodekb rename --batch plan.json --kb F:/proj --dry-run
nodekb vcs log --kb F:/proj --count 5
```

- `--kb` accepts a name, library directory, or parent containing `.nodekb`; an explicit CLI path is authorization and bypasses the tool workspace allow-list.
- At startup the plugin snapshots effective configuration to `~/.dsh/nodekb/config.json`, keeping CLI library names and advice settings aligned with the tools.
- `--json` emits structured output. `--out <file>` writes UTF-8 directly; a `.json` suffix implies structured output.
- Exit codes: 0 success, 1 no hit/no change, 2 argument, resolution, validation, or structural failure.
- Import the engine through `project-node-memory/engine` or `project-node-memory/engine/mdlib.js`.

## Checks and runtime state

```bash
npm run check
```

Installed instances expose:

| Endpoint | Purpose |
| --- | --- |
| `/nodekb/api/version` | Active handler version |
| `/nodekb/api/tools` | Accepted and rejected tool registrations |
| `/nodekb/api/prompt` | System-prompt registration state |
| `/nodekb/api/skill` | Bundled-skill registration state |
| `/nodekb/api/client-report` | Browser slot registration progress |
| `/nodekb/api/where` | Workspace inputs and resolution result |
| `/nodekb/api/vcs` | Read-only snapshot status and history |

## Boundaries and uninstall

- No session capture, automatic memory, or background scan; only explicit writes change knowledge.
- Tool writes stay inside the library and enforce realpath boundaries; generic file-editing tools do not inherit these checks.
- Cache invalidation uses file `mtime/size` signatures rather than `fs.watch`.
- After uninstall, `.nodekb/` remains ordinary Markdown. General nodekb can read the same format, and reinstalling needs no migration.

## License

MIT
