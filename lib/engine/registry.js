/**
 * registry —— 库定位（工作区优先，注册表兜底）。
 *
 * 三种来源，优先级从高到低：
 * 1. 工具参数 `lib`（技能目录或 .nodekb 路径）——受工作区/已注册路径白名单约束
 * 2. config.libraries 里显式声明的 { 名字: 技能目录 }
 * 3. 注册表 JSON（`{"libraries":{"名字":{"path":"技能目录"}}}`，与 Python 版 kb_registry.json 同格式）
 * 4. 工作区自带 `.nodekb`（名字固定为 workspace）
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const DEFAULT_KB = 'workspace'

function isDir(p) {
  try {
    return fs.statSync(p).isDirectory()
  } catch {
    return false
  }
}

function isFile(p) {
  try {
    return fs.statSync(p).isFile()
  } catch {
    return false
  }
}

/** child 是否位于 parent 之内（含相等） */
export function isInside(child, parent) {
  const rel = path.relative(path.resolve(parent), path.resolve(child))
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

/** 用户全局注册表的默认位置：调用时由 os.homedir() 现算，便于隔离环境测试。 */
export function defaultGlobalRegistryPath() {
  return path.join(os.homedir(), '.dsh', 'nodekb', 'registry.json')
}

export function defaultRegistryPaths(workspace) {
  const out = [defaultGlobalRegistryPath()]
  for (const p of [path.join(workspace, 'kb_registry.json'), path.join(workspace, '.nodekb', 'kb_registry.json')]) {
    if (isFile(p)) out.push(p)
  }
  return out
}

/**
 * 注册项里写的是技能目录，还是 `.nodekb` 本身？两种都当技能目录用。
 * 手写配置/注册表时把 `.nodekb` 也写进去很常见，旧实现直接 `path.join(path, '.nodekb')`
 * 会拼成 `…/.nodekb/.nodekb`，于是「已登记的库」在列表里显示成不存在（exists: false）。
 */
function baseDirOf(p) {
  const dir = path.resolve(String(p || ''))
  return path.basename(dir) === '.nodekb' ? path.dirname(dir) : dir
}

export function readRegistryFile(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'))
    const libs = data && typeof data === 'object' ? data.libraries : null
    if (!libs || typeof libs !== 'object') return {}
    const out = {}
    for (const [name, info] of Object.entries(libs)) {
      if (info && typeof info.path === 'string' && info.path) {
        out[name] = { path: info.path, registry: file, hidden: info.hidden === true }
      }
    }
    return out
  } catch {
    return {}
  }
}

/** 合并多个注册表（先出现的优先） */
export function loadRegistries(files, inline) {
  const merged = new Map()
  for (const [name, dir] of Object.entries(inline || {})) {
    if (typeof dir === 'string' && dir) merged.set(name, { path: dir, registry: 'config' })
  }
  for (const f of files || []) {
    for (const [name, entry] of Object.entries(readRegistryFile(f))) {
      if (!merged.has(name)) merged.set(name, entry)
    }
  }
  return merged
}

function workspaceBase(workspace) {
  const nodekb = path.join(workspace, '.nodekb')
  return isDir(nodekb) ? { name: DEFAULT_KB, base: workspace, nodekb, origin: 'workspace' } : null
}

function safeReaddir(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return []
  }
}

/**
 * 在工作区里找库（有界 BFS，默认下钻 2 层）。
 * 约定位置优先，但 <root>/packages/<包>/.nodekb 这种单仓多包也能发现。
 * 跳过 node_modules/.git/dist/build 与点目录；budget 是 readdir 次数上限，
 * 面板每次加载都会调，不能把整棵树走一遍。
 */
const SKIP_DIR = new Set(['node_modules', 'dist', 'build', 'out', 'target', 'coverage', '.git'])

/**
 * 默认忽略的目录名（支持 * 通配、大小写不敏感）。这些目录里的 .nodekb 一律不算库：
 * 临时/探针/构建产物目录里的库通常是实验残渣，列出来只会污染选择器。
 * 可用 `--lib` 显式指定、或在插件配置里写 `"exclude": ["我的目录"]` 覆盖；
 * 写 `"!tmp_*"` 之类的反向模式可重新放行（见 isExcluded）。
 */
export const DEFAULT_EXCLUDE = [
  'tmp',
  'tmp_*',
  'temp',
  'temp_*',
  '.tmp*',
  '*_probe',
  '*_probe_*',
  'nodekb_lab',
  '__pycache__',
  '_release_assets',
  'venv',
  '.venv',
]

function globMatch(str, pattern) {
  const re = new RegExp(
    '^' +
      pattern
        .replace(/[.+^${}()|[\]\\]/g, '\\$&')
        .replace(/\*/g, '.*')
        .replace(/\?/g, '.') +
      '$',
  )
  return re.test(str)
}

/** 目录名是否被忽略。exclude 里的 `!xxx` 表示强制放行（优先于默认名单）。 */
export function isExcluded(name, { exclude } = {}) {
  const n = String(name).toLowerCase()
  const extra = Array.isArray(exclude) ? exclude.map((p) => String(p)) : []
  const allow = extra.filter((p) => p.startsWith('!')).map((p) => p.slice(1).toLowerCase())
  if (allow.some((p) => globMatch(n, p))) return false
  const patterns = [...DEFAULT_EXCLUDE, ...extra.filter((p) => !p.startsWith('!'))]
  return patterns.some((p) => globMatch(n, p.toLowerCase()))
}

export function discoverLibraries(root, { depth = 2, budget = 300, limit = 60, exclude } = {}) {
  const skipName = (name) => name.startsWith('.') || SKIP_DIR.has(name) || isExcluded(name, { exclude })
  const ws = path.resolve(root || '.')
  const out = []
  const seen = new Set()
  const push = (dir, rel, origin) => {
    const nodekb = path.join(dir, '.nodekb')
    if (!isDir(nodekb) || seen.has(nodekb)) return
    seen.add(nodekb)
    const parts = rel ? rel.split(/[\\/]/) : []
    const isSkill = parts.length >= 2 && parts[parts.length - 2] === 'skills'
    const name = !parts.length ? DEFAULT_KB : isSkill ? parts[parts.length - 1] : parts.join('/')
    out.push({ name, path: dir, nodekb, exists: true, origin })
  }
  push(ws, '', 'workspace')
  // 技能自带的知识库是约定位置，单独直查（不进 BFS，因为 .dsh 是点目录）
  const scanSkills = (base, prefix) => {
    for (const e of safeReaddir(path.join(base, '.dsh', 'skills'))) {
      if (!e.isDirectory() || skipName(e.name)) continue
      push(path.join(base, '.dsh', 'skills', e.name), (prefix ? prefix + '/' : '') + '.dsh/skills/' + e.name, 'discovered')
      if (out.length >= limit) return
    }
  }
  scanSkills(ws, '')
  const queue = [{ dir: ws, rel: '', level: 0 }]
  let spent = 0
  while (queue.length && spent < budget && out.length < limit) {
    const cur = queue.shift()
    if (cur.level >= depth) continue
    let entries
    spent += 1
    try {
      entries = fs.readdirSync(cur.dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const e of entries) {
      if (out.length >= limit || spent >= budget) break
      if (!e.isDirectory() || skipName(e.name)) continue
      const rel = cur.rel ? cur.rel + '/' + e.name : e.name
      const dir = path.join(cur.dir, e.name)
      push(dir, rel, 'discovered')
      if (cur.level === 0) scanSkills(dir, e.name)
      queue.push({ dir, rel, level: cur.level + 1 })
    }
  }
  return out
}

/**
 * 定位库根（返回 .nodekb 目录）。
 * @throws 带可行动提示的错误
 */
export function resolveLibrary({ kb, lib, workspace, config, extraRoots = [] } = {}) {
  const ws = path.resolve(workspace || process.cwd())
  // kb 同时接受「库名」与「路径」：带分隔符 / 绝对路径 / 指向 .nodekb 的一律当路径。
  const raw = kb === undefined || kb === null ? '' : String(kb).trim()
  const looksLikePath = !!raw && (path.isAbsolute(raw) || /[\\/]/.test(raw) || /\.nodekb$/i.test(raw))
  const explicit = lib || (looksLikePath ? raw : undefined)
  const kbName = looksLikePath ? undefined : raw
  const exclude = config && config.exclude
  const discover = () => discoverLibraries(ws, { exclude })
  // config.registries 是「额外」路径，不是「替代」：否则项目里的 kb_registry.json
  // （kb_register 写的那份）永远读不到，登记完立刻就不认。
  const cfgRegs = (config && config.registries) || []
  const regPaths = [...cfgRegs, ...defaultRegistryPaths(ws).filter((p) => !cfgRegs.includes(p))]
  const registries = loadRegistries(regPaths, config && config.libraries)

  // 1) 显式路径
  if (explicit) {
    const p = path.resolve(ws, explicit)
    const nodekb = path.basename(p) === '.nodekb' ? p : path.join(p, '.nodekb')
    if (!isDir(nodekb)) throw new Error(`库目录不存在: ${nodekb}（你传入: ${explicit}）`)
    // 允许范围 = 本会话工作区 + 全部已登记工作区 + 注册表里的库。
    // 「已登记工作区」是关键：多项目并行时，工具能读到的库不该只有一个根决定的那个。
    const allowed = [ws, ...extraRoots, ...[...registries.values()].map((e) => e.path)]
    if (!allowed.some((root) => isInside(nodekb, root))) {
      throw new Error(
        `拒绝访问未登记位置的库: ${nodekb}\n` +
          `已判定的工作区 = ${ws}\n` +
          `允许范围 = 该工作区 + 已登记工作区${extraRoots.length ? `（${extraRoots.length} 个）` : ''} + 已注册库。\n` +
          `要长期使用这个库，把它登记进项目：kb_register(kb="<该库所在目录>")，会在 <项目>/kb_registry.json 里记一行。`,
      )
    }
    return { name: path.basename(nodekb), base: path.dirname(nodekb), nodekb, origin: 'lib' }
  }

  // 2) 名字
  const name = kbName
  if (name) {
    const entry = registries.get(name)
    if (entry) {
      const nodekb = path.join(entry.path, '.nodekb')
      if (!isDir(nodekb)) throw new Error(`库目录不存在: ${nodekb}（注册表 ${name} 指向 ${entry.path}）`)
      return { name, base: entry.path, nodekb, origin: entry.registry }
    }
    const discovered = discover().find((r) => r.name === name)
    if (discovered) {
      return { name, base: path.dirname(discovered.nodekb), nodekb: discovered.nodekb, origin: discovered.origin }
    }
    if (name === DEFAULT_KB) {
      const wsLib = workspaceBase(ws)
      if (wsLib) return wsLib
    }
    const names = [...registries.keys(), ...discover().map((r) => r.name)]
    throw new Error(`未注册的库: ${name}（可用: ${names.join(', ') || '无'}；kb 也可以直接传库目录路径）`)
  }

  // 3) 无参：工作区自带 → 工作区里唯一发现 → 唯一的注册表库
  const wsLib = workspaceBase(ws)
  if (wsLib) return wsLib
  const found = discover()
  if (found.length === 1) {
    return { name: found[0].name, base: path.dirname(found[0].nodekb), nodekb: found[0].nodekb, origin: found[0].origin }
  }
  if (found.length > 1) {
    throw new Error(
      `未指定库（工作区根没有 .nodekb，但发现 ${found.length} 个）：${found.map((r) => r.name).join('、')}\n` +
        `用 kb 参数选一个，或把库放到工作区根的 .nodekb。`,
    )
  }
  if (registries.size === 1) {
    const [[only, entry]] = [...registries.entries()]
    const base = baseDirOf(entry.path)
    const nodekb = path.join(base, '.nodekb')
    if (isDir(nodekb)) return { name: only, base, nodekb, origin: entry.registry }
  }
  if (registries.size > 1) {
    throw new Error(
      `未指定库（工作区没有 .nodekb）。已注册: ${[...registries.keys()].join(', ')}；用 kb 参数选一个。`,
    )
  }
  throw new Error(
    `没有可用库：工作区 ${ws} 下没有 .nodekb，注册表里也没有库。\n` +
      `在项目里建 .nodekb/ 并放 md 文件即可（folder/文件/## 标题都会自动变成节点）；` +
      `技能自带的知识库放在 .dsh/skills/<技能名>/.nodekb/ 也会被自动发现。`,
  )
}

/** 列出可用库（不解析内容，避免一次拖动整库）
 *  scope='workspace' 时只回「真的在当前工作区里」的库（发现的 + 注册表里路径落在工作区内的），
 *  面板用它做「知识库选择只显示当前工作区的库」；全局注册表项不再混进来。
 *  注册项可以写 `hidden: true`：仍然能按名字解析（兼容老文档里的 kb="filmmeasure"），
 *  但不进任何列表——面板里不显示，相当于「只保留别名」。
 */
export function listLibraries({ workspace, config, scope, includeHidden = false } = {}) {
  const ws = path.resolve(workspace || process.cwd())
  // config.registries 是「额外」路径，不是「替代」：否则项目里的 kb_registry.json
  // （kb_register 写的那份）永远读不到，登记完立刻就不认。
  const cfgRegs = (config && config.registries) || []
  const regPaths = [...cfgRegs, ...defaultRegistryPaths(ws).filter((p) => !cfgRegs.includes(p))]
  const registries = loadRegistries(regPaths, config && config.libraries)
  const rows = []
  const byNodekb = new Map() // nodekb -> row（别名要并到同一行）
  for (const r of discoverLibraries(ws, { exclude: config && config.exclude })) {
    const row = { name: r.name, path: path.dirname(r.nodekb), exists: true, origin: r.origin, aliases: [] }
    rows.push(row)
    byNodekb.set(r.nodekb, row)
  }
  for (const [name, entry] of registries) {
    // hidden 的登记默认不进列表（「只保留别名」的老用法）；显式 includeHidden 时才按普通项列出，
    // 那时也不并进别名——否则「includeHidden 才列出 hidden 项」永远列不出来。
    if (entry.hidden && !includeHidden) continue
    const base = baseDirOf(entry.path)
    const nodekb = path.join(base, '.nodekb')
    const same = byNodekb.get(nodekb)
    // 一个库两套名字（发现名 + 注册名）时并到同一行：只报发现出来的那套，
    // 用户按注册名 `kb=` 能用的库却在 list 里看不见。
    if (same && !(entry.hidden && includeHidden)) {
      if (name !== same.name && !same.aliases.includes(name)) same.aliases.push(name)
      continue
    }
    // 工作区视图只保留「路径位于工作区内」的注册项，否则一个全局注册表会污染所有工作区
    if (scope === 'workspace' && !isInside(base, ws)) continue
    const row = { name, path: base, exists: isDir(nodekb), origin: entry.registry, aliases: [] }
    rows.push(row)
    if (row.exists) byNodekb.set(nodekb, row)
  }
  return rows
}

/**
 * 把一个库登记进**项目自己**的 kb_registry.json（`<workspace>/kb_registry.json`）。
 * 不写全局注册表、不改 profile 配置：登记随项目走，换人 clone 下来就在，
 * 也不会像全局注册表那样把 A 项目的库漏进 B 项目的选择器。
 */
export function writeProjectRegistry({ workspace, name, dir, hidden = false }) {
  const ws = path.resolve(workspace)
  const file = path.join(ws, 'kb_registry.json')
  let data = {}
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) data = parsed
  } catch {
    data = {}
  }
  if (!data.libraries || typeof data.libraries !== 'object' || Array.isArray(data.libraries)) data.libraries = {}
  const entry = { path: path.resolve(dir) }
  if (hidden) entry.hidden = true
  const replaced = !!data.libraries[name]
  data.libraries[name] = entry
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n', 'utf8')
  return { file, name, path: entry.path, replaced }
}

const REGISTRY_FILE_MODE = 0o600
const REGISTRY_DIR_MODE = 0o700

function isPlainObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}

function sameDir(a, b) {
  const ra = path.resolve(a)
  const rb = path.resolve(b)
  return process.platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb
}

/**
 * 建好父目录并收紧权限：只给新建目录、默认状态目录（~/.dsh/nodekb）和注册表文件设私有 mode，
 * 不动其它已存在的无关目录。
 */
function ensureRegistryParent(file) {
  const dir = path.dirname(file)
  const missing = []
  let cur = dir
  while (cur && !fs.existsSync(cur)) {
    missing.push(cur)
    const parent = path.dirname(cur)
    if (parent === cur) break
    cur = parent
  }
  for (const d of missing.reverse()) {
    fs.mkdirSync(d, { mode: REGISTRY_DIR_MODE })
    fs.chmodSync(d, REGISTRY_DIR_MODE)
  }
  if (sameDir(dir, path.dirname(defaultGlobalRegistryPath()))) {
    fs.chmodSync(dir, REGISTRY_DIR_MODE)
  }
}

/**
 * 写入**用户全局**注册表（默认 `~/.dsh/nodekb/registry.json`）。
 *
 * 与项目登记不同，全局表被所有工作区读取，所以这里只创建/追加：
 *   - 首次写入建立 {"libraries":{name:{path,hidden?}}}；
 *   - 完全相同的 name/path/hidden 再登记 = 幂等，不动文件字节与 mtime；
 *   - 同名但 path 或 hidden 不同 = 冲突，拒绝覆盖；
 *   - 保留其它条目、hidden 标志与未知顶层字段；
 *   - 坏 JSON、数组、libraries 非对象等无法安全合并的形状一律 fail closed。
 */
export function writeGlobalRegistry({ name, dir, hidden = false, file } = {}) {
  const target = path.resolve(file || defaultGlobalRegistryPath())
  const base = baseDirOf(dir)
  const wantHidden = hidden === true
  let raw = null
  try {
    raw = fs.readFileSync(target, 'utf8')
  } catch (e) {
    if (!e || e.code !== 'ENOENT') {
      throw new Error(`全局注册表无法解析，拒绝改写: ${target}（先手动修好或移走它）`)
    }
  }
  let data = { libraries: {} }
  if (raw !== null) {
    let parsed
    try {
      parsed = JSON.parse(raw)
    } catch {
      throw new Error(`全局注册表无法解析，拒绝改写: ${target}（先手动修好或移走它）`)
    }
    if (!isPlainObject(parsed) || !isPlainObject(parsed.libraries)) {
      throw new Error(`全局注册表结构无法安全合并，拒绝改写: ${target}（顶层必须是对象，且 libraries 必须是对象）`)
    }
    data = parsed
  }
  const libs = data.libraries
  if (Object.prototype.hasOwnProperty.call(libs, name)) {
    const info = libs[name]
    if (!isPlainObject(info) || typeof info.path !== 'string' || !info.path) {
      throw new Error(`全局注册表里同名项「${name}」无法识别，拒绝覆盖: ${target}`)
    }
    const existingDir = baseDirOf(info.path)
    const existingHidden = info.hidden === true
    if (!sameDir(existingDir, base) || existingHidden !== wantHidden) {
      throw new Error(
        `全局登记已有同名库「${name}」，拒绝覆盖: ${target}\n` +
          `已有: ${existingDir}（hidden: ${existingHidden}）\n` +
          `本次: ${base}（hidden: ${wantHidden}）\n` +
          `要改这条登记请先手动编辑该文件。`,
      )
    }
    // 完全相同：幂等返回；字节与 mtime 不动，只收紧默认状态目录/文件权限。
    ensureRegistryParent(target)
    fs.chmodSync(target, REGISTRY_FILE_MODE)
    return { file: target, name, path: base, hidden: wantHidden, global: true, written: false }
  }
  const entry = { path: base }
  if (wantHidden) entry.hidden = true
  Object.defineProperty(libs, name, { value: entry, writable: true, enumerable: true, configurable: true })
  ensureRegistryParent(target)
  fs.writeFileSync(target, JSON.stringify(data, null, 2) + '\n', { encoding: 'utf8', mode: REGISTRY_FILE_MODE })
  fs.chmodSync(target, REGISTRY_FILE_MODE)
  return { file: target, name, path: base, hidden: wantHidden, global: true, written: true }
}
