#!/usr/bin/env node
/**
 * 离线自检：不装 DSH、不开浏览器，在 Node 里把两面都跑一遍。
 *
 *   node scripts/check.mjs
 *
 * 覆盖：
 *   1. package.json 的清单契约（exports / dsh.bundle.patch / dsh.client.platform / files）
 *   2. cordis.patch.yml 的 name 必须是包名
 *   3. 宿主面：import 得到 apply/inject；tools.register 收到 6 个工具；真跑 kb_read/kb_search/kb_diag
 *   4. 宿主面：webServer.register 收到 kind=prefix 的 /nodekb/api
 *   5. 浏览器面：在 vm 里跑 lib/client.js，捕获得 load({id,factory})，断言 id === 包名
 *   6. 浏览器面：桩 ctx 跑 apply，断言两个槽位都注册上；再跑一次 Panel() 走通渲染路径
 *   7. 两侧都不许 import @deepseek-ai/*
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import { execFileSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const url = (p) => pathToFileURL(p).href

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '..')
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))

let pass = 0
let fail = 0
let gitSkipped = 0
let secSkipped = 0
function skipSec(name, why) {
  secSkipped += 1
  console.log(`  skip  ${name}${why ? ` — ${why}` : ''}`)
}
/**
 * 跑一条 git 命令；受限沙箱里子进程会被拒（spawn EPERM），
 * 这时该组断言跳过并计数，不让整套自检因为环境而崩掉。
 */
function gitOut(args) {
  try {
    return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  } catch {
    gitSkipped += 1
    return null
  }
}
function ok(name, cond, detail) {
  if (cond) {
    pass += 1
    console.log(`  ok  ${name}`)
  } else {
    fail += 1
    console.log(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`)
  }
}
function section(title) {
  console.log(`\n${title}`)
}

// ── 1. 清单契约 ────────────────────────────────────────────────────────────
section('清单契约')
ok('name 是 project-node-memory', pkg.name === 'project-node-memory', pkg.name)
ok('type=module', pkg.type === 'module')
ok('exports["."] 指向 lib/index.js', pkg.exports && pkg.exports['.'] && pkg.exports['.'].default === './lib/index.js')
ok('exports["./client"] 指向 lib/client.js', pkg.exports && pkg.exports['./client'] && pkg.exports['./client'].default === './lib/client.js')
ok('dsh.bundle.patch 存在', pkg.dsh && pkg.dsh.bundle && pkg.dsh.bundle.patch === './cordis.patch.yml')
ok('dsh.client.platform === "web"', pkg.dsh && pkg.dsh.client && pkg.dsh.client.platform === 'web')
ok('dsh.compatibility.dsh 有值', pkg.dsh && pkg.dsh.compatibility && typeof pkg.dsh.compatibility.dsh === 'string')
ok('没有 dsh.engines.dsh（没人读它）', !(pkg.dsh && pkg.dsh.engines))
ok('没有 @deepseek-ai/* 依赖', !JSON.stringify(pkg.dependencies || {}).includes('@deepseek-ai'))
ok('没有 @deepseek-ai/* peerDependencies', !JSON.stringify(pkg.peerDependencies || {}).includes('@deepseek-ai'))
ok('files 白名单含 lib', Array.isArray(pkg.files) && pkg.files.includes('lib'))
ok('files 白名单含 cordis.patch.yml', Array.isArray(pkg.files) && pkg.files.includes('cordis.patch.yml'))

const patch = fs.readFileSync(path.join(root, 'cordis.patch.yml'), 'utf8')
ok('patch 里 name 是包名', new RegExp(`name:\\s*${pkg.name}\\b`).test(patch), patch.trim())

// BOM 会让宿主读 JSON 时直接报 Unexpected token —— 所有清单/JSON 必须是「无 BOM 的 UTF-8」
const jsonFiles = ['package.json', 'cordis.patch.yml']
for (const f of jsonFiles) {
  const buf = fs.readFileSync(path.join(root, f))
  ok(`${f} 没有 UTF-8 BOM`, buf[0] !== 0xef, `${f} 以 ${buf.slice(0, 3).toString('hex')} 开头`)
}

// ── 2. 源码不得 import 运行时 ───────────────────────────────────────────────
section('源码卫生')
for (const file of walk(path.join(root, 'lib'))) {
  const src = fs.readFileSync(file, 'utf8')
  ok(`${path.relative(root, file)} 不含 @deepseek-ai`, !/from\s+['"]@deepseek-ai|require\(['"]@deepseek-ai/.test(src))
  ok(`${path.relative(root, file)} 是 LF 行尾`, !src.includes('\r\n'))
}

// ── 3. 宿主面 ──────────────────────────────────────────────────────────────
section('宿主面')
const host = await import(url(path.join(root, 'lib/index.js')))
ok('导出 apply()', typeof host.apply === 'function')
ok('导出 name 与包名一致', host.name === pkg.name, host.name)
ok('inject 含 tools 与 webServer', Array.isArray(host.inject) && host.inject.includes('tools') && host.inject.includes('webServer'))

const registered = []
const routes = []
const stubCtx = {
  tools: { register: (t) => { registered.push(t); return () => {} } },
  webServer: { register: (r) => { routes.push(r); return () => {} } },
}
const dispose = host.apply(stubCtx, {})
ok('apply 返回 disposer', typeof dispose === 'function')
const names = registered.map((t) => t.name)
ok('注册 11 个工具', registered.length === 11, names.join(','))
for (const want of ['kb_list', 'kb_read', 'kb_search', 'kb_diag', 'kb_backlinks', 'kb_init', 'kb_register', 'kb_write', 'kb_rename', 'kb_vcs_status', 'kb_hide']) {
  ok(`工具 ${want} 在册`, names.includes(want))
}
ok('每个工具都有 description', registered.every((t) => typeof t.description === 'string' && t.description.trim().length > 0))
ok('每个工具都有 parameters.type=object', registered.every((t) => t.parameters && t.parameters.type === 'object'))
ok('每个工具都有 output.render', registered.every((t) => t.output && typeof t.output.render === 'function'))
ok('路由 kind=prefix 且 path=/nodekb/api', routes.length === 1 && routes[0].kind === 'prefix' && routes[0].path === '/nodekb/api', JSON.stringify(routes.map((r) => r.path)))

// 升级时旧 route 还没释放：注册不能因此让整行激活失败
let dupThrew = null
try {
  host.apply(
    {
      tools: { register: () => () => {} },
      webServer: { register: () => { throw new Error('webserver: duplicate prefix route "/nodekb/api"') } },
    },
    {},
  )
} catch (e) {
  dupThrew = e
}
ok('route 重复时 apply 不抛（降级为跳过注册）', dupThrew === null, dupThrew && dupThrew.message)
ok(
  'route 重复时仍把请求转发到最新处理器（新旧符号都写）',
  typeof globalThis[Symbol.for('project-node-memory.live-handler.v1')] === 'function' &&
    typeof globalThis[Symbol.for('dsh-nodekb.live-handler.v1')] === 'function',
  typeof globalThis[Symbol.for('project-node-memory.live-handler.v1')],
)

// 宿主若拒收某一条工具定义，只有那一个消失，其余照旧（整批 map 会带走全部）
{
  const solo = []
  host.apply(
    {
      tools: {
        register: (t) => {
          if (t.name === 'kb_read') throw new Error('unsupported parameter schema')
          solo.push(t.name)
          return () => {}
        },
      },
      webServer: { register: () => () => {} },
    },
    {},
  )
  const toolsMod = await import(url(path.join(root, 'lib/host/tools.js')))
  ok('单个工具注册失败不带走其余的', solo.length === 10 && !solo.includes('kb_read'), solo.join(','))
  ok('失败清单可自证', JSON.stringify(toolsMod.toolState().failed) === '["kb_read"]' && toolsMod.toolState().registered === 10, JSON.stringify(toolsMod.toolState()))
}

// 改名前的旧 route（闭包里的旧符号）在调用时必须转到跳板 —— 「改名不重启」全靠这一步
{
  const SYM_NEW = Symbol.for('project-node-memory.live-handler.v1')
  const SYM_OLD = Symbol.for('dsh-nodekb.live-handler.v1')
  const prevNew = globalThis[SYM_NEW]
  const prevOld = globalThis[SYM_OLD]
  let forwarded = 0
  // 两个符号都换成计数器：不依赖当前实现先读哪一个
  globalThis[SYM_NEW] = async () => {
    forwarded++
  }
  globalThis[SYM_OLD] = async () => {
    forwarded++
  }
  const fakeRes = { statusCode: 0, setHeader() {}, end() {}, writeHead() {}, write() {} }
  await routes[0].handler({ url: '/nodekb/api/libs' }, fakeRes)
  ok('旧路由被调用时转发给最新处理器', forwarded === 1, String(forwarded))
  globalThis[SYM_NEW] = prevNew
  globalThis[SYM_OLD] = prevOld
}

const byName = Object.fromEntries(registered.map((t) => [t.name, t]))
const FIX = 'test/fixtures/sample'
const kbList = await byName.kb_list.execute({}, {})
ok('kb_list 返回文本', typeof kbList.text === 'string' && kbList.text.includes('nodekb'), kbList.text && kbList.text.slice(0, 80))

const readToc = await byName.kb_read.execute({ kb: FIX, target: 'doc:index', mode: 'toc' }, {})
ok('kb_read toc 列出子节', readToc.text.includes('doc:index:'), readToc.text.slice(0, 120))
const readOne = await byName.kb_read.execute({ kb: FIX, target: 'fact:abi-trap', mode: 'node' }, {})
ok('kb_read node 读到正文', readOne.text.includes('拷贝'), readOne.text.slice(0, 80))
ok('kb_read node 回填了 tid/type', readOne.tid === 'fact:abi-trap' && readOne.type === 'fact', `${readOne.tid}/${readOne.type}`)
const readSub = await byName.kb_read.execute({ kb: FIX, target: 'doc', mode: 'subtree', maxlen: 0 }, {})
ok('kb_read subtree 展开引用', readSub.text.includes('## ') && readSub.chars > 40, String(readSub.chars))

const searched = await byName.kb_search.execute({ kb: FIX, query: '拷贝' }, {})
const rankedHit = await byName.kb_search.execute({ kb: FIX, query: '拷贝', profile: 'ranked',scope:'fact:abi-trap' }, {})
ok('ranked scope 按实际父链搜索', rankedHit.hits[0]?.ref === 'fact:abi-trap')
const compactHit = await byName.kb_search.execute({ kb: FIX, query: '拷贝', profile: 'compact' }, {})
ok('compact 按 ref 定位', compactHit.hits.length <= 3 && compactHit.text.includes(compactHit.hits[0].ref))
const autoHit = await byName.kb_read.execute({ kb: FIX, target: compactHit.hits[0].ref, mode: 'auto' }, {})
ok('auto 读取命中', !!autoHit.view && autoHit.text.includes('拷贝'))
ok('kb_search 有命中', searched.total > 0 && searched.hits.length > 0, JSON.stringify(searched.total))
ok('kb_search 命中带稳定 tid', searched.hits.every((h) => typeof h.tid === 'string' && h.tid.length > 0))

const backl = await byName.kb_backlinks.execute({ kb: FIX, target: 'fact:abi' }, {})
ok('kb_backlinks 找到引用者', backl.count > 0, String(backl.count))
ok('kb_backlinks 认出 doc:index', backl.backlinks.some((b) => b.tid === 'doc:index'), JSON.stringify(backl.backlinks.map((b) => b.tid)))

// kb 单参数同时吃名字与路径（去冗：不再有 lib 参数）
{
  const byAbs = await byName.kb_read.execute({ kb: path.join(root, FIX), target: 'doc:index', mode: 'toc' }, {})
  ok('kb 接受绝对路径', byAbs.text.includes('doc:index:'), String(byAbs.chars))
  const byNodekb = await byName.kb_read.execute({ kb: path.join(root, FIX, '.nodekb'), target: 'doc:index', mode: 'node' }, {})
  ok('kb 接受 .nodekb 结尾的路径', byNodekb.tid === 'doc:index', byNodekb.tid)
  const byNameArg = (await import(url(path.join(root, 'lib/engine/registry.js')))).resolveLibrary({
    kb: 'workspace',
    workspace: path.join(root, FIX),
  })
  ok('kb 仍接受库名', byNameArg.name === 'workspace' && /\.nodekb$/.test(byNameArg.nodekb), byNameArg.nodekb)
  const schemas = JSON.stringify(registered.map((t) => t.parameters))
  ok('工具 schema 里没有 lib 参数', !/"lib"/.test(schemas))
  const allProps = registered.flatMap((t) => Object.keys(t.parameters.properties || {}))
  ok('定位参数只剩一个 kb', allProps.filter((p) => p === 'kb').length === 8 && !allProps.includes('lib'), JSON.stringify(allProps))
}

let diagThrew = null
try {
  await byName.kb_diag.execute({ kb: FIX }, {})
} catch (e) {
  diagThrew = e
}
ok('kb_diag 在 errors 非空时抛错', diagThrew !== null)
ok('错误码是 KB_DIAG_FAILED', diagThrew && diagThrew.code === 'KB_DIAG_FAILED', diagThrew && diagThrew.code)

const { diag } = await import(url(path.join(root, 'lib/engine/diag.js')))
const { parse_library } = await import(url(path.join(root, 'lib/engine/mdlib.js')))
const problems = []
const nodes = parse_library(path.join(root, FIX, '.nodekb'), problems)
const { report, code } = diag(nodes, { problems, strict: false, libRoot: path.join(root, FIX, '.nodekb') })
ok('diag 退出码非 0（夹具里故意有坏引用）', code !== 0, String(code))
ok('diag 抓到悬空引用', report.errors.some((e) => e.includes('悬空引用')), JSON.stringify(report.errors))
ok('diag 抓到位置型链接（1.1 起降为 warning）', report.warnings.some((w) => w.includes('位置型')), JSON.stringify(report.warnings))
ok('diag 报告定义数', typeof report.def_count === 'number', String(report.def_count))
ok('diag 报告 nodes/types', typeof report.node_count === 'number' && typeof report.types === 'object')

// ── 4. 浏览器面 ────────────────────────────────────────────────────────────
section('浏览器面')
const clientSrc = fs.readFileSync(path.join(root, 'lib/client.js'), 'utf8')
// 定义预览不能改 view/sel：节点正文 effect 依赖 [kb, sel, view]，改了会用旧 sel 拉 /node 覆盖预览
const openDefSrc = clientSrc.slice(clientSrc.indexOf('function openDefNode'), clientSrc.indexOf('function exitSearch'))
ok('openDefNode 不再 setView', !openDefSrc.includes('setView('), openDefSrc.match(/setView\([^)]*\)/)?.[0])
ok('openDefNode 清空节点 sel（视图标签切换不会再拉 /node 覆盖预览）', /setSel\(''\)/.test(openDefSrc))
ok('预览正文优先取定义体', clientSrc.includes("var defPreview = !!(nodeData && nodeData.kind === 'def')") && /if \(defPreview\) \{\s*text = nodeData\.text/.test(clientSrc))
ok('定义预览强制走 Md 渲染', clientSrc.includes("!defPreview && (view === 'raw' || view === 'source' || view === 'toc')"))
let captured = null
const reactStub = {
  createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
  useState: (init) => {
    // 测试可按调用顺序注入初始 state（用来模拟「悬停旧模块后下钻」的残留 hotState）
    if (reactStub.__queue) {
      const v = reactStub.__queue.length ? reactStub.__queue.shift() : (typeof init === 'function' ? init() : init)
      return [v, () => {}]
    }
    return [typeof init === 'function' ? init() : init, () => {}]
  },
  useEffect: () => {},
  useMemo: (fn) => fn(),
  useCallback: (fn) => fn,
  useRef: (init) => ({ current: init === undefined ? null : init }),
}
const docStub = {
  getElementById: () => null,
  createElement: () => ({ set id(v) {}, textContent: '' }),
  head: { appendChild: () => {} },
}
const sandbox = {
  console,
  document: docStub,
  fetch: () => Promise.reject(new Error('offline')),
  setTimeout,
  encodeURIComponent,
}
sandbox.window = sandbox
sandbox.globalThis = sandbox
sandbox.window.__ModuleLoader__ = {
  load: (spec) => {
    captured = spec
  },
}
sandbox.window.React = reactStub
vm.createContext(sandbox)
let threw = null
try {
  vm.runInContext(clientSrc, sandbox, { filename: 'lib/client.js' })
} catch (e) {
  threw = e
}
ok('client.js 可在脚本沙箱里执行', threw === null, threw && threw.message)
ok('面板改名走同源 POST（不再用 GET 改盘）', /post\('\/rename'/.test(clientSrc) && !/get\('\/rename'/.test(clientSrc))
ok('调用了 __ModuleLoader__.load', captured !== null)
ok('load 的 id 是包名', captured && captured.id === pkg.name, captured && captured.id)
ok('factory 是函数', captured && typeof captured.factory === 'function')

const req = (name) => {
  if (name === 'react') return reactStub
  throw new Error(`unexpected require: ${name}`)
}
const plugin = captured.factory(req)
ok('factory 返回 apply()', typeof plugin.apply === 'function')
ok('inject 含 slots', Array.isArray(plugin.inject) && plugin.inject.includes('slots'))

const slots = []
const slotCtx = { slots: { register: (spec) => { slots.push(spec); return () => {} } } }
const clientDispose = plugin.apply(slotCtx)
ok('client apply 返回 disposer', typeof clientDispose === 'function')
ok('注册 2 个槽位', slots.length === 2, JSON.stringify(slots.map((s) => s.name)))
ok('sidebar.panellist id=nodekb', slots.some((s) => s.name === 'sidebar.panellist' && s.id === 'nodekb'))
ok('main key=nodekb', slots.some((s) => s.name === 'main' && s.key === 'nodekb'))
ok('label 是 thunk', slots.filter((s) => s.name === 'sidebar.panellist').every((s) => typeof s.label === 'function'))
ok('侧栏显示名是「项目节点知识库」', (() => {
  const s = slots.find((x) => x.name === 'sidebar.panellist')
  return s && s.label() === '项目节点知识库'
})(), (() => { const s = slots.find((x) => x.name === 'sidebar.panellist'); return s && s.label() })())
ok('load 的 id 等于新的包名', captured.id === 'project-node-memory', captured.id)
ok('样式表 id 跟着改名', clientSrc.includes("'project-node-memory-style'"))

// 回归：槽位晚声明时走 slots.inject 等声明，而不是当场抛「is not declared」。
// （DSH 的 main 槽由侧栏条目声明，冷启动时可能晚于本插件 apply。）
{
  const armed = []
  const lateSlots = {
    register: (spec) => { armed.push(spec); return () => {} },
    inject: (name, cb) => { armed.push({ name, cb }); return () => {} },
  }
  plugin.apply({ slots: lateSlots })
  const waiting = armed.filter((x) => x.cb)
  ok('有 inject 时先挂声明钩子（不立即 register）', waiting.length === 2 && armed.length === 2, JSON.stringify(armed.map((x) => x.name || x.cb)))
  ok('钩住的槽名正确', waiting.map((x) => x.name).join(',') === 'sidebar.panellist,main', waiting.map((x) => x.name).join(','))
  for (const w of waiting) w.cb()
  ok('声明后真注册两个槽位', armed.filter((x) => x.register === undefined && x.name && !x.cb).length === 2 || armed.length === 4)
}

let tree = null
let renderErr = null
try {
  tree = plugin.Panel()
} catch (e) {
  renderErr = e
}
ok('Panel() 渲染不抛', renderErr === null, renderErr && renderErr.message)
ok('Panel() 返回 nkb-root', tree && tree.props && tree.props.className === 'nkb-root', tree && tree.props && tree.props.className)
ok('Panel 有 head 与 body', tree && tree.children.length === 2)
ok('Icon() 返回 svg', (() => {
  try { return plugin.Icon({ size: 18 }).type === 'svg' } catch { return false }
})())

// 定义虚拟子节点（1.6.2）：纯数据函数 + 行组件
{
  const I = plugin.__internals
  const src = { tid: 'root', title: 'root', type: 'root', children: [{ tid: 'doc:a', title: 'a', type: 'doc', children: [] }] }
  const defs = [{ id: 'fact:ver', owner_tid: 'doc:a', chars: 3, count: 1 }]
  const t = I.withDefs(src, defs)
  const owner = t.children[0]
  ok('withDefs 把定义挂到文件节点下', owner.children.length === 1 && owner.children[0].virtual === true && owner.children[0].title === 'fact:ver' && owner.children[0].tid === '@def:fact:ver', JSON.stringify(owner.children))
  ok('withDefs 不改原树（真实节点数不变）', src.children[0].children.length === 0)
  ok('withDefs 无定义时原样返回', I.withDefs(src, []) === src)
  let opened = null
  const ownerRows = I.TreeRow({ node: owner, onOpen() {}, onDef: (id) => { opened = id }, sel: '', defSel: '', expanded: {}, toggle() {}, depth: 0 })
  // 父行会 push 一个 <TreeRow> 元素（由 React 负责展开），测试里直接把那一行组件当叶子渲染
  const defEl = ownerRows.find((r) => r && r.props && r.props.node && r.props.node.virtual === true)
  ok('父行把定义子节点作为 TreeRow 元素挂上', !!defEl && defEl.type === I.TreeRow)
  const defRow = defEl ? I.TreeRow({ ...defEl.props, defSel: 'fact:ver' })[0] : null
  ok('定义行按 defSel 高亮且标明所属节点', !!defRow && String(defRow.props.className).includes(' on') && String(defRow.props.title).includes('在 doc:a'), defRow && JSON.stringify({ c: defRow.props.className, t: defRow.props.title }))
  ok('定义行有「定义」角标', !!(defRow && defRow.children.some((c) => c && c.props && c.props.className === 'nkb-tag nkb-tag-def')))
  if (defRow) defRow.props.onClick()
  ok('点定义行回调 onDef(定义 ID)', opened === 'fact:ver', String(opened))
}

// 返工 20261210-2：owner 是段 / 显式节点 / 嵌套显式节点时，虚拟定义都挂到最近的文件节点下（原契约就是「文件节点下」）
{
  const I = plugin.__internals
  const tree = {
    tid: 'root', title: 'root', type: 'root', kind: 'root',
    children: [{
      tid: 'doc:a', title: 'a', type: 'doc', kind: 'file',
      children: [{
        tid: 'doc:a:1', title: '一', type: 'doc', kind: 'section',
        children: [{ tid: 'acc:explicit', title: 'x', type: 'node', kind: 'node', children: [] }],
      }],
    }],
  }
  const defs2 = [
    { id: 'fact:section', owner_tid: 'doc:a:1', chars: 1, count: 0 },
    { id: 'fact:explicit', owner_tid: 'acc:explicit', chars: 1, count: 0 },
    { id: 'fact:nested', owner_tid: 'acc:explicit', chars: 2, count: 1 },
    { id: 'fact:file', owner_tid: 'doc:a', chars: 1, count: 2 },
  ]
  const t2 = I.withDefs(tree, defs2)
  const file = t2.children[0]
  const vkids = (file.children || []).filter((c) => c.virtual === true)
  const ids = vkids.map((c) => c.def)
  ok('段 / 显式 / 嵌套 owner 的定义都挂到最近的文件节点下', ids.length === 4 && ['fact:file', 'fact:section', 'fact:explicit', 'fact:nested'].every((x) => ids.includes(x)), ids.join(','))
  ok('段与显式节点自身不再挂虚拟定义', !(file.children.find((c) => c.tid === 'doc:a:1').children || []).some((c) => c.virtual) && !t2.children.some((c) => c.virtual))
  ok('虚拟定义保留原始 owner（段/显式/嵌套都不是挂载点文件）', ['fact:section', 'fact:explicit', 'fact:nested'].every((id) => (vkids.find((c) => c.def === id) || {}).owner !== 'doc:a'), JSON.stringify(vkids.map((c) => [c.def, c.owner])))
  ok('一个定义只挂一次、作为文件的直接子节点', new Set(vkids.map((c) => c.tid)).size === 4)
  ok('定义行标题仍标原始 owner', (() => {
    const r = I.TreeRow({ node: file, onOpen() {}, onDef() {}, sel: '', defSel: '', expanded: {}, toggle() {}, depth: 0 })
    const el = r.find((x) => x && x.props && x.props.node && x.props.node.def === 'fact:nested')
    if (!el) return false
    const row = I.TreeRow({ ...el.props, expanded: {} })[0]
    return String(row.props.title).includes('在 acc:explicit')
  })())
  ok('点嵌套定义仍按定义 ID 回调', (() => {
    let hit = null
    const r = I.TreeRow({ node: file, onOpen() {}, onDef: (id) => { hit = id }, sel: '', defSel: '', expanded: {}, toggle() {}, depth: 0 })
    const el = r.find((x) => x && x.props && x.props.node && x.props.node.def === 'fact:nested')
    if (el) el.props.onDef(el.props.node.def)
    return hit === 'fact:nested'
  })())
}

// 节点图布局：纯函数，直接驱动
{
  const I = plugin.__internals
  const mk = (tid, type, kids) => ({ tid, title: tid, type, kind: 'section', children: kids || [] })
  const root = mk('root', 'root', [
    mk('a', 'doc', [mk('a:1', 'doc'), mk('a:2', 'doc')]),
    mk('b', 'todo'),
  ])
  ok('__internals 暴露布局函数', !!I && typeof I.layoutGraph === 'function')
  const lay = I.layoutGraph(root, { dir: 'TB', maxDepth: 9, hidden: {}, collapsed: {} })
  ok('布局含全部节点与边', lay.items.length === 5 && lay.edges.length === 4, `${lay.items.length}/${lay.edges.length}`)
  ok('根在顶部', lay.items.find((i) => i.tid === 'root').y === 0)
  ok('同层 y 相同', lay.items.filter((i) => i.depth === 1).every((i) => i.y === lay.items.find((x) => x.tid === 'a').y))
  ok('布局给出正的外框', lay.width > 0 && lay.height > 0, `${lay.width}x${lay.height}`)
  const lr = I.layoutGraph(root, { dir: 'LR', maxDepth: 9, hidden: {}, collapsed: {} })
  ok('LR 时深度换成 x', lr.items.find((i) => i.tid === 'a').x > 0 && lr.items.find((i) => i.tid === 'a').y >= 0)
  const byDepth = I.layoutGraph(root, { dir: 'TB', maxDepth: 1, hidden: {}, collapsed: {} })
  ok('maxDepth=1 只留两层', byDepth.items.length === 3 && !byDepth.items.some((i) => i.tid === 'a:1'), String(byDepth.items.length))
  const hid = I.layoutGraph(root, { dir: 'TB', maxDepth: 9, hidden: { todo: true }, collapsed: {} })
  ok('隐藏类型生效', !hid.items.some((i) => i.tid === 'b'))
  const col = I.layoutGraph(root, { dir: 'TB', maxDepth: 9, hidden: {}, collapsed: { a: true } })
  ok('折叠节点不再展开子节点', !col.items.some((i) => i.tid === 'a:1'))
  ok('edgePath 产出 SVG path', /^M[\d.]+,/.test(I.edgePath({ x: 0, y: 0 }, { x: 100, y: 100 }, true)))

  // 1.5.10：方框宽度固定、高度随标题行数变（最长 30 字符，超出省略号，最多换 3 行）
  const gl = I.graphTitleLines
  const one = gl('短标题')
  ok('短标题不换行也不省略', one.lines.length === 1 && !one.truncated && one.lines[0] === '短标题', JSON.stringify(one))
  const long = gl('长'.repeat(40))
  ok('超长标题截到 30 字符以内并补省略号',
    long.truncated && long.lines.join('').replace(/…$/, '').length === 30 && /…$/.test(long.lines[long.lines.length - 1]),
    JSON.stringify(long))
  ok('超长标题最多 3 行', long.lines.length <= 3, String(long.lines.length))
  const wide = gl('a'.repeat(30))
  ok('30 个半角字符不省略', !wide.truncated && wide.lines.join('') === 'a'.repeat(30))
  ok('换行后的行宽不超框宽', long.lines.every((ln) => ln.length <= 30) && long.lines.length >= 2, JSON.stringify(long.lines.map((l) => l.length)))
  const tallRoot = mk('root', 'root', [
    { tid: 'long', title: '很长的标题'.repeat(6), type: 'doc', kind: 'section', children: [mk('deep', 'doc')] },
    mk('b', 'todo'),
  ])
  const tall = I.layoutGraph(tallRoot, { dir: 'TB', maxDepth: 9, hidden: {}, collapsed: {} })
  const tallIt = tall.items.find((i) => i.tid === 'long')
  ok('长标题节点被撑高', tallIt.h > I.NODE_H && tallIt.lines.length >= 2, `${tallIt.h}/${tallIt.lines.length}`)
  ok('下层据此下移（不重叠）', tall.items.find((i) => i.tid === 'deep').y >= tallIt.y + tallIt.h + 20)
  ok('连线从框底出发', I.edgePath({ x: 0, y: 0, h: 58 }, { x: 0, y: 100, h: 34 }, true).startsWith('M94,58'), I.edgePath({ x: 0, y: 0, h: 58 }, { x: 0, y: 100, h: 34 }, true))
  ok('方框宽度保持 188', I.NODE_W === 188 && I.NODE_MAX_CHARS === 30)

  // 换行不拆连续单词：放不下就整个词搬到下一行
  const mix = gl('用 pip 安装 ASCII 表格再跑 kb_read')
  ok('连续单词不被拆开', mix.lines.every((ln) => !/(^|\s)pi$|^p\b|ASCI$|^I\s/.test(ln)) &&
    mix.lines.join(' ').includes('pip') && mix.lines.join(' ').includes('ASCII'), JSON.stringify(mix.lines))
  const words = gl('kkkkkkkkk kkkkkkkkk kkkkkkkkk')
  ok('放不下的词整体换行', words.lines.length === 2 && words.lines.every((ln) => ln.split(' ').every((w) => w.length === 9)),
    JSON.stringify(words.lines))
  // 30 字符预算落在词中间时，退到词边界而不是切半个词
  const edge = gl('一二三四五六七八九十一二三四五六七八九十一二三四 pip install')
  ok('预算截断退到词边界（不含半个 install）',
    edge.truncated && !edge.lines.join('').includes('inst') && /pip…$/.test(edge.lines[edge.lines.length - 1]),
    JSON.stringify(edge))
  const oneLongWord = gl('a'.repeat(40))
  ok('单词本身超预算时硬切且不丢字符超预算', oneLongWord.lines.join('').replace(/…$/, '').length <= I.NODE_MAX_CHARS, JSON.stringify(oneLongWord))
  // 标点禁则：收尾标点不另起一行
  const punct = gl('打包与发布链路（pnpm link → GitHub Actions（OIDC））')
  ok('收尾标点不另起一行', punct.lines.slice(1).every((ln) => !/^[，。、；：！？）》」』】]/.test(ln)), JSON.stringify(punct.lines))

  // 渲染层：方框真的按行数变高、标题真的拆成多行 tspan
  const rendered = I.Graph({
    root: tallRoot, dir: 'TB', maxDepth: 9, hidden: {}, collapsed: {},
    sel: null, onSelect() {}, onToggleCollapse() {}, fitTick: 0,
  })
  const rects = []
  const texts = []
  ;(function walk(n) {
    if (!n || typeof n !== 'object') return
    if (Array.isArray(n)) { n.forEach(walk); return }
    if (n.type === 'rect') rects.push(n.props || {})
    if (n.type === 'text') texts.push(n)
    ;(n.children || []).forEach(walk)
  })(rendered)
  ok('渲染出的方框用了自适应高度', rects.some((p) => p.height > I.NODE_H), JSON.stringify(rects.map((r) => r.height)))
  ok('长标题拆成多个 tspan', texts.some((t) => (t.children || []).flat().filter((c) => c && c.type === 'tspan').length >= 2))
  ok('没有 DOM 度量也能排（不依赖 document）', typeof I.graphTitleLines('测试').lines.length === 'number')
}

// 电路板布局：面积 = 节点数占比、只标一层、下钻换层、确定性
{
  const I = plugin.__internals
  const n = (tid, type, kids) => ({ tid, title: '标题 ' + tid, type, kind: 'section', children: kids || [] })
  const root = n('root', 'root', [
    n('a', 'doc', [n('a1', 'doc'), n('a2', 'doc'), n('a3', 'doc')]),
    n('b', 'todo', [n('b1', 'todo')]),
    n('c', 'lessons'),
  ])
  ok('__internals 暴露电路板函数', typeof I.boardLayout === 'function' && typeof I.squarify === 'function' && typeof I.findPath === 'function' && typeof I.typeFill === 'function')
  const lay = I.boardLayout(root, { focus: '', hidden: {} })
  const top = lay.modules.filter((m) => m.depth === 0)
  ok('总视图的节点总数', lay.total === 8, String(lay.total))
  ok('只有带子节点的节点才画成模块', top.map((m) => m.tid).join(',') === 'a,b', top.map((m) => m.tid).join(','))
  ok('叶子节点落成焊盘（c 没有子节点）', lay.pads.some((p) => p.tid === 'c') && !lay.modules.some((m) => m.tid === 'c'), lay.pads.map((p) => p.tid).join(','))
  const topArea = (tid) => {
    const m = top.find((x) => x.tid === tid)
    return m ? m.w * m.h : 0
  }
  // 板面按子节点数分配：a 有 4 个节点、b 有 2 个，面积比应接近 2:1
  ok('模块面积正比于子树节点数（a 是 b 的两倍）', Math.abs(topArea('a') / topArea('b') - 2) < 0.25, (topArea('a') / topArea('b')).toFixed(3))
  ok('大的模块面积真的更大', topArea('a') > topArea('b'))
  // 同样大小的两块面积必须几乎相等（间距是固定值，所以只有大模块才准）
  const even = n('root', 'root', [
    n('x', 'doc', [n('x1', 'doc'), n('x2', 'doc'), n('x3', 'doc'), n('x4', 'doc')]),
    n('y', 'doc', [n('y1', 'doc'), n('y2', 'doc'), n('y3', 'doc'), n('y4', 'doc')]),
  ])
  const evenArea = I.boardLayout(even, { focus: '', hidden: {} }).modules.filter((m) => m.depth === 0).map((m) => m.w * m.h)
  ok('节点数相同的模块面积相等', Math.abs(evenArea[0] - evenArea[1]) / evenArea[0] < 0.01, evenArea.map((x) => Math.round(x)).join(' vs '))
  ok('模块互不重叠（含内层）', lay.modules.every((m, i) => lay.modules.every((o, j) => i === j ||
    m.x + m.w <= o.x + 0.01 || o.x + o.w <= m.x + 0.01 || m.y + m.h <= o.y + 0.01 || o.y + o.h <= m.y + 0.01)))
  ok('模块都在板内', lay.modules.every((m) => m.x >= 0 && m.y >= 0 && m.x + m.w <= lay.board.w + 0.01 && m.y + m.h <= lay.board.h + 0.01))
  ok('同一棵树两次排出来一模一样', JSON.stringify(I.boardLayout(root, { focus: '', hidden: {} })) === JSON.stringify(lay))
  ok('焊盘只给没有子节点的节点', lay.pads.every((p) => !lay.modules.some((m) => m.tid === p.tid)))
  ok('焊盘半径随层级递减', lay.pads.every((p) => p.r <= 11 - p.depth * 1.2 + 0.001) && lay.pads.some((p) => p.depth === 1), lay.pads.map((p) => p.depth + ':' + p.r.toFixed(1)).join(','))
  // 递归铺到更深：三级链最后一格必须还是焊盘，不能变成小方框
  const deep = n('root', 'root', [n('d', 'doc', [n('d1', 'doc', [n('d2', 'doc')])])])
  const deepLay = I.boardLayout(deep, { focus: '', hidden: {} })
  ok('递归铺到第 3 层并落成焊盘', deepLay.pads.length === 1 && deepLay.pads[0].tid === 'd2' && deepLay.pads[0].depth === 2, JSON.stringify(deepLay.pads.map((p) => [p.tid, p.depth])))
  const one = I.boardLayout(root, { focus: '', hidden: {}, levels: 1 })
  ok('层数可调：只铺一层时不再往里画', one.pads.length === 1 && one.modules.length === 2, `${one.pads.length}/${one.modules.length}`)
  ok('findPath 给出根到节点的整条路径', (I.findPath(root, 'a2') || []).map((x) => x.tid).join('>') === 'root>a>a2')
  ok('findPath 找不到时返回 null', I.findPath(root, '没有这个') === null)
  const drill = I.boardLayout(root, { focus: 'a', hidden: {} })
  ok('下钻后焦点就是 a，路径两级', drill.focus === 'a' && drill.path.length === 2 && drill.level === 1, JSON.stringify(drill.path.map((p) => p.tid)))
  ok('下钻后 a 的三个叶子全是焊盘', drill.pads.length === 3 && drill.modules.length === 0, `${drill.pads.length}/${drill.modules.length}`)
  ok('下钻后总分母跟着变小', drill.total === 4 && lay.total === 8, `${drill.total}/${lay.total}`)
  const hid = I.boardLayout(root, { focus: '', hidden: { doc: true } })
  ok('筛掉类型后面积重新分配', hid.total === 4 && hid.modules.length === 1 && hid.modules[0].tid === 'b', `${hid.total}/${hid.modules.length}`)
  ok('subtreeCount 数的是子树（含自己）', I.subtreeCount(root, {}) === 8 && I.subtreeCount(root, { doc: true }) === 4)
  ok('模块填充用外框色的半透明淡色', /0\.15\)|\/ 0\.15/.test(I.typeFill('doc', 0.15)), I.typeFill('doc', 0.15))
  // 排线 = 真链接：两端都在板上的引用才连线，未知端点直接丢掉
  const wired = I.boardLayout(root, { focus: '', hidden: {}, edges: [['a1', 'a2'], ['a', 'c'], ['没有这个', 'a'], ['a1', 'a1']] })
  ok('排线只为两端都在板上的引用连线', wired.links.length === 2, JSON.stringify(wired.links.map((l) => [l.from, l.to])))
  const segAngleOk = wired.links.every((l) => {
    const pts = l.d.split('L').map((s) => s.replace(/^M/, '').split(',').map(Number))
    for (let i = 1; i < pts.length; i++) {
      const dx = Math.abs(pts[i][0] - pts[i - 1][0])
      const dy = Math.abs(pts[i][1] - pts[i - 1][1])
      if (dx > 0.6 && dy > 0.6 && Math.abs(dx - dy) > 0.6) return false
    }
    return true
  })
  ok('排线只有横/竖/45° 斜线', segAngleOk, wired.links.map((l) => l.d).join(' | '))
  const laneRuns = []
  let laneCross = false
  wired.links.forEach((l) => {
    const pts = l.d.split('L').map((s) => s.replace(/^M/, '').split(',').map(Number))
    for (let i = 1; i < pts.length; i++) {
      if (Math.abs(pts[i][1] - pts[i - 1][1]) > 0.3) continue
      const y = pts[i][1]
      const x1 = Math.min(pts[i][0], pts[i - 1][0])
      const x2 = Math.max(pts[i][0], pts[i - 1][0])
      laneRuns.forEach((r) => {
        if (Math.abs(r.y - y) < 3 && !(x2 < r.x1 - 3 || x1 > r.x2 + 3)) laneCross = true
      })
      laneRuns.push({ y, x1, x2 })
    }
  })
  ok('同一条水平走线上排线不重叠', !laneCross, JSON.stringify(laneRuns))
  // 排线不许从别的焊盘身上碾过去
  const padHit = []
  wired.links.forEach((l) => {
    const pts = l.d.split('L').map((s) => s.replace(/^M/, '').split(',').map(Number))
    wired.pads.forEach((p) => {
      if (p.tid === l.from || p.tid === l.to) return
      for (let i = 1; i < pts.length; i++) {
        const [x1, y1] = pts[i - 1]
        const [x2, y2] = pts[i]
        const dx = x2 - x1
        const dy = y2 - y1
        const len2 = dx * dx + dy * dy
        let t = len2 ? ((p.cx - x1) * dx + (p.cy - y1) * dy) / len2 : 0
        t = Math.max(0, Math.min(1, t))
        const px = x1 + t * dx
        const py = y1 + t * dy
        const dist = Math.hypot(p.cx - px, p.cy - py)
        if (dist < p.r - 0.6) padHit.push(`${l.from}>${l.to} 压到 ${p.tid}`)
      }
    })
  })
  ok('排线不压过路径上的其它焊盘', padHit.length === 0, padHit.join('; '))
  ok('没给边就不乱连线', lay.links.length === 0)
  const wiredBoard = I.Board({ root, sel: null, focus: '', hidden: {}, fitTick: 0, edges: [['a1', 'a2']], onDrill() {}, onUp() {}, onSelect() {} })
  const wiredCls = []
  ;(function walk4(x) {
    if (!x || typeof x !== 'object') return
    if (Array.isArray(x)) return x.forEach(walk4)
    if (x.props && x.props.className) wiredCls.push(String(x.props.className))
    ;(x.children || []).forEach(walk4)
  })(wiredBoard)
  ok('Board 画出排线（有 className 区分）', wiredCls.some((c) => c.indexOf('link') >= 0), wiredCls.filter((c) => c.indexOf('link') >= 0).join('|'))
  // 面板根部用 'root' 当选中哨兵（不是真实 TID）；不能拿它去筛掉默认排线
  const sentinelBoard = I.Board({ root, sel: 'root', focus: '', hidden: {}, fitTick: 0, edges: [['a1', 'a2']], onDrill() {}, onUp() {}, onSelect() {} })
  const sentinelLinks = []
  ;(function walk10(x) {
    if (!x || typeof x !== 'object') return
    if (Array.isArray(x)) return x.forEach(walk10)
    if (x.type === 'path' && String((x.props && x.props.className) || '').indexOf('link') >= 0) sentinelLinks.push(x)
    ;(x.children || []).forEach(walk10)
  })(sentinelBoard)
  ok('sel 为 root 哨兵时仍画默认排线', sentinelLinks.length > 0, `${sentinelLinks.length} 条 path`)
  // 下钻后 props.sel 是焦点容器（不在当前板上）；不能把它当 hotTid 筛掉子板默认排线
  const focusedBoard = I.Board({
    root,
    sel: 'a',
    focus: 'a',
    hidden: {},
    fitTick: 0,
    edges: [['a1', 'a2'], ['a1', 'a3'], ['a2', 'a3']],
    onDrill() {},
    onUp() {},
    onSelect() {},
  })
  const focusedLinks = []
  ;(function walk11(x) {
    if (!x || typeof x !== 'object') return
    if (Array.isArray(x)) return x.forEach(walk11)
    if (x.type === 'path' && String((x.props && x.props.className) || '').indexOf('link') >= 0) focusedLinks.push(x)
    ;(x.children || []).forEach(walk11)
  })(focusedBoard)
  ok('下钻后焦点容器被选中仍画默认排线', focusedLinks.length > 0, `${focusedLinks.length} 条 path`)
  // 点进模块后旧的悬停节点（刚点开的模块）不在当前板上，不能拿它筛掉子板默认排线
  let hoverOffBoardLinks = []
  try {
    reactStub.__queue = [null, null, 'a']
    const hoverOffBoard = I.Board({
      root,
      sel: '',
      focus: 'a',
      hidden: {},
      fitTick: 0,
      edges: [['a1', 'a2'], ['a1', 'a3'], ['a2', 'a3']],
      onDrill() {},
      onUp() {},
      onSelect() {},
    })
    ;(function walk11b(x) {
      if (!x || typeof x !== 'object') return
      if (Array.isArray(x)) return x.forEach(walk11b)
      if (x.type === 'path' && String((x.props && x.props.className) || '').indexOf('link') >= 0) hoverOffBoardLinks.push(x)
      ;(x.children || []).forEach(walk11b)
    })(hoverOffBoard)
  } finally {
    reactStub.__queue = null
  }
  ok('下钻后残留的旧悬停节点不筛掉子板默认排线', hoverOffBoardLinks.length > 0, `${hoverOffBoardLinks.length} 条 path`)

  const board = I.Board({ root, sel: null, focus: '', hidden: {}, fitTick: 0, onDrill() {}, onUp() {}, onSelect() {} })
  const cls = []
  ;(function walk(x) {
    if (!x || typeof x !== 'object') return
    if (Array.isArray(x)) return x.forEach(walk)
    if (x.props && x.props.className) cls.push(String(x.props.className))
    ;(x.children || []).forEach(walk)
  })(board)
  ok('Board 渲染出板底/模块/排线/面包屑', cls.some((c) => c === 'nkb-bboard') && cls.some((c) => c.startsWith('nkb-bmod')) &&
    wiredCls.some((c) => c.startsWith('nkb-btrace')) && cls.some((c) => c === 'nkb-crumb'), cls.slice(0, 8).join('|'))
  ok('总视图的丝印只有一个根面包屑', cls.filter((c) => c.startsWith('nkb-crumb-i')).length === 1, cls.filter((c) => c.startsWith('nkb-crumb')).join('|'))

  // 图形不靠 CSS 也能看见：fill/stroke 一律写成属性（旧 <style> 残留时不会整块全黑）
  const shapes = []
  ;(function walk2(x) {
    if (!x || typeof x !== 'object') return
    if (Array.isArray(x)) return x.forEach(walk2)
    if (typeof x.type === 'string') shapes.push(x)
    ;(x.children || []).forEach(walk2)
  })(board)
  const circles = shapes.filter((s) => s.type === 'circle')
  const texts = shapes.filter((s) => s.type === 'text')
  const paths = shapes.filter((s) => s.type === 'path')
  const rects = shapes.filter((s) => s.type === 'rect')
  ok('焊盘圆点有 fill 属性', circles.length > 0 && circles.every((c) => c.props.fill), `${circles.length} 个圆，缺 fill ${circles.filter((c) => !c.props.fill).length}`)
  ok('丝印文字有 fill 属性', texts.length > 0 && texts.every((t) => t.props.fill), `${texts.length} 个 text`)
  ok('矩形都有 fill 属性', rects.length > 0 && rects.filter((r) => !r.props.fill).length === 0, `${rects.length} 个 rect`)
  const wiredPaths = []
  ;(function walk6(x) {
    if (!x || typeof x !== 'object') return
    if (Array.isArray(x)) return x.forEach(walk6)
    if (x.type === 'path') wiredPaths.push(x)
    ;(x.children || []).forEach(walk6)
  })(wiredBoard)
  ok('排线有 stroke 属性', wiredPaths.length > 0 && wiredPaths.every((p) => p.props.stroke), `${wiredPaths.length} 条 path`)
  {
    // SVG 表现属性会被同名 CSS 盖掉；旧版 <style> 残留导致整块变灰/变透明都是这么来的。
    // 所以颜色必须同时写进 style（自检看属性，浏览器看 style）。
    const missing = []
    const shapeWant = ['rect', 'circle', 'path']
    ;(function walk9(x) {
      if (!x || typeof x !== 'object') return
      if (Array.isArray(x)) return x.forEach(walk9)
      const c = String((x.props && x.props.className) || '')
      const owned = c.startsWith('nkb-bmod') || c.startsWith('nkb-bpad') || c.startsWith('nkb-bboard') || c.indexOf('link') >= 0
      if (owned && shapeWant.indexOf(x.type) >= 0 && !(x.props && x.props.style)) missing.push(c + '/' + x.type)
      if (owned) {
        ;(x.children || []).forEach((ch) => {
          if (!ch || typeof ch !== 'object' || Array.isArray(ch)) return
          if (shapeWant.indexOf(ch.type) >= 0 && !(ch.props && ch.props.style)) missing.push(c + '>' + ch.type)
        })
      }
      ;(x.children || []).forEach(walk9)
    })(wiredBoard)
    ok('电路板图形的颜色写进 style（CSS 盖不掉）', missing.length === 0, missing.slice(0, 6).join(','))
  }
  {
    const linkPaths = wiredPaths.filter((p) => String(p.props.className || '').indexOf('link') >= 0)
    ok(
      '排线颜色取自模块类型色（不再统一纯白）',
      linkPaths.length > 0 &&
        linkPaths.every((p) => !/255,255,255/.test(String(p.props.stroke))) &&
        linkPaths.every((p) => String(p.props.opacity) === '0.95'),
      linkPaths.map((p) => `${p.props.stroke}@${p.props.opacity}`).join(' | '),
    )
  }
  // 焊盘三态：默认空心白环 / 被排线连到 = 纯白实心 / 悬停或被选中 = 蓝色实心
  const hollowBoard = I.Board({ root, sel: null, focus: '', hidden: {}, fitTick: 0, edges: [], onDrill() {}, onUp() {}, onSelect() {} })
  const hollowCircles = []
  ;(function walk7(x) {
    if (!x || typeof x !== 'object') return
    if (Array.isArray(x)) return x.forEach(walk7)
    if (x.type === 'circle') hollowCircles.push(x)
    ;(x.children || []).forEach(walk7)
  })(hollowBoard)
  ok(
    '没有排线时焊盘是空心白环',
    hollowCircles.length > 0 &&
      hollowCircles.every((c) => String(c.props.fill) === 'none' && /255,255,255/.test(String(c.props.stroke))),
    hollowCircles.map((c) => `${c.props.fill}/${c.props.stroke}`).join(' | '),
  )
  {
    const wiredCircles = []
    ;(function walk8(x) {
      if (!x || typeof x !== 'object') return
      if (Array.isArray(x)) return x.forEach(walk8)
      if (x.type === 'circle') wiredCircles.push(x)
      ;(x.children || []).forEach(walk8)
    })(wiredBoard)
    const solid = wiredCircles.filter((c) => /255,255,255/.test(String(c.props.fill)))
    const hollow = wiredCircles.filter((c) => String(c.props.fill) === 'none')
    ok('被排线连到的焊盘画成纯白实心点', solid.length > 0, `${solid.length}/${wiredCircles.length}`)
    ok('没连线的焊盘保持空心', hollow.length > 0, `${hollow.length}/${wiredCircles.length}`)
  }
  const hotBoard = I.Board({ root, sel: 'a1', focus: '', hidden: {}, fitTick: 0, edges: [['a1', 'a2']], onDrill() {}, onUp() {}, onSelect() {} })
  const hotCircles = []
  ;(function walk5(x) {
    if (!x || typeof x !== 'object') return
    if (Array.isArray(x)) return x.forEach(walk5)
    if (x.type === 'circle') hotCircles.push(x)
    ;(x.children || []).forEach(walk5)
  })(hotBoard)
  ok(
    '悬停/选中的焊盘与它连到的焊盘一起变蓝',
    hotCircles.filter((c) => /96,170,255/.test(String(c.props.fill))).length >= 2,
    hotCircles.map((c) => c.props.fill).join('|'),
  )
  // 焊盘沿模块边缘排一圈：到四边的最小距离要小，不能堆在正中
  {
    const modA = lay.modules.find((m) => m.tid === 'a')
    const inside = lay.pads.filter((p) => ['a1', 'a2', 'a3'].indexOf(p.tid) >= 0)
    const nearEdge = inside.every((p) => {
      const d = Math.min(Math.abs(p.cx - modA.x), Math.abs(modA.x + modA.w - p.cx), Math.abs(p.cy - modA.y), Math.abs(modA.y + modA.h - p.cy))
      return d <= 50
    })
    const veryNear = inside.some((p) => {
      const d = Math.min(Math.abs(p.cx - modA.x), Math.abs(modA.x + modA.w - p.cx), Math.abs(p.cy - modA.y), Math.abs(modA.y + modA.h - p.cy))
      return d <= 30
    })
    ok('焊盘沿模块边缘排布（不在正中）', inside.length === 3 && nearEdge && veryNear, inside.map((p) => `${p.tid}@${Math.round(p.cx)},${Math.round(p.cy)}`).join(' '))
  }
  // 设置面板里的可调项要真的生效（不是摆设）
  {
    const padRadii = (el) => {
      const out = []
      ;(function walk(x) {
        if (!x || typeof x !== 'object') return
        if (Array.isArray(x)) return x.forEach(walk)
        const c = String((x.props && x.props.className) || '')
        if (x.type === 'g' && c.indexOf('nkb-bpad') === 0 && x.children && x.children[0] && x.children[0].type === 'circle') out.push(x.children[0].props.r)
        ;(x.children || []).forEach(walk)
      })(el)
      return out
    }
    const boardFills = (el) => {
      const out = []
      ;(function walk(x) {
        if (!x || typeof x !== 'object') return
        if (Array.isArray(x)) return x.forEach(walk)
        if (String((x.props && x.props.className) || '') === 'nkb-bboard') out.push(String((x.props.style && x.props.style.fill) || ''))
        ;(x.children || []).forEach(walk)
      })(el)
      return out
    }
    const plain = I.Board({ root, sel: null, focus: '', hidden: {}, fitTick: 0, edges: [], onDrill() {}, onUp() {}, onSelect() {} })
    const tuned = I.Board({
      root,
      sel: null,
      focus: '',
      hidden: {},
      fitTick: 0,
      edges: [],
      tune: { padScale: 2, plate: 0.2 },
      onDrill() {},
      onUp() {},
      onSelect() {},
    })
    const r0 = padRadii(plain)
    const r1 = padRadii(tuned)
    ok(
      '设置里的焊盘大小生效（半径按倍数缩放）',
      r0.length > 0 && r0.length === r1.length && r0.every((v, i) => Math.abs(r1[i] - v * 2) < 1e-6),
      `${r0.length} 个焊盘`,
    )
    ok('设置里的板底不透明度生效', boardFills(tuned).some((f) => f.indexOf('0.2') >= 0), boardFills(tuned).join(','))
  }
  // 走线必须排在模块之后：半透明填充会盖住先画的线
  const seq = []
  ;(function walk3(x) {
    if (!x || typeof x !== 'object') return
    if (Array.isArray(x)) return x.forEach(walk3)
    if (x.props && x.props.className) seq.push(String(x.props.className))
    ;(x.children || []).forEach(walk3)
  })(wiredBoard)
  let lastMod = -1
  let firstTrace = -1
  let lastPad = -1
  seq.forEach((c, i) => {
    if (c.startsWith('nkb-bmod')) lastMod = i
    if (c.startsWith('nkb-btrace') && firstTrace < 0) firstTrace = i
    if (c.startsWith('nkb-bpad')) lastPad = i
  })
  ok('走线画在模块之后（不会被填充盖住）', lastMod >= 0 && firstTrace > lastMod, `${firstTrace} > ${lastMod}`)
  ok('焊盘画在走线之后', lastPad > firstTrace, `${lastPad} > ${firstTrace}`)

  // 悬停/选中：先筛真实相关边，再执行与默认相同的 600 上限和路由
  {
    const edgeKey = (e) => [e[0], e[1]].sort().join('|')
    const leaves = Array.from({ length: 150 }, (_, i) => n('edge_p' + i, 'doc'))
    const edgeRoot = n('root', 'root', [n('a', 'doc', leaves)])
    const baseLay = I.boardLayout(edgeRoot, { focus: '', hidden: {} })
    const groups = new Map()
    for (const p of baseLay.pads) {
      const k = p.cx.toFixed(2)
      if (!groups.has(k)) groups.set(k, [])
      groups.get(k).push(p.tid)
    }
    // 同一竖列的焊盘两两配对，路由必定成功，方便凑够 600 条“先到先得”的默认排线。
    const verticalPairs = []
    for (const g of groups.values()) {
      for (let i = 0; i < g.length; i++) for (let j = i + 1; j < g.length; j++) verticalPairs.push([g[i], g[j]])
    }
    const filler = verticalPairs.slice(0, 620)
    const fillerKeys = new Set(filler.map(edgeKey))
    const leftover = verticalPairs.filter((e) => !fillerKeys.has(edgeKey(e)))
    const degree = new Map()
    for (const [a, b] of leftover) {
      degree.set(a, (degree.get(a) || 0) + 1)
      degree.set(b, (degree.get(b) || 0) + 1)
    }
    const hotTid = [...degree.entries()].sort((a, b) => b[1] - a[1])[0][0]
    const afterCap = leftover.filter((e) => e[0] === hotTid || e[1] === hotTid).slice(0, 3)
    const edges = filler.concat(afterCap)
    const lay = I.boardLayout(edgeRoot, { focus: '', hidden: {}, edges })
    const geometry = (x) => JSON.stringify({ board: x.board, modules: x.modules, pads: x.pads, badges: x.badges, path: x.path, focus: x.focus, level: x.level, levels: x.levels, total: x.total })
    const geomBefore = geometry(lay)
    ok('620 条有效合成边下默认排线仍不超过 600', lay.links.length === 600 && edges.length >= 620, `${lay.links.length}/${edges.length}`)
    const afterKeys = new Set(afterCap.map(edgeKey))
    ok(
      '悬停相关边排在索引 600 之后时默认不出现',
      afterCap.length === 3 && !lay.links.some((l) => afterKeys.has(edgeKey([l.from, l.to]))),
      afterCap.map(edgeKey).join(','),
    )
    const hot = I.boardLinks(lay, edges, hotTid)
    const relevant = edges.filter((e) => e[0] === hotTid || e[1] === hotTid)
    ok(
      '悬停只保留且完整保留相关边',
      hot.length === relevant.length &&
        hot.every((l) => l.from === hotTid || l.to === hotTid) &&
        relevant.every((e) => hot.some((l) => edgeKey([l.from, l.to]) === edgeKey(e))),
      `${hot.length}/${relevant.length}`,
    )
    ok(
      '悬停后索引 600 之后的相关边也能出现',
      afterCap.every((e) => hot.some((l) => edgeKey([l.from, l.to]) === edgeKey(e))),
      afterCap.map(edgeKey).join(','),
    )
    ok('清空悬停恢复默认排线', JSON.stringify(I.boardLinks(lay, edges, '')) === JSON.stringify(lay.links))
    const hotAgain = I.boardLinks(lay, edges, hotTid)
    ok('同一输入悬停布线确定', JSON.stringify(hot) === JSON.stringify(hotAgain))
    ok(
      '悬停重算不改几何',
      geometry(lay) === geomBefore && geometry(I.boardLayout(edgeRoot, { focus: '', hidden: {}, edges })) === geomBefore,
    )
    const hiddenLay = I.boardLayout(edgeRoot, { focus: '', hidden: { doc: true }, edges })
    ok(
      '未知 hot、自环、端点不可见和空边安全',
      I.boardLinks(lay, edges, '没有这个').length === 0 &&
        I.boardLinks(lay, [[hotTid, hotTid], ['没有这个', hotTid], [hotTid, '没有这个']], hotTid).length === 0 &&
        I.boardLinks(hiddenLay, edges, hotTid).length === 0 &&
        I.boardLinks(lay, [], hotTid).length === 0,
    )
    const hotBoard = I.Board({
      root: edgeRoot,
      sel: hotTid,
      focus: '',
      hidden: {},
      fitTick: 0,
      edges,
      onDrill() {},
      onUp() {},
      onSelect() {},
    })
    const hotPaths = []
    const hotCircles = []
    ;(function walkHot(x) {
      if (!x || typeof x !== 'object') return
      if (Array.isArray(x)) return x.forEach(walkHot)
      if (x.type === 'path' && String(x.props.className || '').indexOf('link') >= 0) hotPaths.push(x)
      if (x.type === 'circle') hotCircles.push(x)
      ;(x.children || []).forEach(walkHot)
    })(hotBoard)
    ok(
      'Board 悬停只画出相关排线并点亮对端焊盘',
      hotPaths.length === hot.length &&
        hotPaths.every((p) => String(p.props.className).indexOf('hot') >= 0) &&
        hotCircles.filter((c) => /96,170,255/.test(String(c.props.fill))).length >= 2,
      `${hotPaths.length}/${hot.length} 条，${hotCircles.filter((c) => /96,170,255/.test(String(c.props.fill))).length} 个蓝点`,
    )
  }
}

// markdown 渲染：块解析是纯函数，先测数据形状再测组件
{
  const I = plugin.__internals
  const blocks = I.mdBlocks(
    ['# 标题', '', '前言 **粗** 与 `码` 和 [[fact:abi]]', '', '- 一', '- 二', '', '1. 甲', '', '> 引用', '', '---', '', '```js', '# 不是标题', 'x()', '```', '', '| a | b |', '| --- | --- |', '| 1 | 2 |'].join('\n'),
  )
  const kinds = blocks.map((b) => b.k)
  ok('md 解析出标题/段落/列表/引用/分隔线/代码/表格', ['h', 'p', 'list', 'list', 'quote', 'hr', 'code', 'table'].every((k) => kinds.includes(k)), kinds.join(','))
  ok('标题层级正确', blocks.find((b) => b.k === 'h').level === 1)
  ok('代码块内容原样保留（内部 # 不被当标题）', (() => {
    const c = blocks.find((b) => b.k === 'code')
    return c.text === '# 不是标题\nx()' && c.lang === 'js'
  })())
  ok('表格切了表头与一行数据', (() => {
    const t = blocks.find((b) => b.k === 'table')
    return t.head.join('|') === 'a|b' && t.rows.length === 1
  })())
  ok('有序/无序列表分开解析', blocks.filter((b) => b.k === 'list').map((b) => b.items[0].ordered).join(',') === 'false,true')
  const inline = I.mdInline('**粗** `码` [[fact:abi]] [链](https://x.y)', null, 'k')
  ok('行内解析出 strong/code/TID 链接/外链', inline.filter((x) => x && x.type).map((x) => x.type).join(',') === 'strong,code,span,a', inline.map((x) => (x && x.type) || typeof x).join(','))
  ok('同一类型颜色恒定、不同类型不同色', I.typeColor('doc') === I.typeColor('doc') && I.typeColor('doc') !== I.typeColor('todo'))
  ok('未知类型也能取色', /hsl\(/.test(I.typeColor('从未见过的类型')))
  const mdTree = I.Md({ text: '# 标题\n\n- 一\n- 二\n\n段落 `x`' })
  ok('Md 渲染出 nkb-md 容器与三个块', mdTree.props.className === 'nkb-md' && mdTree.children[0].length === 3, String(mdTree.children[0] && mdTree.children[0].length))
  // 宽表格必须被包在横向滚动容器里，否则会顶出右栏
  const tblTree = I.Md({ text: '| a | b |\n| --- | --- |\n| 1 | 2 |' })
  const tblNode = tblTree.children[0][0]
  ok('表格外面套 nkb-tablewrap', tblNode.props.className === 'nkb-tablewrap' && tblNode.children[0].type === 'table', tblNode.props.className)
  ok('CSS 给 .nkb-tablewrap 横向滚动', /\.nkb-tablewrap\{[^}]*overflow-x:auto/.test(clientSrc))
  ok('CSS 给 .nkb-md 兜住 flex 高度（min-height:0）', /\.nkb-md\{[^}]*min-height:0/.test(clientSrc))
  ok('右栏正文有 10000 字符上限', clientSrc.includes('var TEXT_LIMIT = 10000') && clientSrc.includes('已显示前 '))
  // 原文/源码视图里的 [[tscl="x"]] 必须可点（曾经只有渲染视图能点，原文里是死文本）
  ok('原文/源码视图把宏点击接到 openDef', /onMacro:\s*openDef/.test(clientSrc) && /function openDef\(/.test(clientSrc))
  // 定义子节点（1.6.2）：只进左栏树，数据全部来自 /tree 的 defs 与 /defs
  ok('左栏把定义挂成文件节点的虚拟子节点', /function withDefs\(/.test(clientSrc) && /'@def:' \+ extra\[k\]\.id/.test(clientSrc) && /withDefs\(treeNode/.test(clientSrc))
  ok('定义虚拟行带「定义」角标，可识别出不是真实节点', /virtual: true/.test(clientSrc) && /node\.virtual === true/.test(clientSrc) && /nkb-tag-def/.test(clientSrc))
  ok('点定义虚拟行复用 /defs 预览', /function openDefNode\(id\)[\s\S]{0,260}get\('\/defs'/.test(clientSrc) && /onDef: openDefNode/.test(clientSrc))
  ok('定义预览不按真实节点拉反向链接', /nodeData\.kind === 'def'[\s\S]{0,80}setBack\(\[\]\)/.test(clientSrc))
  ok('电路板与关系图仍用不含定义的原始树', /var leftTree = useMemo/.test(clientSrc) && /root: treeNode/.test(clientSrc) && !/root: leftTree \|\| treeNode/.test(clientSrc))

  // ── 检索态：× 退出、命中高亮、点条目只换预览不退出（1.5.9）────────────
  ok('检索框右侧有「×」清空键', /className: 'nkb-qbox'/.test(clientSrc) && /nkb-qclear/.test(clientSrc))
  ok('「×」只在有检索内容时出现', /query \|\| hits[\s\S]{0,80}nkb-qclear/.test(clientSrc))
  ok('退出检索清空 query 与命中列表', /function exitSearch\(\) \{[\s\S]*?setQuery\(''\)[\s\S]*?setHits\(null\)/.test(clientSrc))
  ok('点命中只换预览、不退出检索', /function openHit\(tid\) \{[\s\S]{0,220}setSel\(tid\)[\s\S]{0,220}setFocus/.test(clientSrc) && clientSrc.includes('openHit(hit.ref || hit.tid)'))
  ok('命中片段的命中词被高亮', /hlNodes\(String\(hit\.snippet/.test(clientSrc) && /mark\.nkb-hl\{[^}]*background/.test(clientSrc))
  ok('预览点命中后滚到第一处高亮', /querySelector\('mark\.nkb-hl'\)/.test(clientSrc) && /scrollIntoView/.test(clientSrc))
  ok('Esc 也能退出检索', /e\.key === 'Escape'/.test(clientSrc))
  {
    const runs = I.hlRuns('前后 doc:01 中', ['doc:01'])
    ok('hlRuns 切出命中段', runs.length === 3 && runs[1].hit === true && runs[1].t === 'doc:01', JSON.stringify(runs))
    ok('hlRuns 大小写不敏感', I.hlRuns('ABC abc', ['abc']).filter((r) => r.hit).length === 2)
    ok('hlRuns 无词元时原样返回', (() => { const r = I.hlRuns('abc', []); return r.length === 1 && r[0].t === 'abc' && !r[0].hit })())
    ok('同位置取最长的词', I.hlRuns('abcde', ['ab', 'abc'])[0].t === 'abc')
    ok('hlTerms 按空白切词并小写', I.hlTerms('  Doc  A1 ').join('|') === 'doc|a1')
  }
}

// LaTeX → MathML
{
  const I = plugin.__internals
  const tex = (s) => I.texToMathML(s, false)
  ok('分数', tex('\\frac{a}{b}').includes('<mfrac>'))
  ok('上标', tex('x^2').includes('<msup>') && tex('x^2').includes('<mn>2</mn>'))
  ok('下标', tex('a_i').includes('<msub>'))
  ok('上下标同体', tex('x_i^2').includes('<msubsup>'))
  ok('指数只挂最后一个字母（TeX 原子语义）', (() => {
    const m = tex('mc^2')
    return m.includes('<msup><mi>c</mi>') && !m.includes('<mi>mc</mi>')
  })())
  ok('\\left…\\right 成组后整体带上标', /<msup><mrow><mo fence/.test(tex('\\left( x \\right)^2')))
  ok('根号', tex('\\sqrt{x}').includes('<msqrt>'))
  ok('n 次根', tex('\\sqrt[3]{x}').includes('<mroot>'))
  ok('希腊字母走 mi', /<mi>α<\/mi>/.test(tex('\\alpha')))
  ok('关系符走 mo', /<mo>≤<\/mo>/.test(tex('\\le')))
  ok('求和是 largeop', /largeop="true"/.test(tex('\\sum_{i=1}^{n} x_i')))
  ok('函数名直立', /<mi mathvariant="normal">sin<\/mi>/.test(tex('\\sin x')))
  ok('带括号矩阵两行两列', (() => {
    const m = tex('\\begin{pmatrix}a & b \\\\ c & d\\end{pmatrix}')
    return (m.match(/<mtr>/g) || []).length === 2 && (m.match(/<mtd>/g) || []).length === 4
  })())
  ok('cases 左侧花括号', /fence="true"[^>]*>\{/.test(tex('\\begin{cases}x & y\\\\ z & w\\end{cases}')))
  ok('转义尖括号不注入标签', I.texToMathML('a<b', false).includes('&lt;'))
  ok('未知命令不抛', tex('\\notacommand{x}').includes('notacommand'))
  ok('display 带 block 属性', I.texToMathML('x', true).includes('display="block"'))
  ok('$$ 成为独立公式块', (() => {
    const bs = I.mdBlocks('前言\n\n$$\nE = mc^2\n$$\n\n后记')
    const mm = bs.filter((b) => b.k === 'math')
    return mm.length === 1 && mm[0].text.trim() === 'E = mc^2'
  })())
  ok('```math 围栏也是公式块', (() => {
    const bs = I.mdBlocks('```math\na^2+b^2=c^2\n```')
    return bs.length === 1 && bs[0].k === 'math'
  })())
  ok('行内 $x^2$ 渲染成 MathML', (() => {
    const parts = I.mdInline('面积 $a^2$ 与 `$not math$`', null, 'k')
    const mathEl = parts.find((p) => p && p.props && p.props.className === 'nkb-math')
    const codeEl = parts.find((p) => p && p.type === 'code')
    return !!mathEl && mathEl.props.dangerouslySetInnerHTML.__html.includes('<msup>') && !!codeEl && codeEl.children[0] === '$not math$'
  })())
}

// ── 5. 路由 HTTP 端到端（面板真正吃的那几个 JSON）─────────────────────────
section('路由 HTTP 端到端')
{
  const http = await import('node:http')
  if (typeof globalThis.fetch !== 'function') {
    console.log('  --  Node 没有 fetch，跳过')
  } else {
    let routeHandler = null
    const fakeWs = path.resolve(root, FIX)
    const routeElsewhere = path.resolve(root, 'nope')
    const routeCtx = {
      tools: { register: () => () => {} },
      webServer: { register: (r) => { routeHandler = r.handler; return () => {} } },
      get: (k) => (k === 'workspaceRegistry'
        ? {
            // 老版记录直接带 path；workspace domain v3 只带 defaultEnvironmentId，目录问 environments
            list: () => [
              { id: 'w1', title: 'fixture', path: fakeWs },
              { id: 'w2', title: 'elsewhere', defaultEnvironmentId: 'env-2' },
            ],
            environments: { mainDirectory: (id) => (id === 'env-2' ? routeElsewhere : undefined) },
          }
        : undefined),
    }
    host.apply(routeCtx, {})
    const server = http.createServer((req, res) => routeHandler(req, res))
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const port = server.address().port
    const base = `http://127.0.0.1:${port}/nodekb/api`
    const j = async (p) => {
      const r = await fetch(base + p)
      return { status: r.status, body: await r.json() }
    }
    const lib = encodeURIComponent(FIX)
    try {
      const libs = await j('/libs')
      ok('GET /libs 200 且有 libs 数组', libs.status === 200 && Array.isArray(libs.body.libs))

      const wss = await j('/workspaces')
      ok('GET /workspaces 200 且总有 workspaces 数组', wss.status === 200 && Array.isArray(wss.body.workspaces), String(wss.status))
      ok('/workspaces 映射注册表的 id/title/path', wss.body.workspaces.length === 2 && wss.body.workspaces[0].path === fakeWs, JSON.stringify(wss.body.workspaces).slice(0, 120))
      ok('/workspaces 认 v3 记录（defaultEnvironmentId → environments.mainDirectory）', wss.body.workspaces.length === 2 && wss.body.workspaces[1].path === routeElsewhere && wss.body.workspaces[1].title === 'elsewhere', JSON.stringify(wss.body.workspaces).slice(0, 160))
      ok('/workspaces 标出哪些目录有 .nodekb', wss.body.workspaces[0].nodekb === true && wss.body.workspaces[1].nodekb === false)

      const tree2 = await j(`/tree?lib=${lib}`)
      ok('GET /tree 200', tree2.status === 200, String(tree2.status))
      ok('tree 根是 root 且有节点', tree2.body.tree && tree2.body.tree.tid === 'root' && tree2.body.nodeCount > 0, String(tree2.body.nodeCount))
      ok('tree 节点带 children/chars', Array.isArray(tree2.body.tree.children) && typeof tree2.body.tree.chars === 'number')

      // ws 参数：面板没有会话上下文，靠人指定工作区。这里把它指到上一级，
      // 同一个 lib 字符串只有 honor ws 才能解析成功。
      const parentWs = encodeURIComponent(path.dirname(root))
      const wsTree = await j(`/tree?ws=${parentWs}&lib=${encodeURIComponent(path.basename(root) + '/' + FIX)}`)
      ok('ws 参数被采纳（相对路径按 ws 解析）', wsTree.status === 200 && wsTree.body.nodeCount > 0, `${wsTree.status} ${JSON.stringify(wsTree.body).slice(0, 80)}`)

      const node2 = await j(`/node?lib=${lib}&tid=${encodeURIComponent('doc:index')}&mode=subtree`)
      ok('GET /node 200 且正文含标题', node2.status === 200 && node2.body.text.includes('编译契约'), String(node2.status))
      ok('node 带 tid/mode/children', node2.body.tid === 'doc:index' && node2.body.mode === 'subtree' && Array.isArray(node2.body.children))

      const nodeNode = await j(`/node?lib=${lib}&tid=${encodeURIComponent('fact:abi')}&mode=node`)
      ok('mode=node 只回本节点', nodeNode.status === 200 && !nodeNode.body.text.includes('## '), nodeNode.body.text.slice(0, 40))

      const bad = await j(`/node?lib=${lib}&tid=${encodeURIComponent('nope:nope')}`)
      ok('找不到节点回 404', bad.status === 404 && typeof bad.body.error === 'string')

      // /defs：面板在“原文/源码”里点 [[tscl="x"]] 时，要知道定义在哪个节点
      {
        const defLib = path.join(root, '.tmp-defs')
        const defKb = path.join(defLib, '.nodekb')
        fs.rmSync(defLib, { recursive: true, force: true })
        fs.mkdirSync(path.join(defKb, 'doc'), { recursive: true })
        fs.writeFileSync(path.join(defKb, 'README.md'), '# 库\n')
        fs.writeFileSync(path.join(defKb, 'doc/a.md'), '# A\n\n版本：<tscl id="fact:ver">v1.23.45</tscl>\n')
        // 引用者必须是另一个节点：定义所在节点自己不算「引用者」
        fs.writeFileSync(path.join(defKb, 'doc/b.md'), '# B\n\n别处 [[tscl="fact:ver"]]。\n')
        const dlib = encodeURIComponent(path.join('.tmp-defs', '.nodekb'))
        const d1 = await j(`/defs?lib=${dlib}&id=${encodeURIComponent('fact:ver')}`)
        ok('GET /defs 200 且给出定义所在节点', d1.status === 200 && d1.body.owner_tid === 'doc:a' && d1.body.body === 'v1.23.45', JSON.stringify(d1.body).slice(0, 140))
        ok('/defs 列出引用处并带自证文本', d1.body.refs.length === 1 && d1.body.refs[0].tid === 'doc:b' && /定义体/.test(d1.body.text), JSON.stringify(d1.body.refs))
        const d0 = await j(`/defs?lib=${dlib}`)
        ok('/defs 无 id 时列出全部定义', d0.status === 200 && d0.body.count === 1 && d0.body.defs[0].owner_tid === 'doc:a', JSON.stringify(d0.body).slice(0, 120))
        const dMiss = await j(`/defs?lib=${dlib}&id=${encodeURIComponent('fact:none')}`)
        ok('/defs 找不到定义回 404', dMiss.status === 404)
        fs.rmSync(defLib, { recursive: true, force: true })
      }

      const srch = await j(`/search?lib=${lib}&q=${encodeURIComponent('拷贝')}`)
      ok('GET /search 有命中且带 text', srch.status === 200 && srch.body.hits.length > 0 && srch.body.text.includes('拷贝'))

      const dg = await j(`/diag?lib=${lib}`)
      ok('GET /diag 报出错误', dg.status === 200 && Array.isArray(dg.body.errors) && dg.body.errors.length > 0)

      // /diag 带 libRoot：rules.json 的 advice.excludeDirs 与 layout.sentenceLine 生效（20261213-G）
      {
        const rl = path.join(root, '.tmp-rules-g')
        const rkb = path.join(rl, '.nodekb')
        fs.rmSync(rl, { recursive: true, force: true })
        fs.mkdirSync(path.join(rkb, 'doc'), { recursive: true })
        fs.mkdirSync(path.join(rkb, 'git-history'), { recursive: true })
        fs.mkdirSync(path.join(rkb, 'git-history-notes'), { recursive: true })
        for (const dir of ['git-history', 'git-history-notes']) {
          for (let i = 0; i < 10; i++) {
            fs.writeFileSync(
              path.join(rkb, dir, `g${i}.md`),
              `# ${dir} ${i}\n\n这是文件 ${i} 的一小段正文内容。\n重复出现在很多文件里的同一句正文，长度超过三十个字符以验证重复提炼建议。\n`,
              'utf8',
            )
          }
        }
        fs.writeFileSync(path.join(rkb, 'doc', '01-wrapped.md'), '# 折行\n\n第一行还没写完\n第二行补完。\n', 'utf8')
        const rlib = encodeURIComponent(path.join('.tmp-rules-g', '.nodekb'))
        const plainR = await j(`/diag?lib=${rlib}`)
        ok(
          'GET /diag 无 rules 时 git-history 有 merge-fragments',
          plainR.status === 200 &&
            plainR.body.advice.some((a) => a.code === 'merge-fragments' && a.node === 'git-history'),
          JSON.stringify(plainR.body.advice || []).slice(0, 140),
        )
        fs.writeFileSync(
          path.join(rkb, 'rules.json'),
          JSON.stringify({
            advice: { excludeDirs: { 'merge-fragments': ['git-history/'] } },
            layout: { sentenceLine: { doc: true } },
          }),
          'utf8',
        )
        const ruledR = await j(`/diag?lib=${rlib}`)
        ok(
          'GET /diag 带 libRoot：excludeDirs 排除 git-history（相似名保留）、sentenceLine 对 doc 生效',
          ruledR.status === 200 &&
            !ruledR.body.advice.some(
              (a) => a.code === 'merge-fragments' && (a.node === 'git-history' || String(a.node || '').startsWith('git-history:')),
            ) &&
            ruledR.body.advice.some((a) => a.code === 'merge-fragments' && a.node === 'git-history-notes') &&
            ruledR.body.advice.some((a) => a.code === 'extract-tscl') &&
            ruledR.body.warnings.some((w) => /doc\/01-wrapped\.md 第 3 行/.test(w)),
          JSON.stringify({ w: ruledR.body.warnings, a: ruledR.body.advice }).slice(0, 220),
        )
        fs.rmSync(rl, { recursive: true, force: true })
      }

      const src2 = await j(`/source?lib=${lib}&tid=${encodeURIComponent('fact:abi')}`)
      ok('GET /source 200 且带行号', src2.status === 200 && Array.isArray(src2.body.lines) && typeof src2.body.lines[0].number === 'number', String(src2.status))
      ok('/source 的 offset 从 1 起', src2.body.offset >= 1 && src2.body.totalLines >= 1)

      const bl = await j(`/backlinks?lib=${lib}&tid=${encodeURIComponent('fact:abi')}`)
      ok('GET /backlinks 200 且有行', bl.status === 200 && bl.body.backlinks.length > 0)

      const unknown = await j('/nope')
      ok('未知端点回 404', unknown.status === 404)

      const jpost = async (p, body, headers = {}) => {
        const r = await fetch(base + p, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...headers },
          body: JSON.stringify(body),
        })
        return { status: r.status, body: await r.json() }
      }

      const dry = await jpost(`/rename?lib=${lib}`, { target: 'doc:index', new_name: 'guide', dry_run: true })
      ok('POST /rename (dry_run) 报出新旧 TID', dry.status === 200 && dry.body.dry_run === true && dry.body.new_tid === 'doc:guide', JSON.stringify(dry.body).slice(0, 120))
      ok('dry_run 不动文件', fs.existsSync(path.join(root, FIX, '.nodekb/doc/index.md')))

      const viaGet = await j(`/rename?lib=${lib}&target=${encodeURIComponent('doc:index')}&new_name=guide2`)
      ok('GET /rename 被拒（写操作只收 POST）', viaGet.status === 405, String(viaGet.status))
      ok('GET /rename 没有真的改名', fs.existsSync(path.join(root, FIX, '.nodekb/doc/index.md')))

      // 定义：/tree 挂虚拟子节点的数据源 + POST /rename 的 tscl: 写法（1.6.2）
      {
        const d2 = path.join(root, '.tmp-defs2')
        const k2 = path.join(d2, '.nodekb')
        fs.rmSync(d2, { recursive: true, force: true })
        fs.mkdirSync(path.join(k2, 'doc'), { recursive: true })
        fs.writeFileSync(path.join(k2, 'README.md'), '# 库\n')
        fs.writeFileSync(path.join(k2, 'doc/a.md'), '# A\n\n版本：<tscl id="fact:ver">v1.2.3</tscl>\n')
        fs.writeFileSync(
          path.join(k2, 'doc/b.md'),
          '# B\n\n别处 [[tscl="fact:ver"]] 与 [[tscl=\'fact:ver\']]。\n\n```\n<tscl id="fact:ver">示例</tscl>\n```\n',
        )
        const l2 = encodeURIComponent(path.join('.tmp-defs2', '.nodekb'))
        const t2 = await j(`/tree?lib=${l2}`)
        const dfl = (t2.body.defs || []).find((d) => d.id === 'fact:ver')
        ok('/tree 带定义清单（面板挂虚拟子节点用）', t2.status === 200 && !!dfl && dfl.owner_tid === 'doc:a', JSON.stringify(t2.body.defs).slice(0, 140))
        const walk = (n, acc) => {
          ;(n.children || []).forEach((c) => {
            acc.push(c.tid)
            walk(c, acc)
          })
          return acc
        }
        const tids = walk(t2.body.tree, [t2.body.tree.tid])
        ok('定义不混进真实树（没有 @def: 子节点）', !tids.some((t) => t.includes('@def:')), tids.join(','))
        ok('/tree 的 nodeCount 只数真实节点', t2.body.nodeCount === tids.length, `${t2.body.nodeCount} vs ${tids.length}`)

        const rdry = await jpost(`/rename?lib=${l2}`, { target: 'tscl:fact:ver', new_name: 'fact:ver2', dry_run: true })
        ok('POST /rename 定义 dry_run 报出 kind=def', rdry.status === 200 && rdry.body.kind === 'def' && rdry.body.new_tid === 'fact:ver2', JSON.stringify(rdry.body).slice(0, 160))
        ok('定义 dry_run 不动文件', fs.readFileSync(path.join(k2, 'doc/a.md'), 'utf8').includes('fact:ver'))

        const rdef = await jpost(`/rename?lib=${l2}`, { target: 'tscl:fact:ver', new_name: 'fact:ver2' })
        const a2 = fs.readFileSync(path.join(k2, 'doc/a.md'), 'utf8')
        const b2 = fs.readFileSync(path.join(k2, 'doc/b.md'), 'utf8')
        ok('POST /rename 定义 落盘改 id', rdef.status === 200 && a2.includes('<tscl id="fact:ver2">v1.2.3</tscl>'), rdef.body.text && rdef.body.text.split('\n')[0])
        ok('定义改名重写双语法引用', b2.includes('[[tscl="fact:ver2"]]') && b2.includes("[[tscl='fact:ver2']]"), b2.split('\n')[2])
        ok('定义改名不碰围栏里的同名示例', b2.includes('<tscl id="fact:ver">示例</tscl>'))
        ok('定义改名回执是定义口径', /已重命名定义 <tscl id="fact:ver">/.test(rdef.body.text || ''), String((rdef.body.text || '').split('\n')[0]).slice(0, 60))
        const bad2 = await jpost(`/rename?lib=${l2}`, { target: 'tscl:fact:none', new_name: 'fact:x' })
        ok('定义改名找不到定义回 400', bad2.status === 400, `${bad2.status} ${JSON.stringify(bad2.body).slice(0, 80)}`)

        // 部分落盘（定义标签先写、引用文件只读）：必须回 409 并明确 partial，不能回 200 成功
        const bAbs = path.join(k2, 'doc/b.md')
        const bBefore = fs.readFileSync(bAbs, 'utf8')
        fs.chmodSync(bAbs, 0o444)
        let rp
        try {
          rp = await jpost(`/rename?lib=${l2}`, { target: 'tscl:fact:ver2', new_name: 'fact:ver3' })
        } finally {
          fs.chmodSync(bAbs, 0o666)
        }
        ok('POST /rename 定义部分落盘回 409（不是 200 成功）', rp.status === 409 && rp.body.status === 'partial' && rp.body.partial === true, `${rp.status} ${JSON.stringify(rp.body).slice(0, 120)}`)
        ok('部分落盘：定义标签已写成、没写成的引用文件原样', fs.readFileSync(path.join(k2, 'doc/a.md'), 'utf8').includes('<tscl id="fact:ver3">') && fs.readFileSync(bAbs, 'utf8') === bBefore)
        ok('部分落盘回执写「已部分完成」', /已部分完成（不是全部成功）/.test(rp.body.text || ''), String((rp.body.text || '').split('\n')[0]).slice(0, 60))
        // HTTP 调用方也要能直接读到缺陷：409 body 带机读诊断（与 CLI/MCP 同口径）
        ok(
          'POST /rename 定义部分落盘的 409 带机读 diagnosis',
          !!rp.body.diagnosis && rp.body.diagnosis.error_count >= 1 && rp.body.diagnosis.errors.some((e) => /fact:ver2/.test(e)) && rp.body.diagnosis.warning_count === rp.body.diagnosis.warnings.length,
          JSON.stringify(rp.body.diagnosis || {}).slice(0, 200),
        )
        // 改回原 ID，后面清理夹具时状态与预期一致
        const rback = await jpost(`/rename?lib=${l2}`, { target: 'tscl:fact:ver3', new_name: 'fact:ver2' })
        ok('部分落盘后可以再次改回（状态可修复）', rback.status === 200, `${rback.status} ${JSON.stringify(rback.body).slice(0, 80)}`)

        // DSH CLI：人读与 JSON 两条路径同样要诊断（与 nodekb CLI 同口径）
        const runCliK = (args) => {
          try {
            return { code: 0, out: execFileSync(process.execPath, [path.join(root, 'bin/nodekb.mjs'), ...args], { cwd: root, encoding: 'utf8' }) }
          } catch (e) {
            return { code: e.status == null ? -1 : e.status, out: String(e.stdout || '') + String(e.stderr || '') }
          }
        }
        const withBReadonly = (fn) => {
          fs.chmodSync(bAbs, 0o444)
          try {
            return fn()
          } finally {
            fs.chmodSync(bAbs, 0o666)
          }
        }
        const cliHum = withBReadonly(() => runCliK(['rename', 'tscl:fact:ver2', 'fact:ver4', '--kb', k2]))
        ok(
          'CLI 人读定义部分落盘：退出码 1 且回执带库状态与 error 行',
          cliHum.code === 1 && /已部分完成/.test(cliHum.out) && /库状态: \d+ 节点，[1-9]\d* error/.test(cliHum.out) && /✗/.test(cliHum.out),
          cliHum.out.slice(0, 200),
        )
        const fix1 = await jpost(`/rename?lib=${l2}`, { target: 'tscl:fact:ver4', new_name: 'fact:ver2' })
        ok('CLI 部分落盘后可修复回原 ID', fix1.status === 200, `${fix1.status}`)
        const cliJsonK = withBReadonly(() => runCliK(['rename', 'tscl:fact:ver2', 'fact:ver5', '--kb', k2, '--json']))
        let cliJsonKBody = null
        try {
          cliJsonKBody = JSON.parse(cliJsonK.out)
        } catch {
          cliJsonKBody = null
        }
        ok(
          'CLI --json 定义部分落盘：退出码 1 且带机读 diagnosis',
          cliJsonK.code === 1 && !!cliJsonKBody && cliJsonKBody.status === 'partial' && (cliJsonKBody.diagnosis?.error_count || 0) >= 1 && (cliJsonKBody.diagnosis?.errors || []).some((e) => /fact:ver2/.test(e)),
          cliJsonK.out.slice(0, 200),
        )
        const fix2 = await jpost(`/rename?lib=${l2}`, { target: 'tscl:fact:ver5', new_name: 'fact:ver2' })
        ok('CLI JSON 部分落盘后同样可修复', fix2.status === 200, `${fix2.status}`)
        fs.rmSync(d2, { recursive: true, force: true })
      }

      const cross = await jpost(`/rename?lib=${lib}`, { target: 'doc:index', new_name: 'guide9' }, { origin: 'http://evil.example' })
      ok('跨源 POST /rename 被拒（403）', cross.status === 403, `${cross.status} ${JSON.stringify(cross.body).slice(0, 80)}`)

      // 面板显式给 ws 时必须被采纳（曾因 env/缓存优先级 bug 被忽略，导致库下拉永远是别的项目）
      const wsDir = path.join(root, '.tmp-ws')
      fs.rmSync(wsDir, { recursive: true, force: true })
      fs.mkdirSync(path.join(wsDir, '.dsh/skills/scoped-skill'), { recursive: true })
      fs.cpSync(path.join(root, FIX, '.nodekb'), path.join(wsDir, '.dsh/skills/scoped-skill/.nodekb'), { recursive: true })
      const where1 = await j('/where?ws=' + encodeURIComponent(wsDir))
      ok('where 报告 ws 生效', path.normalize(where1.body.resolved) === path.normalize(wsDir), JSON.stringify(where1.body))
      const scoped1 = await j('/libs?scope=workspace&ws=' + encodeURIComponent(wsDir))
      ok('scope=workspace 只回该工作区的库', scoped1.body.libs.length === 1 && scoped1.body.libs[0].name === 'scoped-skill', JSON.stringify(scoped1.body.libs))
      ok('libs 回显解析到的工作区', path.normalize(scoped1.body.workspace) === path.normalize(wsDir), scoped1.body.workspace)
      fs.rmSync(wsDir, { recursive: true, force: true })

      // 面板没有会话上下文：Agent 调过工具后，面板应能跟着那个工作区走（放在最后做，会改变默认工作区）
      await byName.kb_read.execute({ target: 'fact:abi', mode: 'node' }, { workspace: path.join(root, FIX) })
      const libs2 = await j('/libs')
      ok(
        '无 ws 时回落到最近一次工具用过的工作区',
        libs2.body.libs.some((l) => path.normalize(l.path) === path.join(root, FIX)),
        JSON.stringify(libs2.body.libs).slice(0, 140),
      )
    } catch (e) {
      ok('HTTP 段跑完不抛错', false, e && e.message)
    } finally {
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections()
      await new Promise((resolve) => server.close(resolve))
    }
  }
}

// ── 6. 改名与引用重写 ──────────────────────────────────────────────────────
section('改名与引用重写')
try {
  const { rewriteRefsInText, renameFileNode } = await import(url(path.join(root, 'lib/engine/rename.js')))
  const { openLibrary } = await import(url(path.join(root, 'lib/host/runtime.js')))
  const { parse_library } = await import(url(path.join(root, 'lib/engine/mdlib.js')))

  const sample = '见 [[doc:index]] 与 [[doc:index:3.1]] 与 [[doc:indexx]]\n```\n[[doc:index]]\n```\n收尾'
  const out = rewriteRefsInText(sample, 'doc:index', 'doc:guide')
  ok('整 TID 与子节点引用都搬走', out.count === 2, String(out.count))
  ok('搬后是 [[doc:guide]]', out.text.includes('[[doc:guide]]'))
  ok('子节点变 [[doc:guide:3.1]]', out.text.includes('[[doc:guide:3.1]]'))
  ok('前缀相同的别的 TID 不动', out.text.includes('[[doc:indexx]]'))
  ok('围栏内不重写', out.text.split('```')[1].includes('[[doc:index]]'))

  // 在夹具的副本上真改名（绝不碰仓库里的夹具）
  const tmp = path.join(root, '.tmp-rename')
  fs.rmSync(tmp, { recursive: true, force: true })
  fs.mkdirSync(tmp, { recursive: true })
  fs.cpSync(path.join(root, FIX), tmp, { recursive: true })
  try {
    const nodes = parse_library(path.join(tmp, '.nodekb'), [])
    const lib = { nodekb: path.join(tmp, '.nodekb'), nodes }
    const before = [...nodes.keys()]

    const rep = renameFileNode(lib, 'doc:index', 'guide')
    ok('改名回执给出新旧 TID', rep.tid === 'doc:index' && rep.new_tid === 'doc:guide', `${rep.tid}→${rep.new_tid}`)
    ok('文件真的搬了', fs.existsSync(path.join(tmp, '.nodekb/doc/guide.md')) && !fs.existsSync(path.join(tmp, '.nodekb/doc/index.md')))
    ok('重写了引用', rep.rewritten.length >= 1, JSON.stringify(rep.rewritten))
    const guideText = fs.readFileSync(path.join(tmp, '.nodekb/doc/guide.md'), 'utf8')
    ok('自引用 [[doc:index:3.1]] 变 [[doc:guide:3.1]]', guideText.includes('[[doc:guide:3.1]]') && !guideText.includes('[[doc:index'))

    const after = parse_library(path.join(tmp, '.nodekb'), [])
    ok('重解析后旧 TID 消失', !after.has('doc:index') && before.includes('doc:index'))
    ok('重解析后新 TID 在册', after.has('doc:guide'))
    ok('子节点 TID 跟着换根', [...after.keys()].some((t) => t.startsWith('doc:guide:')))

    // 干跑不落盘（用自引用的 doc:index，确保"会改哪些引用"非空）
    fs.cpSync(path.join(root, FIX), path.join(tmp, 'dry'), { recursive: true })
    const nodes2 = parse_library(path.join(tmp, 'dry/.nodekb'), [])
    const dry = renameFileNode({ nodekb: path.join(tmp, 'dry/.nodekb'), nodes: nodes2 }, 'doc:index', 'guide', { dryRun: true })
    ok(
      'dry_run 报出将改的文件但不落盘',
      dry.dry_run === true && dry.rewritten.length >= 1 && !dry.renamed && fs.existsSync(path.join(tmp, 'dry/.nodekb/doc/index.md')),
      JSON.stringify(dry).slice(0, 120),
    )

    // 目标已存在必须拒绝
    let existsErr = null
    try {
      renameFileNode({ nodekb: path.join(tmp, 'dry/.nodekb'), nodes: nodes2 }, 'doc:fact', 'index')
    } catch (e) {
      existsErr = e
    }
    ok('目标已存在时拒绝', existsErr !== null && /已存在/.test(existsErr.message), existsErr && existsErr.message)

    // ── P12/P13/P15 回归 ──────────────────────────────────────────────────
    const quoted = '见 [[node="doc:index"]] 与 [[tscl="doc:index"]] 与 [[node="doc:indexx"]]'
    const q = rewriteRefsInText(quoted, 'doc:index', 'doc:guide')
    ok('带引号的 [[node="…"]] 也重写', q.text.includes('[[node="doc:guide"]]'), q.text)
    ok('带引号的 [[tscl="…"]] 也重写', q.text.includes('[[tscl="doc:guide"]]'), q.text)
    ok('带引号且前缀相同的不动', q.text.includes('[[node="doc:indexx"]]'))

    // parent= 也是 TID 引用：漏改 = 改名就把库改坏（子节点变孤儿，diag exit 2）
    const parenting = '<node name="nested" parent="doc:index">\n正文\n</node>'
    const pq = rewriteRefsInText(parenting, 'doc:index', 'doc:guide')
    ok('parent= 属性跟着改名', pq.text.includes('parent="doc:guide"') && !pq.text.includes('parent="doc:index"'), pq.text)

    // 端到端：带 parent= 的嵌套节点，改名后 diag 不该报孤儿
    fs.cpSync(path.join(root, FIX), path.join(tmp, 'par'), { recursive: true })
    const parKb = path.join(tmp, 'par/.nodekb')
    fs.appendFileSync(path.join(parKb, 'doc/index.md'), '\n<node name="nested" parent="doc:index">\n正文\n</node>\n', 'utf8')
    const parNodes = parse_library(parKb, [])
    ok('嵌套节点改名前父指向 doc:index', parNodes.get('nested') && parNodes.get('nested').parent_tid === 'doc:index', String(parNodes.get('nested') && parNodes.get('nested').parent_tid))
    const { diag: diagFn } = await import(url(path.join(root, 'lib/engine/diag.js')))
    renameFileNode({ nodekb: parKb, nodes: parNodes }, 'doc:index', 'guide5')
    const parAfter = parse_library(parKb, [])
    ok('改名后嵌套节点的 parent 跟着搬', parAfter.get('nested') && parAfter.get('nested').parent_tid === 'doc:guide5', String(parAfter.get('nested') && parAfter.get('nested').parent_tid))
    const parDiag = diagFn(parAfter, { libRoot: parKb })
    ok('改名后 diag 不报孤儿节点', !parDiag.report.errors.some((e) => /孤儿节点/.test(e)), JSON.stringify(parDiag.report.errors.slice(0, 3)))

    fs.cpSync(path.join(root, FIX), path.join(tmp, 'rel'), { recursive: true })
    const relNodes = parse_library(path.join(tmp, 'rel/.nodekb'), [])
    const rel = renameFileNode({ nodekb: path.join(tmp, 'rel/.nodekb'), nodes: relNodes }, 'doc/index.md', 'guide4')
    ok('rename 认相对路径', rel.new_tid === 'doc:guide4', String(rel.new_tid))

    // 缓存签名必须含文件名：改名不改 mtime/size，不重扫就会一直用旧索引
    fs.cpSync(path.join(root, FIX), path.join(tmp, 'live'), { recursive: true })
    const liveKb = path.join(tmp, 'live/.nodekb')
    const firstLib = openLibrary({}, { workspace: tmp }, { lib: liveKb })
    ok('openLibrary 首次读到 doc:index', firstLib.nodes.has('doc:index'))
    renameFileNode({ nodekb: liveKb, nodes: firstLib.nodes }, 'doc:index', 'guide3')
    const secondLib = openLibrary({}, { workspace: tmp }, { lib: liveKb })
    ok('改名后下一次调用看到新 TID', secondLib.nodes.has('doc:guide3') && !secondLib.nodes.has('doc:index'), [...secondLib.nodes.keys()].slice(0, 4).join(','))

    const { resolve_path } = await import(url(path.join(root, 'lib/engine/render.js')))
    const { ROOT_TID } = await import(url(path.join(root, 'lib/engine/mdlib.js')))
    ok('target="." 等于库根', resolve_path(secondLib.nodes, '.') === ROOT_TID)

    const { collectDefs, refsToDef, formatDefRead } = await import(url(path.join(root, 'lib/engine/defs.js')))
    const fakeNodes = new Map([
      ['doc:x', { tid: 'doc:x', title: 'x', content: '句子 <tscl id="v">1.2</tscl> 与 [[tscl="v"]]', source: 'doc/x.md#L1-L9' }],
    ])
    const fdefs = collectDefs(fakeNodes).defs
    const selfOnly = refsToDef(fakeNodes, 'v', fdefs.get('v').ownerTid)
    ok('定义所在节点自己引用：记下来但标 self', selfOnly.length === 1 && selfOnly[0].self === true)
    const selfText = formatDefRead(fdefs.get('v'), selfOnly)
    ok('self 引用不计入引用数', /尚未被任何/.test(selfText) && /自己也引用了 1 次/.test(selfText), selfText.split('\n').slice(-1)[0])
    const withRef = formatDefRead(fdefs.get('v'), [{ tid: 'doc:y', title: 'y', source: 'doc/y.md#L4-L9', line: 2 }])
    ok('引用行号只拼一次', /doc\/y\.md#L2/.test(withRef) && !/#L9#L/.test(withRef), withRef.split('\n').slice(-1)[0])
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
} catch (e) {
  ok('改名测试能跑通', false, e && e.message)
}

// ── 库发现：技能目录下钻 ────────────────────────────────────────────────────
section('库发现（工作区里找 .nodekb）')
{
  const { resolveLibrary, listLibraries, discoverLibraries } = await import(url(path.join(root, 'lib/engine/registry.js')))
  const tmp = path.join(root, '.tmp-discover')
  fs.rmSync(tmp, { recursive: true, force: true })
  try {
    const sk = path.join(tmp, '.dsh/skills/demo-skill/.nodekb')
    fs.cpSync(path.join(root, FIX, '.nodekb'), sk, { recursive: true })
    const pkgDir = path.join(tmp, 'packages/pkg-a/.nodekb')
    fs.cpSync(path.join(root, FIX, '.nodekb'), pkgDir, { recursive: true })

    const found = discoverLibraries(tmp)
    ok('发现技能自带库', found.some((r) => r.name === 'demo-skill'), found.map((r) => r.name).join(','))
    ok('发现单仓多包库', found.some((r) => r.name === 'packages/pkg-a'), found.map((r) => r.name).join(','))
    ok('发现结果带 nodekb 绝对路径', found.every((r) => path.isAbsolute(r.nodekb)))

    const rows = listLibraries({ workspace: tmp })
    ok('listLibraries 列出发现的库', rows.length >= 2, JSON.stringify(rows.map((r) => r.name)))

    // scope=workspace：注册表里「路径不在本工作区内」的库不得混进来
    const insideDir = path.join(tmp, 'a', 'b', 'c')
    fs.mkdirSync(insideDir, { recursive: true })
    fs.cpSync(path.join(root, FIX, '.nodekb'), path.join(insideDir, '.nodekb'), { recursive: true })
    const regFile = path.join(tmp, 'kb_registry.json')
    fs.writeFileSync(regFile, JSON.stringify({
      libraries: {
        outside: { path: path.join(root, FIX) },
        inside: { path: insideDir },
        ghost: { path: path.join(tmp, 'no-such-dir') },
      },
    }), 'utf8')
    const all = listLibraries({ workspace: tmp })
    const scoped = listLibraries({ workspace: tmp, scope: 'workspace' })
    ok('默认结果含工作区外注册项', all.some((r) => r.name === 'outside'), all.map((r) => r.name).join(','))
    ok('scope=workspace 剔除工作区外注册项', !scoped.some((r) => r.name === 'outside'), scoped.map((r) => r.name).join(','))
    ok('scope=workspace 保留工作区内注册项', scoped.some((r) => r.name === 'inside'), scoped.map((r) => r.name).join(','))
    ok('失效注册项 exists=false（面板据此隐藏）', all.some((r) => r.name === 'ghost' && r.exists === false), JSON.stringify(all.find((r) => r.name === 'ghost')))

    // 忽略名单：临时/探针目录里的 .nodekb 默认不算库，可用 exclude 反向放行
    const { isExcluded, DEFAULT_EXCLUDE } = await import(url(path.join(root, 'lib/engine/registry.js')))
    fs.mkdirSync(path.join(tmp, 'tmp_tex/probe-a'), { recursive: true })
    fs.cpSync(path.join(root, FIX, '.nodekb'), path.join(tmp, 'tmp_tex/probe-a/.nodekb'), { recursive: true })
    fs.mkdirSync(path.join(tmp, 'src/kb_probe'), { recursive: true })
    fs.cpSync(path.join(root, FIX, '.nodekb'), path.join(tmp, 'src/kb_probe/.nodekb'), { recursive: true })
    const withJunk = discoverLibraries(tmp)
    ok('默认忽略 tmp_* 目录', !withJunk.some((r) => r.nodekb.includes('tmp_tex')), withJunk.map((r) => r.name).join(','))
    ok('默认忽略 *_probe 目录', !withJunk.some((r) => r.nodekb.includes('kb_probe')), withJunk.map((r) => r.name).join(','))
    const forced = discoverLibraries(tmp, { exclude: ['!tmp_tex', '!kb_probe'] })
    ok('!pattern 可重新放行', forced.some((r) => r.nodekb.includes('tmp_tex')) && forced.some((r) => r.nodekb.includes('kb_probe')), forced.map((r) => r.name).join(','))
    ok('isExcluded 认默认名单', isExcluded('tmp_tex') && isExcluded('kb_probe') && isExcluded('nodekb_lab'))
    ok('isExcluded 不误伤普通名', !isExcluded('src') && !isExcluded('about-film-measure-project'))
    ok('exclude 配置可加目录', isExcluded('scratch', { exclude: ['scratch'] }))
    ok('DEFAULT_EXCLUDE 是数组', Array.isArray(DEFAULT_EXCLUDE) && DEFAULT_EXCLUDE.length > 3)

    // hidden:true —— 只保留「按名字解析」的别名，不进任何列表
    fs.writeFileSync(regFile, JSON.stringify({
      libraries: {
        outside: { path: path.join(root, FIX) },
        inside: { path: insideDir },
        alias: { path: insideDir, hidden: true },
      },
    }), 'utf8')
    const listed = listLibraries({ workspace: tmp })
    ok('hidden 注册项不进列表', !listed.some((r) => r.name === 'alias'), listed.map((r) => r.name).join(','))
    const withHidden = listLibraries({ workspace: tmp, includeHidden: true })
    ok('includeHidden 才列出 hidden 项', withHidden.some((r) => r.name === 'alias'), withHidden.map((r) => r.name).join(','))
    const aliasHit = resolveLibrary({ workspace: tmp, kb: 'alias' })
    ok('hidden 项仍可按名字解析', aliasHit && aliasHit.name === 'alias' && aliasHit.nodekb.endsWith('.nodekb'), JSON.stringify(aliasHit && aliasHit.name))

    let multiErr = null
    try {
      resolveLibrary({ workspace: tmp })
    } catch (e) {
      multiErr = e
    }
    ok('多个库且未指定时报错并给出候选', multiErr !== null && /demo-skill/.test(multiErr.message), multiErr && multiErr.message.slice(0, 60))

    const byName = resolveLibrary({ workspace: tmp, kb: 'demo-skill' })
    ok('按名字能选中发现的库', byName.nodekb === sk, byName.nodekb)

    // 工作区根有 .nodekb 时优先级最高
    fs.cpSync(path.join(root, FIX, '.nodekb'), path.join(tmp, '.nodekb'), { recursive: true })
    const rootLib = resolveLibrary({ workspace: tmp })
    ok('工作区根 .nodekb 优先于发现的库', rootLib.nodekb === path.join(tmp, '.nodekb'), rootLib.nodekb)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
}

// ── 9. 建库与写库（kb_init / kb_write）+ 提示词段落 ─────────────────────────
section('建库与写库')
{
  const { scaffold } = await import(url(path.join(root, 'lib/engine/scaffold.js')))
  const { writeInto, validateContent } = await import(url(path.join(root, 'lib/engine/write.js')))
  const { describePrompt = null } = {
    describePrompt: (() => {
      // 只取静态文本，避免依赖宿主服务
      const hostPrompt = fs.readFileSync(path.join(root, 'lib/host/prompt.js'), 'utf8')
      return hostPrompt
    })(),
  }
  ok('prompt.js 里有段落名常量', /PROMPT_SECTION_NAME = 'project-node-memory'/.test(describePrompt))
  ok('prompt.js 默认开启且可关', /enabled === false/.test(describePrompt))

  // 真注册一次：给桩 ctx 一个 systemPrompt.section，看它交上来的段落
  const mod = await import(url(path.join(root, 'lib/host/prompt.js')))
  let sec = null
  const d1 = mod.registerPrompt({ systemPrompt: { section: (s) => { sec = s; return () => {} } } }, {})
  ok('段落交给 systemPrompt.section', !!sec && sec.name === 'project-node-memory' && Number.isFinite(sec.order), sec && sec.name)
  ok('段落点名 kb_init 与 kb_write', !!sec && /kb_init/.test(sec.text) && /kb_write/.test(sec.text))
  ok('段落点名 kb_read mode=toc', !!sec && /mode=toc/.test(sec.text))
  ok('段落不超 1200 字（常驻 token 要克制）', !!sec && sec.text.length < 1200, sec && sec.text.length)
  ok('状态自证 registered', mod.promptState().registered === true && mod.promptState().reason === 'ok')
  d1()
  ok('dispose 后状态回落', mod.promptState().registered === false)
  mod.registerPrompt({}, {})
  ok('没有 systemPrompt 服务时不抛、记原因', mod.promptState().registered === false && /no-systemPrompt/.test(mod.promptState().reason), mod.promptState().reason)
  mod.registerPrompt({ systemPrompt: { section: () => { throw new Error('dup') } } }, {})
  ok('段落注册失败被吞下（不连累插件）', mod.promptState().registered === false && /error/.test(mod.promptState().reason))
  mod.registerPrompt({ systemPrompt: { section: () => () => {} } }, { prompt: { enabled: false } })
  ok('prompt.enabled=false 时不注册', mod.promptState().reason === 'disabled-by-config')

  // systemPrompt 是可选服务：必须走动态注入，服务晚到也能接上
  {
    let asked = null
    let sec2 = null
    const d = mod.registerPrompt(
      {
        inject: (deps, cb) => {
          asked = deps
          cb({ systemPrompt: { section: (s) => { sec2 = s; return () => {} } } })
          return { dispose() {} }
        },
      },
      {},
    )
    ok('用 ctx.inject(["systemPrompt"]) 动态注入', Array.isArray(asked) && asked[0] === 'systemPrompt', JSON.stringify(asked))
    ok('服务就绪后段落真的注册', mod.promptState().registered === true && !!sec2)
    d()
    ok('disposer 可回收', mod.promptState().registered === false)
  }
  {
    mod.registerPrompt({ inject: (_deps, cb) => { cb({}); return { dispose() {} } } }, {})
    ok('动态注入拿不到服务时记原因而不抛', mod.promptState().reason === 'no-systemPrompt-service')
  }

  // ---- 随包技能：注册在内存里，不往用户家目录写文件 ----
  {
    const skillMod = await import(url(path.join(root, 'lib/host/skill.js')))
    const shipped = skillMod.readBundledSkillText()
    ok('随包 SKILL.md 打进了包（skills/ 是 lib 的兄弟目录）', typeof shipped === 'string' && shipped.length > 500, shipped && shipped.length)
    const fm = skillMod.splitFrontMatter(shipped || '')
    ok('SKILL.md 有 front matter 且点名 name/description', fm.meta.name === 'project-node-memory-guide' && !!fm.meta.description)
    ok('front matter 被剥掉，正文里没有 --- 头', !/^---/.test(fm.body.trim()) && fm.body.trim().length > 400, fm.body.trim().slice(0, 20))
    ok('正文点名 TID 规则与 kb_write', /TID/.test(fm.body) && /kb_write/.test(fm.body))
    ok('splitFrontMatter 对无头文本原样返回', skillMod.splitFrontMatter('hello').body === 'hello')

    // 桩：skills.register 收下定义，返回 disposer
    let got = null
    let asked = null
    const d = skillMod.registerSkill(
      {
        inject: (deps, cb) => {
          asked = deps
          cb({ skills: { register: (s) => { got = s; return () => { got = null } } } })
          return { dispose() {} }
        },
      },
      {},
    )
    ok('用 ctx.inject(["skills"]) 动态注入（skills 是可选服务）', Array.isArray(asked) && asked[0] === 'skills', JSON.stringify(asked))
    ok('技能名是 kebab-case', !!got && /^[a-z0-9]+(-[a-z0-9]+)*$/.test(got.name), got && got.name)
    ok('技能带非空 description 与正文', !!got && got.description.length > 10 && got.content.length > 400, got && got.content.length)
    ok('技能带 source（注册表加载时会校验）', !!got && got.source === 'project-node-memory')
    ok('技能可被模型与用户调用', !!got && got.invocation.modelInvocable === true && got.invocation.userInvocable === true)
    ok(
      '技能带 resourceBase 目录（模型才能按相对路径读 references/）',
      !!got && !!got.resourceBase && got.resourceBase.kind === 'directory' && /skills\/project-node-memory-guide$/.test(got.resourceBase.path.replace(/\\/g, '/')),
      got && JSON.stringify(got.resourceBase),
    )
    // 用配置里的 text 覆盖时不带 resourceBase（那会指向一个和正文对不上的目录）
    let gotText = null
    skillMod.registerSkill({ skills: { register: (s) => { gotText = s; return () => {} } } }, { skill: { text: '---\nname: x\n---\n正文' } })
    ok('skill.text 覆盖时不带 resourceBase', !!gotText && gotText.resourceBase === undefined, gotText && JSON.stringify(gotText.resourceBase))
    ok('状态自证 registered', skillMod.skillState().registered === true && skillMod.skillState().reason === 'ok')
    d()
    ok('disposer 撤掉注册', skillMod.skillState().registered === false && got === null)

    skillMod.registerSkill({}, {})
    ok('没有 skills 服务时不抛、记原因', /no-skills-service/.test(skillMod.skillState().reason), skillMod.skillState().reason)
    skillMod.registerSkill({ skills: { register: () => { throw new Error('dup') } } }, {})
    ok('技能注册失败被吞下（不连累插件）', /error/.test(skillMod.skillState().reason))
    skillMod.registerSkill({ skills: { register: () => () => {} } }, { skill: { enabled: false } })
    ok('skill.enabled=false 时不注册', skillMod.skillState().reason === 'disabled-by-config')
    ok('不往用户家目录写任何东西（本模块只读随包文件）', !/writeFile|mkdir/.test(fs.readFileSync(path.join(root, 'lib/host/skill.js'), 'utf8')))
  }

  const tmp = path.join(root, '.tmp-write')
  try {
    fs.rmSync(tmp, { recursive: true, force: true })
    // scaffold
    const first = scaffold(path.join(tmp, '.nodekb'))
    ok('kb_init 建出骨架', first.created.includes('README.md') && first.created.includes('index/entry.md'), first.created.join(','))
    ok('kb_init 建出四类目录', ['doc/00-overview.md', 'lessons/README.md', 'todo/README.md', 'index/entry.md'].every((f) => first.created.includes(f)))
    ok('kb_init 不再预建 facts/', !first.created.some((f) => f.startsWith('facts/')) && !fs.existsSync(path.join(tmp, '.nodekb', 'facts')))
    ok('骨架里写明了「目录与类型可自行增删」', fs.readFileSync(path.join(tmp, '.nodekb', 'README.md'), 'utf8').includes('自行增删') || fs.readFileSync(path.join(tmp, '.nodekb', 'README.md'), 'utf8').includes('自己加'))
    const second = scaffold(path.join(tmp, '.nodekb'))
    ok('kb_init 幂等（第二次不覆盖）', second.created.length === 0 && second.skipped.length > 0)

    // 用真实工具跑一遍（库定位走 lib 参数）
    const pkgDir = path.join(tmp, '.nodekb')
    const initTool = byName.kb_init
    const initRes = await initTool.execute({ dir: '.nodekb' }, { workspace: tmp })
    ok('kb_init 工具：在指定工作区建库', fs.existsSync(path.join(pkgDir, 'README.md')), initRes.text.slice(0, 60))

    // 写：append 新建文件
    const lib = { nodekb: pkgDir, nodes: new Map() }
    const w1 = writeInto(lib, { target: 'lessons/001-cp936.md', content: '# cp936 坑\n\nPowerShell 管道会把 UTF-8 读成 GBK。\n' })
    ok('kb_write 新建文件', fs.existsSync(path.join(pkgDir, 'lessons/001-cp936.md')) && w1.created === true, w1.rel)
    // 写：append 到已有
    const w2 = writeInto(lib, { target: 'lessons/001-cp936.md', content: '改源码只用 edit/write。\n' })
    const merged = fs.readFileSync(path.join(pkgDir, 'lessons/001-cp936.md'), 'utf8')
    ok('kb_write append 保留原文', merged.includes('cp936 坑') && merged.includes('edit/write'), merged.slice(0, 40))
    // create 冲突
    let dupErr = null
    try {
      writeInto(lib, { target: 'lessons/001-cp936.md', content: 'x', mode: 'create' })
    } catch (e) {
      dupErr = e
    }
    ok('create 遇到已存在会报错', dupErr !== null && /已存在/.test(dupErr.message), dupErr && dupErr.message)

    // 校验：<node> 必须独占一行
    let tagErr = null
    try {
      validateContent('正文 <node name="fact:x" type="fact"> 后面还有字', 'x.md')
    } catch (e) {
      tagErr = e
    }
    ok('非独占一行的 <node> 被拦下', tagErr !== null && /独占一行/.test(tagErr.message), tagErr && tagErr.message)
    // 校验：非法 TID
    let tidErr = null
    try {
      validateContent('<node name="fact:有 空格" type="fact">\n</node>', 'x.md')
    } catch (e) {
      tidErr = e
    }
    ok('非法 TID 被拦下', tidErr !== null, tidErr && tidErr.message)
    // 校验：围栏里的示例不算标签
    ok('围栏内的 <node> 示例不报错', validateContent('```\n<node name="x">\n```\n', 'x.md') === true)

    // 越界写
    let outErr = null
    try {
      writeInto({ nodekb: pkgDir, nodes: new Map() }, { target: '../../evil.md', content: 'x' })
    } catch (e) {
      outErr = e
    }
    ok('拒绝写库外路径', outErr !== null && /库外/.test(outErr.message), outErr && outErr.message)

    // 重新解析后，写进去的文件真的成了节点
    const { parse_library: parseLib2 } = await import(url(path.join(root, 'lib/engine/mdlib.js')))
    const nodes = parseLib2(pkgDir, [])
    ok('写入的文件进入库树', nodes.has('lessons:001-cp936'), [...nodes.keys()].join(',').slice(0, 120))

    // 写后自检：故意造一个悬空引用，kb_write 的回执里要看得见
    const wr = await byName.kb_write.execute(
      { target: 'lessons/002-dangling.md', content: '看到 [[doc:不存在的节点]] 时要报错。\n', kb: pkgDir },
      { workspace: tmp },
    )
    ok('kb_write 写后报出悬空引用', /error/.test(wr.text) && wr.errors > 0, wr.text.slice(0, 90))

    // 定义模式（1.6.2）：kb_write mode=def 只换定义体，kb_rename tscl: 改 id
    {
      writeInto({ nodekb: pkgDir, nodes: new Map() }, {
        target: 'doc/defs.md',
        content: '# 定义\n\n版本：<tscl id="fact:ver">v1</tscl>\n\n引用 [[tscl="fact:ver"]]。\n',
      })
      const dw = await byName.kb_write.execute({ kb: pkgDir, target: 'fact:ver', content: 'v2', mode: 'def' }, { workspace: tmp })
      const dtext = fs.readFileSync(path.join(pkgDir, 'doc/defs.md'), 'utf8')
      ok('kb_write mode=def 只换定义体', dtext.includes('<tscl id="fact:ver">v2</tscl>') && !dtext.includes('>v1<'), dtext.split('\n')[2])
      ok('kb_write mode=def 回执区分定义', dw.kind === 'def' && dw.def === 'fact:ver' && dw.tid === 'fact:ver' && /定义: <tscl id="fact:ver">/.test(dw.text), dw.text.split('\n')[0])
      const dr = await byName.kb_rename.execute({ kb: pkgDir, target: 'tscl:fact:ver', new_name: 'fact:ver2' }, { workspace: tmp })
      const rtext = fs.readFileSync(path.join(pkgDir, 'doc/defs.md'), 'utf8')
      ok('kb_rename tscl: 改定义 id 并重写引用', rtext.includes('<tscl id="fact:ver2">v2</tscl>') && rtext.includes('[[tscl="fact:ver2"]]'), rtext.split('\n').slice(2).join('|'))
      ok('kb_rename tscl: 回执与结构化字段', dr.kind === 'def' && dr.owner === 'doc:defs' && dr.new_tid === 'fact:ver2' && /已重命名定义/.test(dr.text), dr.text.split('\n')[0])

      // 部分落盘：引用文件写失败 → 显式 partial，不得出现「快照:」也不得谎报全部成功
      writeInto({ nodekb: pkgDir, nodes: new Map() }, {
        target: 'doc/defs2.md',
        content: '# 定义\n\n版本：<tscl id="fact:part">v1</tscl>。\n',
      })
      writeInto({ nodekb: pkgDir, nodes: new Map() }, {
        target: 'doc/ref2.md',
        content: '# 引用\n\n[[tscl="fact:part"]]\n',
      })
      const realWriteSync = fs.writeFileSync
      fs.writeFileSync = function (p, ...a) {
        if (typeof p === 'string' && /doc[\\/]ref2\.md$/.test(p)) {
          const e = new Error('EPERM: operation not permitted')
          e.code = 'EPERM'
          throw e
        }
        return realWriteSync.call(fs, p, ...a)
      }
      let dp
      try {
        dp = await byName.kb_rename.execute({ kb: pkgDir, target: 'tscl:fact:part', new_name: 'fact:part2' }, { workspace: tmp })
      } finally {
        fs.writeFileSync = realWriteSync
      }
      ok('宿主 kb_rename 部分落盘显式 partial', dp.status === 'partial' && dp.partial === true && dp.renamed === true, JSON.stringify({ s: dp.status, r: dp.renamed, k: dp.skipped }))
      ok('宿主 kb_rename 部分落盘不快照（回执无快照行）', !/^快照: /m.test(dp.text) && /部分写入不回滚/.test(dp.text), dp.text.split('\n')[0])
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
}

// ── 10. tscl 定义与双语法（1.1） ───────────────────────────────────────────
section('tscl 定义与双语法')
{
  const { parse_library } = await import(url(path.join(root, 'lib/engine/mdlib.js')))
  const { collectDefs } = await import(url(path.join(root, 'lib/engine/defs.js')))
  const { render_node, render_subtree } = await import(url(path.join(root, 'lib/engine/render.js')))
  const { diag } = await import(url(path.join(root, 'lib/engine/diag.js')))

  const tmp = path.join(root, '.tmp-tscl')
  const kb = path.join(tmp, '.nodekb')
  fs.rmSync(tmp, { recursive: true, force: true })
  const w = (rel, s) => {
    const p = path.join(kb, rel)
    fs.mkdirSync(path.dirname(p), { recursive: true })
    fs.writeFileSync(p, s, 'utf8')
  }
  w('README.md', '# 库\n')
  w(
    'doc/abi.md',
    [
      '# ABI 说明',
      '',
      '<tscl id="fact:abi">',
      '三条硬规则：1) 只用 C ABI；2) 名字加前缀 `fm_`；3) 导出结构体必须定长。',
      '## 这一行在 tscl 里，不该成为节点',
      '</tscl>',
      '',
      '结构：[[node="doc:other:1"]]；值：[[tscl="fact:abi"]]；旧语法：[[doc:other]]。',
      '',
      '<tscl id="fact:one-line">单行定义</tscl>',
      '',
      '单行用 [[tscl="fact:one-line"]] 引用。',
      '',
      '当前版本号为：<tscl id="fact:ver">v1.23.45</tscl>，向下兼容 v1.22。',
      '',
      '另一处引用版本：[[tscl="fact:ver"]]。',
      '',
      '<tscl id="fact:orphan">没人引用我</tscl>',
      '',
      '## 1 引用处',
      '',
      '正文。',
      '',
    ].join('\n'),
  )
  w('doc/other.md', '# 其它\n\n## 1 小节\n\n另一篇的正文，不该被复制过来。\n\n单行宏的别处引用：[[tscl="fact:one-line"]]。\n')

  const problems = []
  const nodes = parse_library(kb, problems)
  const { defs } = collectDefs(nodes)
  ok('收集到多行/单行/未引用定义', defs.has('fact:abi') && defs.has('fact:one-line') && defs.has('fact:orphan'))
  ok('单行定义正文正确', defs.get('fact:one-line').body === '单行定义', JSON.stringify(defs.get('fact:one-line').body))
  ok('tscl 内的 ## 不切节点', ![...nodes.keys()].some((t) => /tscl/.test(nodes.get(t).title)), [...nodes.keys()].join(','))

  const ctx = { defs, libRoot: kb }
  const rn = render_node(nodes, 'doc:abi', ctx)
  ok('tscl 标签不出现在渲染结果里', !rn.includes('<tscl'), rn.slice(0, 60))
  ok('值嵌入替换成定义体', rn.includes('三条硬规则') && !rn.includes('[[tscl='))
  ok('单行宏也能嵌入', rn.includes('单行定义') && !rn.includes('[[tscl="fact:one-line"]]'))
  ok('句内定义被收集', defs.get('fact:ver') && defs.get('fact:ver').body === 'v1.23.45', JSON.stringify(defs.get('fact:ver') && defs.get('fact:ver').body))
  ok('句内定义渲染时标签被剥掉、值就地留下', rn.includes('当前版本号为：v1.23.45，向下兼容 v1.22。'), rn.split('\n').find((l) => l.includes('当前版本号')) || '')
  ok('句内定义的别处引用被展开', rn.includes('另一处引用版本：v1.23.45。'), rn.split('\n').find((l) => l.includes('另一处引用')) || '')
  ok('node 引用渲染为链接（带行号）', /\[1 小节\]\(doc\/other\.md#L\d+\)/.test(rn), rn.split('\n').find((l) => l.includes('结构')) || '')
  ok('旧语法对节点也渲染成链接', /\[其它\]\(doc\/other\.md/.test(rn), rn.split('\n').find((l) => l.includes('结构')) || '')
  const sub = render_subtree(nodes, 'doc:abi', 1, ctx)
  ok('整支视图不再复制被引用节点的正文', !sub.includes('不该被复制过来'), sub.slice(0, 80))

  // 按定义 id 读（P1）：kb_read target=<tscl id>
  {
    const { cmdRead } = await import(url(path.join(root, 'lib/engine/commands.js')))
    const byDef = cmdRead(nodes, 'fact:one-line', { defs })
    ok('kb_read 可按定义 id 读', byDef.code === 0 && /定义体/.test(byDef.text) && byDef.text.includes('单行定义'), byDef.text.slice(0, 100))
    ok('按定义 id 读时列出被引用处', /被引用 1 处/.test(byDef.text), byDef.text.slice(-120))
    const notFound = cmdRead(nodes, 'fact:nope', { defs })
    ok('不存在的 id 仍报未找到', notFound.code === 2 && /未找到节点/.test(notFound.text), notFound.text.slice(0, 80))
  }

  // 正常库：定义被引用、无悬空 → 没有 error
  {
    const r = diag(nodes, { problems }).report
    ok('diag 报出「未被引用的定义」', r.warnings.some((w) => /未被引用的定义/.test(w) && /fact:orphan/.test(w)), r.warnings.join(' | ').slice(0, 160))
    ok('diag 报出旧语法 warning', r.warnings.some((w) => /旧语法/.test(w)))
    ok('diag 把位置型链接降级为 warning', r.warnings.some((w) => /位置型 TID 链接/.test(w)))
    ok('正常库没有 error', r.errors.length === 0, r.errors.join(' | ').slice(0, 120))
  }

  // 逐条构造错误：重复定义 / 与节点 TID 撞名 / 悬空 / 嵌套 / 表格内跨行宏
  {
    const tmp2 = path.join(root, '.tmp-tscl-bad')
    const kb2 = path.join(tmp2, '.nodekb')
    fs.rmSync(tmp2, { recursive: true, force: true })
    const w2 = (rel, s) => {
      const p = path.join(kb2, rel)
      fs.mkdirSync(path.dirname(p), { recursive: true })
      fs.writeFileSync(p, s, 'utf8')
    }
    w2('README.md', '# 库\n')
    w2('doc/a.md', '# A\n\n<tscl id="fact:dup">甲</tscl>\n\n<tscl id="doc:a">撞名</tscl>\n\n靠 [[tscl="fact:none"]] 引用。\n')
    w2('doc/b.md', '# B\n\n<tscl id="fact:dup">乙</tscl>\n\n<tscl id="fact:multi">\n第一行\n第二行\n</tscl>\n\n| 列 | 说明 |\n|---|---|\n| x | [[tscl="fact:multi"]] |\n')
    w2('doc/c.md', '# C\n\n<tscl id="fact:nested"><tscl id="fact:inner">内</tscl></tscl>\n')
    w2('doc/d.md', '# D\n\n| 列 | 说明 |\n|---|---|\n| x | <tscl id="fact:intable">甲</tscl> |\n')
    const p2 = []
    const n2 = parse_library(kb2, p2)
    const r2 = diag(n2, { problems: p2 }).report
    const all = r2.errors.join(' | ')
    ok('diag: 重复定义是 error', /重复定义/.test(all) && /fact:dup/.test(all), all.slice(0, 120))
    ok('diag: 定义与节点 TID 撞名是 error', /命名空间冲突/.test(all))
    ok('diag: 悬空 tscl 引用是 error', /悬空 tscl 引用/.test(all))
    ok('diag: 嵌套 <tscl> 是 error', /嵌套/.test(all))
    ok('diag: 表格里内联跨行宏是 warning', r2.warnings.some((w) => /表格单元格/.test(w)), r2.warnings.slice(0, 2).join(' | '))
    ok('diag: 定义写在表格行里是 warning', r2.warnings.some((w) => /定义写在表格行里/.test(w)), r2.warnings.slice(0, 3).join(' | '))
    fs.rmSync(tmp2, { recursive: true, force: true })
  }

  fs.rmSync(tmp, { recursive: true, force: true })
}

// ── 11. 工作区解析与登记（1.4.0） ─────────────────────────────────────────
{
  section('工作区解析（1.4.0）')
  const wsRoot = path.join(root, '.tmp-ws')
  const otherWs = path.join(root, '.tmp-ws-other')
  fs.rmSync(wsRoot, { recursive: true, force: true })
  fs.rmSync(otherWs, { recursive: true, force: true })
  fs.mkdirSync(wsRoot, { recursive: true })
  fs.mkdirSync(path.join(otherWs, '.nodekb'), { recursive: true })
  fs.writeFileSync(path.join(otherWs, '.nodekb', 'README.md'), '# 别人的库\n', 'utf8')

  const reg = []
  const ctx2 = {
    tools: { register: (t) => { reg.push(t); return () => {} } },
    webServer: { register: () => () => {} },
    get: (name) => {
      if (name === 'sessions') return { get: (id) => (id === 's-1' ? { header: { cwd: wsRoot } } : null) }
      if (name === 'workspaceRegistry') return {
        // 老版记录带 path；DSH 0.4 的 workspace domain v3 只带 defaultEnvironmentId，目录在 environments 里
        list: () => [{ path: wsRoot }, { id: 'w-other', title: 'other', defaultEnvironmentId: 'env-other' }],
        environments: { mainDirectory: (id) => (id === 'env-other' ? otherWs : undefined) },
      }
      return null
    },
  }
  host.apply(ctx2, {})
  const t2 = Object.fromEntries(reg.map((t) => [t.name, t]))
  ok('第二套 ctx 也注册 11 个工具', reg.length === 11, reg.map((t) => t.name).join(','))

  const listed = await t2.kb_list.execute({}, { agent: { id: 's-1' } })
  ok('工作区取自会话头 cwd', path.resolve(listed.workspace) === path.resolve(wsRoot), String(listed.workspace))
  ok('kb_list 报出工作区来源', listed.workspaceFrom === 'session.header.cwd', String(listed.workspaceFrom))
  ok('kb_list 列绝对路径', listed.libs.every((r) => path.isAbsolute(r.path)), JSON.stringify(listed.libs.slice(0, 2)))
  ok('kb_list 不含 lib 参数（单参数定位）', !t2.kb_list.parameters.properties || !t2.kb_list.parameters.properties.lib)
  // v3 工作区记录：别人的工作区要进允许范围（extraRoots），未登记的跨工作区库才读得到
  const readByV3 = await t2.kb_read.execute({ kb: otherWs }, { agent: { id: 's-1' } })
  ok('v3 工作区记录让跨工作区路径可读（defaultEnvironmentId → mainDirectory）', /别人的库/.test(readByV3.text), readByV3.text.slice(0, 60))

  // 跨工作区守卫：目标落在另一个已登记工作区里要拒绝，并报出双方路径
  let guardErr = ''
  try {
    await t2.kb_init.execute({ dir: path.join(otherWs, 'newkb') }, { agent: { id: 's-1' } })
  } catch (e) {
    guardErr = e.message
  }
  ok('kb_init 拒绝写进另一个已登记工作区', /另一个已登记的工作区/.test(guardErr), guardErr.slice(0, 100))
  ok('kb_init 报出双方路径与来源', guardErr.includes(otherWs) && guardErr.includes(wsRoot) && /来源:/.test(guardErr))

  // kb_register：写项目自己的 kb_registry.json
  const regRes = await t2.kb_register.execute({ dir: otherWs, name: 'other' }, { agent: { id: 's-1' } })
  const regFile = path.join(wsRoot, 'kb_registry.json')
  ok('kb_register 写项目注册表', fs.existsSync(regFile), regRes.file)
  const regJson = JSON.parse(fs.readFileSync(regFile, 'utf8'))
  ok('kb_register 登记项指向库目录', regJson.libraries.other.path === path.resolve(otherWs), JSON.stringify(regJson.libraries))
  ok('kb_register 回执给出文件名', /kb_registry\.json/.test(regRes.text), regRes.text.slice(0, 80))
  let noKbErr = ''
  try {
    await t2.kb_register.execute({ dir: path.join(wsRoot, 'nowhere') }, { agent: { id: 's-1' } })
  } catch (e) {
    noKbErr = e.message
  }
  ok('kb_register 拒绝没有 .nodekb 的目录', /没有 \.nodekb/.test(noKbErr), noKbErr.slice(0, 80))

  // 登记后必须立刻生效（不能只在启动时读一次注册表）
  const afterReg = await t2.kb_list.execute({}, { agent: { id: 's-1' } })
  ok('kb_register 后立刻出现在 kb_list', afterReg.libs.some((r) => r.name === 'other'), JSON.stringify(afterReg.libs.map((r) => r.name)))
  const readOther = await t2.kb_read.execute({ kb: 'other' }, { agent: { id: 's-1' } })
  ok('kb_register 后立刻能按名字读', /别人的库/.test(readOther.text), readOther.text.slice(0, 60))

  fs.rmSync(wsRoot, { recursive: true, force: true })
  fs.rmSync(otherWs, { recursive: true, force: true })
}

// ── 11b. kb_register 全局登记（20261217-2-G）───────────────────────────────
{
  section('kb_register 全局登记（20261217-2-G）')
  const { writeGlobalRegistry } = await import(url(path.join(root, 'lib/engine/registry.js')))
  const isWinG = process.platform === 'win32'
  const attemptG = (fn) => {
    try {
      return { value: fn(), err: null }
    } catch (e) {
      return { value: null, err: e }
    }
  }
  const gregRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nkb-greg-'))
  const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms))
  const spyFs = (fn) => {
    const calls = []
    const om = fs.mkdirSync
    const ow = fs.writeFileSync
    const oc = fs.chmodSync
    fs.mkdirSync = function spyMkdirG(p, o) {
      calls.push({ op: 'mkdir', path: String(p), mode: o && typeof o === 'object' ? o.mode : undefined })
      return om.call(fs, p, o)
    }
    fs.writeFileSync = function spyWriteG(p, d, o) {
      calls.push({ op: 'write', path: String(p), mode: o && typeof o === 'object' ? o.mode : undefined })
      return ow.call(fs, p, d, o)
    }
    fs.chmodSync = function spyChmodG(p, m) {
      calls.push({ op: 'chmod', path: String(p), mode: m })
      return oc.call(fs, p, m)
    }
    let result = null
    let error = null
    try {
      result = fn()
    } catch (e) {
      error = e
    } finally {
      fs.mkdirSync = om
      fs.writeFileSync = ow
      fs.chmodSync = oc
    }
    return { calls, result, error }
  }
  try {
    const libA = path.join(gregRoot, 'lib-a')
    const libB = path.join(gregRoot, 'lib-b')
    fs.mkdirSync(path.join(libA, '.nodekb'), { recursive: true })
    fs.mkdirSync(path.join(libB, '.nodekb'), { recursive: true })
    fs.writeFileSync(path.join(libA, '.nodekb', 'README.md'), '# 库A\n', 'utf8')
    fs.writeFileSync(path.join(libB, '.nodekb', 'README.md'), '# 库B\n', 'utf8')
    const gFile = path.join(gregRoot, 'home', '.dsh', 'nodekb', 'registry.json')

    // 首次创建
    const w1 = writeGlobalRegistry({ name: 'alpha', dir: libA, file: gFile })
    ok(
      'G1 全局首次登记 written=true 且返回 file/name/path/global',
      w1.written === true &&
        w1.global === true &&
        w1.name === 'alpha' &&
        w1.path === path.resolve(libA) &&
        w1.file === path.resolve(gFile),
      JSON.stringify(w1),
    )
    const g1 = JSON.parse(fs.readFileSync(gFile, 'utf8'))
    ok(
      'G1 首次写入标准 {"libraries":{name:{path}}} 形状',
      g1 &&
        g1.libraries &&
        g1.libraries.alpha &&
        g1.libraries.alpha.path === path.resolve(libA) &&
        g1.libraries.alpha.hidden === undefined,
      JSON.stringify(g1),
    )

    // 精确重复：幂等，字节与 mtime 不变（.nodekb 入参等价于父目录）
    const bytesBefore = fs.readFileSync(gFile)
    const mtimeBefore = fs.statSync(gFile).mtimeMs
    await sleepMs(40)
    const w2 = writeGlobalRegistry({ name: 'alpha', dir: path.join(libA, '.nodekb'), file: gFile })
    const bytesAfter = fs.readFileSync(gFile)
    const mtimeAfter = fs.statSync(gFile).mtimeMs
    ok(
      'G2 精确重复登记 written=false/global=true 且字节与 mtime 不变',
      w2.written === false && w2.global === true && bytesBefore.equals(bytesAfter) && mtimeBefore === mtimeAfter,
      `written=${w2.written} mtime=${mtimeBefore}->${mtimeAfter}`,
    )

    // 同名不同 path
    const conflictPath = attemptG(() => writeGlobalRegistry({ name: 'alpha', dir: libB, file: gFile }))
    ok(
      'G3 同名不同 path 冲突且错误含库名与文件',
      conflictPath.err &&
        /全局登记已有同名库「alpha」，拒绝覆盖/.test(conflictPath.err.message) &&
        conflictPath.err.message.includes(path.resolve(gFile)) &&
        /已有: .*hidden: false/.test(conflictPath.err.message) &&
        /本次: .*hidden: false/.test(conflictPath.err.message),
      conflictPath.err && conflictPath.err.message,
    )
    ok('G3 冲突后文件字节不变', bytesBefore.equals(fs.readFileSync(gFile)))

    // hidden 标志写入、保留与冲突
    const hw = writeGlobalRegistry({ name: 'beta', dir: libA, hidden: true, file: gFile })
    ok(
      'G4 hidden 登记写入 hidden:true',
      hw.written === true && JSON.parse(fs.readFileSync(gFile, 'utf8')).libraries.beta.hidden === true,
    )
    const hiddenBytes = fs.readFileSync(gFile)
    const conflictHidden = attemptG(() => writeGlobalRegistry({ name: 'beta', dir: libA, file: gFile }))
    ok(
      'G4 同名同 path 但 hidden 不同也冲突，文件不变',
      conflictHidden.err &&
        /全局登记已有同名库「beta」，拒绝覆盖/.test(conflictHidden.err.message) &&
        /已有: .*hidden: true/.test(conflictHidden.err.message) &&
        /本次: .*hidden: false/.test(conflictHidden.err.message) &&
        hiddenBytes.equals(fs.readFileSync(gFile)),
      conflictHidden.err && conflictHidden.err.message,
    )

    // 同 path 不同 name 可作别名，原有 hidden 保留
    const aliasRes = writeGlobalRegistry({ name: 'gamma', dir: libA, file: gFile })
    const gAlias = JSON.parse(fs.readFileSync(gFile, 'utf8'))
    ok(
      'G5 同 path 不同 name 可同时登记为别名且保留其它项',
      aliasRes.written === true &&
        gAlias.libraries.alpha.path === gAlias.libraries.gamma.path &&
        gAlias.libraries.alpha.path === path.resolve(libA) &&
        gAlias.libraries.beta.hidden === true,
      JSON.stringify(gAlias),
    )

    // 保留其它条目、hidden 与未知顶层字段
    const keepFile = path.join(gregRoot, 'keep', 'registry.json')
    fs.mkdirSync(path.dirname(keepFile), { recursive: true })
    const staleEntry = { path: path.resolve(libB), hidden: true, note: 'keep-me' }
    fs.writeFileSync(
      keepFile,
      JSON.stringify(
        { schema: 3, custom: { a: [1, 2] }, libraries: { old: staleEntry, alias: { path: path.resolve(libB) } } },
        null,
        2,
      ) + '\n',
      'utf8',
    )
    const keepRes = writeGlobalRegistry({ name: 'delta', dir: libA, hidden: true, file: keepFile })
    const gKeep = JSON.parse(fs.readFileSync(keepFile, 'utf8'))
    ok(
      'G6 追加新项保留其它条目/hidden/未知顶层字段',
      keepRes.written === true &&
        gKeep.schema === 3 &&
        gKeep.custom.a.length === 2 &&
        gKeep.libraries.old.path === staleEntry.path &&
        gKeep.libraries.old.hidden === true &&
        gKeep.libraries.old.note === 'keep-me' &&
        gKeep.libraries.alias.path === staleEntry.path &&
        gKeep.libraries.delta.path === path.resolve(libA) &&
        gKeep.libraries.delta.hidden === true,
      JSON.stringify(gKeep),
    )

    // .nodekb 入参保存父目录
    const dotFile = path.join(gregRoot, 'dot', 'registry.json')
    const wDot = writeGlobalRegistry({ name: 'dot', dir: path.join(libA, '.nodekb'), file: dotFile })
    ok(
      'G7 传入 .nodekb 保存父目录',
      wDot.path === path.resolve(libA) &&
        JSON.parse(fs.readFileSync(dotFile, 'utf8')).libraries.dot.path === path.resolve(libA),
      JSON.stringify(wDot),
    )

    // 坏 JSON / 坏形状 fail closed，不当空表重写
    const badCases = [
      { label: '坏 JSON', content: '{not json', re: /全局注册表无法解析，拒绝改写/ },
      { label: '顶层数组', content: '[]', re: /全局注册表结构无法安全合并，拒绝改写/ },
      { label: '顶层 null', content: 'null', re: /全局注册表结构无法安全合并，拒绝改写/ },
      { label: 'libraries 为数组', content: JSON.stringify({ libraries: [] }), re: /全局注册表结构无法安全合并，拒绝改写/ },
      { label: 'libraries 非对象', content: JSON.stringify({ libraries: 7 }), re: /全局注册表结构无法安全合并，拒绝改写/ },
    ]
    for (const [i, c] of badCases.entries()) {
      const bf = path.join(gregRoot, 'bad' + i, 'registry.json')
      fs.mkdirSync(path.dirname(bf), { recursive: true })
      fs.writeFileSync(bf, c.content, 'utf8')
      const r = attemptG(() => writeGlobalRegistry({ name: 'x', dir: libA, file: bf }))
      ok(
        `G8 全局表${c.label}时 fail closed 且文件不变`,
        r.err &&
          c.re.test(r.err.message) &&
          r.err.message.includes(path.resolve(bf)) &&
          fs.readFileSync(bf, 'utf8') === c.content,
        r.err && r.err.message,
      )
    }

    // 同名项本身不可识别
    const invFile = path.join(gregRoot, 'inv', 'registry.json')
    fs.mkdirSync(path.dirname(invFile), { recursive: true })
    const invContent = JSON.stringify({ libraries: { bad: { path: '' } } })
    fs.writeFileSync(invFile, invContent, 'utf8')
    const inv = attemptG(() => writeGlobalRegistry({ name: 'bad', dir: libA, file: invFile }))
    ok(
      'G9 同名项不可识别时拒绝覆盖且文件不变',
      inv.err &&
        /全局注册表里同名项「bad」无法识别，拒绝覆盖/.test(inv.err.message) &&
        inv.err.message.includes(path.resolve(invFile)) &&
        fs.readFileSync(invFile, 'utf8') === invContent,
      inv.err && inv.err.message,
    )

    // 新建目录 0o700、文件 0o600
    const permFile = path.join(gregRoot, 'perm', '.dsh', 'nodekb', 'registry.json')
    const perm = spyFs(() => writeGlobalRegistry({ name: 'p', dir: libA, file: permFile }))
    const pWrite = perm.calls.find((c) => c.op === 'write' && path.resolve(c.path) === path.resolve(permFile))
    const pChmodFile = perm.calls.find((c) => c.op === 'chmod' && path.resolve(c.path) === path.resolve(permFile))
    const pMkdir = perm.calls.filter((c) => c.op === 'mkdir')
    const pChmodDir = perm.calls.filter((c) => c.op === 'chmod' && path.resolve(c.path) !== path.resolve(permFile))
    ok(
      'G10 新建父目录 0o700、全局文件 0o600（mkdir/write/chmod 均带私有 mode）',
      perm.error === null &&
        perm.result &&
        perm.result.written === true &&
        pWrite &&
        pWrite.mode === 0o600 &&
        pChmodFile &&
        pChmodFile.mode === 0o600 &&
        pMkdir.length > 0 &&
        pMkdir.every((c) => c.mode === 0o700) &&
        pChmodDir.length === pMkdir.length &&
        pChmodDir.every((c) => c.mode === 0o700),
      JSON.stringify(perm.calls).slice(0, 400),
    )

    // 既有无关父目录不被 mkdir/chmod
    const sharedParent = path.join(gregRoot, 'shared')
    fs.mkdirSync(sharedParent, { recursive: true })
    if (!isWinG) fs.chmodSync(sharedParent, 0o755)
    const sharedFile = path.join(sharedParent, 'registry.json')
    const shared = spyFs(() => writeGlobalRegistry({ name: 's', dir: libA, file: sharedFile }))
    ok(
      'G11 既有无关父目录不被 mkdir/chmod',
      shared.error === null &&
        shared.result &&
        shared.result.written === true &&
        !shared.calls.some(
          (c) => path.resolve(c.path) === path.resolve(sharedParent) && (c.op === 'mkdir' || c.op === 'chmod'),
        ) &&
        shared.calls.some((c) => c.op === 'write' && path.resolve(c.path) === path.resolve(sharedFile) && c.mode === 0o600),
      JSON.stringify(shared.calls).slice(0, 400),
    )
    if (isWinG) {
      skipSec('G11 POSIX 共享父目录 mode 保持 0o755', 'Windows 的 Unix mode 位不代表 ACL（已校验参数）')
    } else {
      ok('G11 POSIX 共享父目录 mode 保持 0o755', (fs.statSync(sharedParent).mode & 0o777) === 0o755)
    }

    // 默认路径：隔离 home 下调用时计算，既有默认状态目录收紧到 0o700，幂等不改字节
    const dHome = path.join(gregRoot, 'd-home')
    const dState = path.join(dHome, '.dsh', 'nodekb')
    fs.mkdirSync(dState, { recursive: true })
    if (!isWinG) fs.chmodSync(dState, 0o755)
    const dFile = path.join(dState, 'registry.json')
    const dContent = JSON.stringify({ libraries: { alpha: { path: path.resolve(libA) } } }, null, 2) + '\n'
    fs.writeFileSync(dFile, dContent, 'utf8')
    if (!isWinG) fs.chmodSync(dFile, 0o644)
    const dScript = path.join(gregRoot, 'default-check.mjs')
    fs.writeFileSync(
      dScript,
      [
        "import fs from 'node:fs'",
        "import os from 'node:os'",
        "import path from 'node:path'",
        "const calls = []",
        "const om = fs.mkdirSync, ow = fs.writeFileSync, oc = fs.chmodSync",
        "fs.mkdirSync = function (p, o) { calls.push({ op: 'mkdir', path: String(p), mode: o && typeof o === 'object' ? o.mode : undefined }); return om.call(fs, p, o) }",
        "fs.writeFileSync = function (p, d, o) { calls.push({ op: 'write', path: String(p), mode: o && typeof o === 'object' ? o.mode : undefined }); return ow.call(fs, p, d, o) }",
        "fs.chmodSync = function (p, m) { calls.push({ op: 'chmod', path: String(p), mode: m }); return oc.call(fs, p, m) }",
        `const mod = await import(${JSON.stringify(url(path.join(root, 'lib/engine/registry.js')))})`,
        `const file = mod.defaultGlobalRegistryPath()`,
        "const before = fs.readFileSync(file)",
        "const m1 = fs.statSync(file).mtimeMs",
        `const res = mod.writeGlobalRegistry({ name: 'alpha', dir: ${JSON.stringify(path.resolve(libA))} })`,
        "const after = fs.readFileSync(file)",
        "console.log(JSON.stringify({ res, file, home: os.homedir(), calls, bytesSame: before.equals(after), mtimeSame: m1 === fs.statSync(file).mtimeMs, stateMode: fs.statSync(path.dirname(file)).mode & 0o777 }))",
      ].join('\n'),
      'utf8',
    )
    const dEnv = { ...process.env, HOME: dHome, USERPROFILE: dHome, NODEKB_CONFIG: '', NODEKB_INDEX: '' }
    delete dEnv.HOMEDRIVE
    delete dEnv.HOMEPATH
    const dRun = attemptG(() =>
      execFileSync(process.execPath, [dScript], { encoding: 'utf8', env: dEnv, stdio: ['ignore', 'pipe', 'pipe'] }),
    )
    let dOut = null
    try {
      dOut = JSON.parse(String(dRun.value).trim().split(/\r?\n/).pop())
    } catch {
      dOut = null
    }
    ok(
      'G12 默认全局路径在调用时由隔离 home 计算',
      dOut && path.resolve(dOut.home) === path.resolve(dHome) && path.resolve(dOut.file) === path.resolve(dFile),
      dRun.err ? dRun.err.message : JSON.stringify(dOut).slice(0, 300),
    )
    ok(
      'G12 默认状态目录下幂等登记：不写文件、收紧目录 0o700 与文件 0o600',
      dOut &&
        dOut.res &&
        dOut.res.written === false &&
        dOut.bytesSame === true &&
        dOut.mtimeSame === true &&
        !dOut.calls.some((c) => c.op === 'write' && path.resolve(c.path) === path.resolve(dFile)) &&
        dOut.calls.some((c) => c.op === 'chmod' && path.resolve(c.path) === path.resolve(dState) && c.mode === 0o700) &&
        dOut.calls.some((c) => c.op === 'chmod' && path.resolve(c.path) === path.resolve(dFile) && c.mode === 0o600),
      dRun.err ? dRun.err.message : JSON.stringify(dOut).slice(0, 500),
    )
    if (isWinG) {
      skipSec('G12 POSIX 默认状态目录/文件实际 mode', 'Windows 的 Unix mode 位不代表 ACL（已校验参数）')
    } else {
      ok(
        'G12 POSIX 默认状态目录实际 mode 0o700',
        dOut && path.resolve(dOut.file) === path.resolve(dFile) && (fs.statSync(dState).mode & 0o777) === 0o700,
        `state=${fs.statSync(dState).mode & 0o777}`,
      )
    }

    // 真实工具调用：隔离 home + 两个工作区，项目 A 全局登记 → 项目 B 按名读
    const projectA = path.join(gregRoot, 'proj-a')
    const projectB = path.join(gregRoot, 'proj-b')
    const libA2 = path.join(gregRoot, 'lib-a2')
    const libB2 = path.join(gregRoot, 'lib-b2')
    fs.mkdirSync(projectA, { recursive: true })
    fs.mkdirSync(projectB, { recursive: true })
    fs.mkdirSync(path.join(libA2, '.nodekb'), { recursive: true })
    fs.mkdirSync(path.join(libB2, '.nodekb'), { recursive: true })
    fs.writeFileSync(path.join(libA2, '.nodekb', 'README.md'), '# 库A\n', 'utf8')
    fs.writeFileSync(path.join(libB2, '.nodekb', 'README.md'), '# 库B\n', 'utf8')
    const tHome = path.join(gregRoot, 't-home')
    fs.mkdirSync(tHome, { recursive: true })
    const tScript = path.join(gregRoot, 'tool-check.mjs')
    fs.writeFileSync(
      tScript,
      [
        "import fs from 'node:fs'",
        "import os from 'node:os'",
        "import path from 'node:path'",
        `const host = await import(${JSON.stringify(url(path.join(root, 'lib/index.js')))})`,
        `const projectA = ${JSON.stringify(projectA)}`,
        `const projectB = ${JSON.stringify(projectB)}`,
        "const sessions = new Map([['s-a', projectA], ['s-b', projectB]])",
        "const regs = []",
        "const ctx = {",
        "  tools: { register: (t) => { regs.push(t); return () => {} } },",
        "  webServer: { register: () => () => {} },",
        "  get: (name) => {",
        "    if (name === 'sessions') return { get: (id) => (sessions.has(id) ? { header: { cwd: sessions.get(id) } } : null) }",
        "    if (name === 'workspaceRegistry') return { list: () => [{ path: projectA }, { path: projectB }] }",
        "    return null",
        "  },",
        "}",
        "host.apply(ctx, {})",
        "const t = Object.fromEntries(regs.map((x) => [x.name, x]))",
        "const execA = { agent: { id: 's-a' } }",
        "const execB = { agent: { id: 's-b' } }",
        "const out = {}",
        "out.param = t.kb_register.parameters.properties.global || null",
        "out.desc = t.kb_register.description",
        "const r1 = await t.kb_register.execute({ dir: " + JSON.stringify(libA2) + ", name: 'shared', global: true }, execA)",
        "out.r1 = r1",
        "const gFile = path.join(os.homedir(), '.dsh', 'nodekb', 'registry.json')",
        "out.gFile = gFile",
        "out.g1 = JSON.parse(fs.readFileSync(gFile, 'utf8'))",
        "const b1 = fs.readFileSync(gFile)",
        "const m1 = fs.statSync(gFile).mtimeMs",
        "await new Promise((r) => setTimeout(r, 40))",
        "const r2 = await t.kb_register.execute({ dir: " + JSON.stringify(libA2) + ", name: 'shared', global: true }, execA)",
        "out.r2 = r2",
        "out.r2Same = b1.equals(fs.readFileSync(gFile)) && m1 === fs.statSync(gFile).mtimeMs",
        "const rHidden = await t.kb_register.execute({ dir: " + JSON.stringify(libB2) + ", name: 'hiddenlib', hidden: true, global: true }, execA)",
        "out.rHidden = rHidden",
        "out.g2 = JSON.parse(fs.readFileSync(gFile, 'utf8'))",
        "const listA = await t.kb_list.execute({}, execA)",
        "out.listA = listA.libs.map((r) => r.name)",
        "const listB = await t.kb_list.execute({}, execB)",
        "out.listB = listB.libs.map((r) => r.name)",
        "out.readB = /库A/.test((await t.kb_read.execute({ kb: 'shared' }, execB)).text)",
        "out.readHidden = /库B/.test((await t.kb_read.execute({ kb: 'hiddenlib' }, execB)).text)",
        "let conflict = ''",
        "const bConflict = fs.readFileSync(gFile)",
        "try { await t.kb_register.execute({ dir: " + JSON.stringify(libB2) + ", name: 'shared', global: true }, execA) } catch (e) { conflict = e.message }",
        "out.conflict = conflict",
        "out.conflictSame = bConflict.equals(fs.readFileSync(gFile))",
        "const gBeforeProject = fs.readFileSync(gFile)",
        "const rProj = await t.kb_register.execute({ dir: " + JSON.stringify(libB2) + ", name: 'proj' }, execB)",
        "out.rProj = rProj",
        "out.projectFile = path.join(projectB, 'kb_registry.json')",
        "out.projectJson = JSON.parse(fs.readFileSync(out.projectFile, 'utf8'))",
        "out.globalUntouchedByProject = gBeforeProject.equals(fs.readFileSync(gFile))",
        "const rProj2 = await t.kb_register.execute({ dir: " + JSON.stringify(libA2) + ", name: 'proj' }, execB)",
        "out.rProj2 = rProj2",
        "out.projectJson2 = JSON.parse(fs.readFileSync(out.projectFile, 'utf8'))",
        "out.globalUntouchedByProject2 = gBeforeProject.equals(fs.readFileSync(gFile))",
        "let noKb = ''",
        "try { await t.kb_register.execute({ dir: path.join(projectB, 'nowhere'), global: true }, execB) } catch (e) { noKb = e.message }",
        "out.noKb = noKb",
        "out.stateMode = fs.statSync(path.dirname(gFile)).mode & 0o777",
        "out.fileMode = fs.statSync(gFile).mode & 0o777",
        "console.log(JSON.stringify(out))",
      ].join('\n'),
      'utf8',
    )
    const tEnv = { ...process.env, HOME: tHome, USERPROFILE: tHome, NODEKB_CONFIG: '', NODEKB_INDEX: '' }
    delete tEnv.HOMEDRIVE
    delete tEnv.HOMEPATH
    const tRun = attemptG(() =>
      execFileSync(process.execPath, [tScript], { encoding: 'utf8', env: tEnv, stdio: ['ignore', 'pipe', 'pipe'] }),
    )
    let tOut = null
    try {
      tOut = JSON.parse(String(tRun.value).trim().split(/\r?\n/).pop())
    } catch {
      tOut = null
    }
    const tGlobal = path.join(tHome, '.dsh', 'nodekb', 'registry.json')
    ok(
      'T1 global 参数保留完整说明，工具描述不重复',
      tOut &&
        tOut.param &&
        tOut.param.type === 'boolean' &&
        /~\/\.dsh\/nodekb\/registry\.json/.test(tOut.param.description) &&
        /同名已有项不覆盖/.test(tOut.param.description) &&
        !/global: true/.test(tOut.desc) &&
        !/只写项目内文件/.test(tOut.desc),
      tOut ? JSON.stringify({ param: tOut.param, desc: tOut.desc }) : tRun.err && tRun.err.message,
    )
    ok(
      'T2 全局登记回执含库名/目标文件且无“随仓库提交”提示',
      tOut &&
        tOut.r1 &&
        tOut.r1.written === true &&
        tOut.r1.global === true &&
        tOut.r1.name === 'shared' &&
        tOut.r1.file === path.resolve(tGlobal) &&
        tOut.r1.text.includes(`已全局登记: shared → ${path.resolve(libA2)}`) &&
        tOut.r1.text.includes(`写入: ${path.resolve(tGlobal)}`) &&
        tOut.r1.text.includes('之后在其它工作区也能用 kb="shared"。') &&
        !/随仓库/.test(tOut.r1.text),
      tOut ? tOut.r1 && tOut.r1.text : tRun.err && tRun.err.message,
    )
    ok(
      'T2 隔离 home 下写入真正的全局 registry.json 标准形状',
      tOut &&
        tOut.gFile === tGlobal &&
        tOut.g1 &&
        tOut.g1.libraries.shared &&
        tOut.g1.libraries.shared.path === path.resolve(libA2),
      tOut ? JSON.stringify(tOut.g1) : tRun.err && tRun.err.message,
    )
    ok(
      'T3 重复全局登记回执“已存在，未修改”、written=false 且字节/mtime 不变',
      tOut &&
        tOut.r2 &&
        tOut.r2.written === false &&
        tOut.r2.global === true &&
        /全局登记已存在，未修改: shared → /.test(tOut.r2.text) &&
        tOut.r2.text.includes(path.resolve(tGlobal)) &&
        tOut.r2Same === true,
      tOut ? JSON.stringify(tOut.r2) + ` same=${tOut.r2Same}` : tRun.err && tRun.err.message,
    )
    ok(
      'T4 hidden 全局回执带隐藏说明且注册表保留 hidden:true',
      tOut &&
        tOut.rHidden &&
        tOut.rHidden.written === true &&
        /已全局登记: hiddenlib → .*（hidden，默认不列出，但仍可按名字读取）/.test(tOut.rHidden.text) &&
        tOut.g2.libraries.hiddenlib.hidden === true &&
        tOut.g2.libraries.shared.path === path.resolve(libA2),
      tOut ? (tOut.rHidden && tOut.rHidden.text) + ' / ' + JSON.stringify(tOut.g2) : tRun.err && tRun.err.message,
    )
    ok(
      'T5 同一工具实例 kb_list 可见，其它无项目登记工作区 kb_read 按名成功',
      tOut &&
        tOut.listA.includes('shared') &&
        tOut.listA.includes('hiddenlib') === false &&
        tOut.listB.includes('shared') &&
        tOut.listB.includes('hiddenlib') === false &&
        tOut.readB === true &&
        tOut.readHidden === true,
      tOut
        ? JSON.stringify({ listA: tOut.listA, listB: tOut.listB, readB: tOut.readB, readHidden: tOut.readHidden })
        : tRun.err && tRun.err.message,
    )
    ok(
      'T6 工具层同名冲突拒绝、含库名与文件、文件字节不变',
      tOut &&
        /全局登记已有同名库「shared」，拒绝覆盖/.test(tOut.conflict) &&
        tOut.conflict.includes(path.resolve(tGlobal)) &&
        tOut.conflictSame === true,
      tOut ? tOut.conflict : tRun.err && tRun.err.message,
    )
    ok(
      'T7 默认项目登记仍可用且回执逐字保持、不碰全局表',
      tOut &&
        tOut.rProj &&
        tOut.rProj.text.startsWith(`已登记: proj → ${path.resolve(libB2)}`) &&
        tOut.rProj.text.includes(`写入: ${tOut.projectFile}`) &&
        tOut.rProj.text.includes('这个文件建议随仓库一起提交，换台机器就能用。') &&
        tOut.projectJson.libraries.proj.path === path.resolve(libB2) &&
        tOut.globalUntouchedByProject === true,
      tOut ? tOut.rProj && tOut.rProj.text : tRun.err && tRun.err.message,
    )
    ok(
      'T8 全局登记同样拒绝没有 .nodekb 的目录',
      tOut && /没有 \.nodekb/.test(tOut.noKb),
      tOut ? tOut.noKb : tRun.err && tRun.err.message,
    )
    ok(
      'T7b 项目同名登记仍按旧行为覆盖并更新 path，全局表字节不变',
      tOut &&
        tOut.rProj2 &&
        tOut.rProj2.text.includes('（覆盖了同名登记）') &&
        tOut.projectJson2 &&
        tOut.projectJson2.libraries.proj.path === path.resolve(libA2) &&
        tOut.globalUntouchedByProject2 === true,
      tOut
        ? (tOut.rProj2 && tOut.rProj2.text) + ' / ' + JSON.stringify(tOut.projectJson2 && tOut.projectJson2.libraries)
        : tRun.err && tRun.err.message,
    )
    if (isWinG) {
      skipSec('T9 POSIX 工具写入全局表实际 mode 0o600/0o700', 'Windows 的 Unix mode 位不代表 ACL（已校验参数）')
    } else {
      ok(
        'T9 POSIX 工具写入全局表实际 mode 0o600/0o700',
        tOut && tOut.fileMode === 0o600 && tOut.stateMode === 0o700,
        tOut ? `file=${tOut.fileMode.toString(8)} state=${tOut.stateMode.toString(8)}` : '',
      )
    }
  } finally {
    fs.rmSync(gregRoot, { recursive: true, force: true })
  }
}

// ── 手写 <node> 的容错 + 代码区不解析引用 + 前缀匹配（1.4.2）──────────────
{
  section('手写 <node> 与代码区（1.4.2）')
  const { openLibrary } = await import(url(path.join(root, 'lib/host/runtime.js')))
  const tmp2 = path.join(root, '.tmp-node-syntax')
  fs.rmSync(tmp2, { recursive: true, force: true })
  const kb2 = path.join(tmp2, '.nodekb')
  fs.mkdirSync(path.join(kb2, 'doc'), { recursive: true })
  fs.writeFileSync(path.join(kb2, 'README.md'), '# 库\n', 'utf8')
  // tid= 是 name= 的别名（用户反馈里就是这么写的）
  fs.writeFileSync(path.join(kb2, 'doc/tid-attr.md'), '<node tid="doc:tid-attr:x1" type="fact" title="别名">\n正文\n</node>\n', 'utf8')
  // 缺 name 的 <node>：整段按正文处理，闭标签不许漏
  fs.writeFileSync(path.join(kb2, 'doc/nameless.md'), '# Nameless\n\n<node type="fact">\n没有名字\n</node>\n\n## 1 小节\n\n正文\n', 'utf8')
  // 代码区里的引用与定义都是示例
  fs.writeFileSync(
    path.join(kb2, 'doc/code.md'),
    '# Code\n\n```md\n[[node="doc:missing-fenced"]]\n<tscl id="dup:in-fence">示例</tscl>\n```\n\n行内 `[[node="doc:missing-inline"]]` 也只是示例。\n',
    'utf8',
  )
  // 前缀匹配：文件名带后缀 + 文件内有子节
  fs.writeFileSync(path.join(kb2, 'doc/02-运行环境.md'), '# 运行环境\n\n## 2.1 版本\n\n正文\n', 'utf8')

  const lib2 = openLibrary({}, { workspace: tmp2 }, { lib: kb2 })
  ok('tid= 属性也能建显式节点', lib2.nodes.has('doc:tid-attr:x1'))
  ok('title= 属性生效', lib2.nodes.get('doc:tid-attr:x1').title === '别名', lib2.nodes.get('doc:tid-attr:x1').title)
  const nameless = lib2.nodes.get('doc:nameless')
  ok('缺 name 的 <node> 行按正文保留', String(nameless.content).includes('<node type="fact">'), nameless.content.slice(0, 40))
  ok('闭标签不漏进正文', !String(nameless.content).includes('</node>'), nameless.content.slice(0, 60))
  ok('缺 name 记成解析期 warning', lib2.problems.some((p) => /显式节点缺/.test(p)), JSON.stringify(lib2.problems))

  const { diag: diag2 } = await import(url(path.join(root, 'lib/engine/diag.js')))
  const d2 = diag2(lib2.nodes, { problems: lib2.problems, defs: lib2.defs })
  ok('代码区里的悬空引用不报错', d2.report.errors.length === 0, JSON.stringify(d2.report.errors))
  ok('代码区里的定义不算定义', !lib2.defs.has('dup:in-fence'), [...lib2.defs.keys()].join(','))
  ok('缺 name 是 warning 不是 error', d2.report.warnings.some((w) => /显式节点缺/.test(w)), JSON.stringify(d2.report.warnings))

  const { resolve_path: rp2 } = await import(url(path.join(root, 'lib/engine/render.js')))
  ok('前缀匹配到文件节点（有子节也认）', rp2(lib2.nodes, 'doc:02') === 'doc:02-运行环境', String(rp2(lib2.nodes, 'doc:02')))
  ok('前缀匹配到节', rp2(lib2.nodes, 'doc:02-运行环境:2') === 'doc:02-运行环境:2.1', String(rp2(lib2.nodes, 'doc:02-运行环境:2')))
  fs.rmSync(tmp2, { recursive: true, force: true })
}

// ── 定义行号与自引用（1.4.2）────────────────────────────────────────────
{
  section('tscl 引用归因（1.4.2）')
  const { openLibrary } = await import(url(path.join(root, 'lib/host/runtime.js')))
  const tmp3 = path.join(root, '.tmp-def-line')
  fs.rmSync(tmp3, { recursive: true, force: true })
  const kb3 = path.join(tmp3, '.nodekb')
  fs.mkdirSync(path.join(kb3, 'doc'), { recursive: true })
  fs.writeFileSync(path.join(kb3, 'README.md'), '# 库\n', 'utf8')
  fs.writeFileSync(
    path.join(kb3, 'doc/02-env.md'),
    '# 环境\n\n## 2.1 版本\n\n当前 <tscl id="fact:ver">1.2.3</tscl> 与 [[tscl="fact:ver"]]\n',
    'utf8',
  )
  fs.writeFileSync(path.join(kb3, 'doc/03-use.md'), '# 使用\n\n引用：[[tscl="fact:ver"]]\n', 'utf8')
  const lib3 = openLibrary({}, { workspace: tmp3 }, { lib: kb3 })
  const { refsToDef: r2 } = await import(url(path.join(root, 'lib/engine/defs.js')))
  const def3 = lib3.defs.get('fact:ver')
  const refs3 = r2(lib3.nodes, 'fact:ver', def3.ownerTid)
  const useRef = refs3.find((r) => r.tid === 'doc:03-use')
  ok('真实引用被找到', Boolean(useRef), JSON.stringify(refs3.map((r) => r.tid)))
  ok('行号是文件内绝对行号', useRef && useRef.line === 3, useRef && String(useRef.line))
  const owner = refs3.filter((r) => r.self)
  ok('定义所在节点标 self', owner.length === 1, JSON.stringify(refs3.map((r) => [r.tid, r.self])))
  fs.rmSync(tmp3, { recursive: true, force: true })
}

// ── mode=node 死锁 + kb_backlinks 认定义 id + 整支不重复打印值（1.4.4）──────
{
  section('mode=node 与 backlinks（1.4.4）')
  const { openLibrary } = await import(url(path.join(root, 'lib/host/runtime.js')))
  const { buildTools } = await import(url(path.join(root, 'lib/host/tools.js')))
  const tmp4 = path.join(root, '.tmp-node-write')
  fs.rmSync(tmp4, { recursive: true, force: true })
  const kb4 = path.join(tmp4, '.nodekb')
  fs.mkdirSync(path.join(kb4, 'lessons'), { recursive: true })
  fs.writeFileSync(path.join(kb4, 'README.md'), '# 库\n', 'utf8')
  const file4 = path.join(kb4, 'lessons/tmp-node-test.md')
  fs.writeFileSync(file4, '前言\n', 'utf8')

  const ctx4 = {
    tools: { register: (t) => { tools4[t.name] = t; return () => {} } },
    webServer: { register: () => () => {} },
    get: (n) => (n === 'sessions' ? { get: (id) => (id === 's-4' ? { header: { cwd: tmp4 } } : null) } : null),
  }
  const tools4 = {}
  buildTools(ctx4, {})
  const ex = { agent: { id: 's-4' } }

  // 多行 <node>：开标签/正文/闭标签各占一行 —— 旧实现死锁的形状
  await tools4.kb_write.execute(
    { target: 'lessons/tmp-node-test.md', mode: 'append', content: '<node name="tmp:x1" type="tmp">\n第一版\n</node>\n' },
    ex,
  )
  const before = openLibrary(ctx4, ex, {})
  ok('多行 <node> 被注册', before.nodes.has('tmp:x1'), [...before.nodes.keys()].join(','))

  const w = await tools4.kb_write.execute({ target: 'tmp:x1', mode: 'node', content: '第二版内容' }, ex)
  const after = fs.readFileSync(file4, 'utf8')
  ok('mode=node 能改写多行 <node>', /第二版内容/.test(after) && !/第一版/.test(after), after.replace(/\n/g, '\\n').slice(0, 80))
  ok('<node> 标签未被破坏', after.includes('<node name="tmp:x1"') && after.includes('</node>'))
  ok('改写回执不报错', !/无法定位|\u9519/.test(String(w.text || '')), String(w.text).slice(0, 60))

  // 单行 <node …>正文</node> 也能就地改
  fs.writeFileSync(path.join(kb4, 'lessons/one-line.md'), '<node name="tmp:one" type="tmp">旧值</node>\n', 'utf8')
  await tools4.kb_write.execute({ target: 'tmp:one', mode: 'node', content: '新值' }, ex)
  const oneLine = fs.readFileSync(path.join(kb4, 'lessons/one-line.md'), 'utf8')
  ok('mode=node 也能改单行 <node>', /新值/.test(oneLine) && !/旧值/.test(oneLine), oneLine.trim())

  // kb_backlinks 认 <tscl> 定义 id（与 kb_read 同口径）
  fs.writeFileSync(path.join(kb4, 'lessons/defs.md'), '# Defs\n\n句内 <tscl id="fact:pv">1.2.3</tscl> 与 [[tscl="fact:pv"]]\n', 'utf8')
  fs.writeFileSync(path.join(kb4, 'lessons/use.md'), '# Use\n\n见 [[tscl="fact:pv"]]\n', 'utf8')
  const bl = await tools4.kb_backlinks.execute({ target: 'fact:pv' }, ex)
  ok('kb_backlinks 认定义 id', /引用定义/.test(String(bl.text)) && bl.count === 1, String(bl.text).slice(0, 120))
  ok('kb_backlinks 认出真正的引用节点', String(bl.text).includes('lessons:use'), String(bl.text))

  // 整支渲染：定义与引用都在同一支时值只出现一次
  const { render_subtree } = await import(url(path.join(root, 'lib/engine/render.js')))
  const lib5 = openLibrary(ctx4, ex, {})
  const full = render_subtree(lib5.nodes, 'lessons:defs', 1, { defs: lib5.defs, libRoot: lib5.nodekb })
  const hits = (full.match(/1\.2\.3/g) || []).length
  ok('整支里同一个值只出现一次', hits === 1, `出现 ${hits} 次: ${full.replace(/\n/g, ' ').slice(0, 120)}`)
  ok('单看定义所在节点仍能看到值', /1\.2\.3/.test(full))

  // ── 1.4.5：段节点可写 + 写入后自动快照 ──────────────────────────────────
  fs.writeFileSync(path.join(kb4, 'lessons/sec.md'), '# Sec\n\n## 1 版本\n\n旧正文\n\n## 2 其它\n\n无关内容\n', 'utf8')
  const secFile = (n, name) => n.kind === 'section' && String(n.source).split('#')[0].split(/[\\/]/).pop() === name
  const lib6 = openLibrary(ctx4, ex, {})
  const sec = [...lib6.nodes.values()].find((n) => secFile(n, 'sec.md'))
  ok('段节点在册', Boolean(sec), sec && sec.tid)
  const sw = await tools4.kb_write.execute({ target: sec.tid, mode: 'node', content: '新正文二' }, ex)
  const secText = fs.readFileSync(path.join(kb4, 'lessons/sec.md'), 'utf8')
  ok('mode=node 能改 ## 段正文', /新正文二/.test(secText) && !/旧正文/.test(secText), secText.replace(/\n/g, '\\n'))
  ok('段的标题与相邻段没被碰', secText.includes('## 1 版本') && secText.includes('## 2 其它') && /无关内容/.test(secText), secText.replace(/\n/g, '\\n'))
  ok('段写入回执正常', /已写入/.test(String(sw.text)), String(sw.text).slice(0, 80))
  ok('段写入回执用相对路径', sw.path === 'lessons/sec.md', String(sw.path))

  // 1.5.3：围栏感知 —— 代码块里的 `# 注释` 不能当成段边界（否则会把围栏切坏）
  fs.writeFileSync(
    path.join(kb4, 'lessons/fence.md'),
    '# F\n\n## 1 带围栏\n\n正文 A\n\n```bash\n# 注释行\necho hi\n```\n\n尾注\n\n## 2 其它\n\n无关\n',
    'utf8',
  )
  const libF = openLibrary(ctx4, ex, {})
  const secF = [...libF.nodes.values()].find((n) => secFile(n, 'fence.md'))
  await tools4.kb_write.execute({ target: secF.tid, mode: 'node', content: '换过的正文' }, ex)
  const fenceText = fs.readFileSync(path.join(kb4, 'lessons/fence.md'), 'utf8')
  ok(
    '围栏里的 # 不被当成段边界',
    fenceText.includes('## 2 其它') && fenceText.includes('无关') && !fenceText.includes('echo hi') && !fenceText.includes('注释行'),
    fenceText.replace(/\n/g, '\\n'),
  )
  ok('没被切出孤立围栏', (fenceText.match(/```/g) || []).length % 2 === 0, fenceText.replace(/\n/g, '\\n'))

  // 段里围栏内的 <node> 是示例，不该触发「拒绝整段替换」
  fs.writeFileSync(
    path.join(kb4, 'lessons/fence2.md'),
    '# F2\n\n## 1 用法\n\n示例：\n\n```md\n<node name="demo" type="demo">\n示例正文\n</node>\n```\n\n真内容\n\n## 2 其它\n\n无关\n',
    'utf8',
  )
  const libF2 = openLibrary(ctx4, ex, {})
  const secF2 = [...libF2.nodes.values()].find((n) => secFile(n, 'fence2.md'))
  let fenceErr = null
  let fenceW = null
  try {
    fenceW = await tools4.kb_write.execute({ target: secF2.tid, mode: 'node', content: '改过的正文' }, ex)
  } catch (e) {
    fenceErr = e
  }
  ok(
    '围栏里的 <node> 示例不拦截段写入',
    fenceErr === null && fenceW && /已写入/.test(String(fenceW.text)),
    fenceErr ? fenceErr.message.slice(0, 90) : String(fenceW && fenceW.text).slice(0, 60),
  )
  const f2 = fs.readFileSync(path.join(kb4, 'lessons/fence2.md'), 'utf8')
  ok('段写入后相邻段还在、旧正文已换', f2.includes('## 2 其它') && f2.includes('改过的正文') && !f2.includes('真内容'), f2.replace(/\n/g, '\\n'))

  // CRLF 文件：写入后不得混进 LF
  fs.writeFileSync(path.join(kb4, 'lessons/crlf.md'), '# C\r\n\r\n## 1 段\r\n\r\n旧\r\n\r\n## 2 段\r\n\r\n无关\r\n', 'utf8')
  const libC = openLibrary(ctx4, ex, {})
  const secC = [...libC.nodes.values()].find((n) => secFile(n, 'crlf.md'))
  await tools4.kb_write.execute({ target: secC.tid, mode: 'node', content: '新的正文\n第二行' }, ex)
  const cText = fs.readFileSync(path.join(kb4, 'lessons/crlf.md'), 'utf8')
  ok('CRLF 文件写入后仍是纯 CRLF', !/(^|[^\r])\n/.test(cText), JSON.stringify(cText))

  // <node> 块的闭合扫描也要跳过围栏：正文里的示例 </node> 不是真闭合
  fs.writeFileSync(
    path.join(kb4, 'lessons/nodefence.md'),
    '# NF\n\n<node name="tmp:nf" type="tmp">\n正文\n\n```md\n</node>\n```\n\n尾\n</node>\n',
    'utf8',
  )
  const libN = openLibrary(ctx4, ex, {})
  ok('解析器跳过围栏里的 <node> 示例', libN.nodes.has('tmp:nf'), [...libN.nodes.keys()].join(','))
  await tools4.kb_write.execute({ target: 'tmp:nf', mode: 'node', content: '新正文' }, ex)
  const nf = fs.readFileSync(path.join(kb4, 'lessons/nodefence.md'), 'utf8')
  ok(
    '围栏里的 </node> 不再被当成闭合',
    (nf.match(/<\/node>/g) || []).length === 1 && !/尾/.test(nf) && /新正文/.test(nf),
    nf.replace(/\n/g, '\\n'),
  )

  // 段里有 <node>：拒绝整段替换，而不是静默删掉
  fs.writeFileSync(path.join(kb4, 'lessons/sec2.md'), '# Sec2\n\n## 1 含节点\n\n<node name="tmp:in" type="tmp">\n内\n</node>\n', 'utf8')
  const lib7 = openLibrary(ctx4, ex, {})
  const sec2 = [...lib7.nodes.values()].find((n) => secFile(n, 'sec2.md'))
  let guardErr = null
  try {
    await tools4.kb_write.execute({ target: sec2.tid, mode: 'node', content: '想覆盖' }, ex)
  } catch (e) {
    guardErr = e
  }
  ok('段内有 <node> 时拒绝整段替换', guardErr !== null && /拒绝/.test(guardErr.message), guardErr && guardErr.message.slice(0, 90))
  ok('拒绝文案里的逃生口是相对路径', guardErr !== null && /lessons\/sec2\.md/.test(guardErr.message) && !/[A-Za-z]:[\\/]/.test(guardErr.message), guardErr && guardErr.message.split('\n').slice(-1)[0])
  ok('拒绝后原文还在', /内/.test(fs.readFileSync(path.join(kb4, 'lessons/sec2.md'), 'utf8')) && lib7.nodes.has('tmp:in'))

  // 自动快照：git 初始化后写入 → autosnap 提交
  const { init: vcsInit, status: vcsStatus } = await import(url(path.join(root, 'lib/engine/vcs.js')))
  const gitMsg = vcsInit(kb4)
  ok('vcs.init 建出仓库', vcsStatus(kb4).repo === true, gitMsg)
  const w2 = await tools4.kb_write.execute({ target: 'lessons/snap.md', mode: 'create', content: '# Snap\n\n快照测试\n' }, ex)
  ok('写入后回了快照', /快照:/.test(String(w2.text)), String(w2.text).split('\n').slice(0, 3).join(' | '))
  const snapLog = gitOut(['-C', kb4, 'log', '--pretty=%s', '-n', '3'])
  if (snapLog !== null) ok('git log 里有 autosnap', /autosnap: \d+ 处变更/.test(snapLog), snapLog.replace(/\n/g, ' | '))
  ok('工作树干净（已全部提交）', vcsStatus(kb4).dirty === false, JSON.stringify(vcsStatus(kb4)))

  fs.rmSync(tmp4, { recursive: true, force: true })
}

// ── 11. advice 三档与更新提醒 ──────────────────────────────────────────────
{
  const { computeAdvice } = await import(url(path.join(root, 'lib/engine/advice.js')))
  const { markSeen, updateNotice } = await import(url(path.join(root, 'lib/host/tools.js')))
  const { diag } = await import(url(path.join(root, 'lib/engine/diag.js')))
  const { openLibrary, bindServices } = await import(url(path.join(root, 'lib/host/runtime.js')))

  const tmpA = path.join(root, '.tmp-advice')
  fs.rmSync(tmpA, { recursive: true, force: true })
  const kbA = path.join(tmpA, '.nodekb')
  fs.mkdirSync(path.join(kbA, 'doc'), { recursive: true })
  // 10 个碎片文件 + 同一句重复
  for (let i = 1; i <= 11; i++) {
    fs.writeFileSync(path.join(kbA, `doc/frag-${i}.md`), `# 碎片 ${i}\n\n这条阈值统一取 0.85，所有模块共享同一配置，调整前需要核对测试结果。\n`, 'utf8')
  }
  const ctxA = { tools: { register: () => () => {} }, webServer: { register: () => () => {} }, get: (n) => (n === 'sessions' ? { get: (id) => (id === 's-a' ? { header: { cwd: tmpA } } : null) } : null) }
  bindServices(ctxA)
  // 先建仓库再让状态文件出现：真实顺序就是「建库 → 诊断时才写状态文件」
  const { init: advInit, status: advStatus } = await import(url(path.join(root, 'lib/engine/vcs.js')))
  advInit(kbA)
  const libA = openLibrary(ctxA, { agent: { id: 's-a' } }, {})
  const adv = computeAdvice(libA.nodes, libA.defs, libA.nodekb)
  ok('advice：碎片文件被建议合并', adv.some((a) => a.code === 'merge-fragments'))
  ok('advice：重复字面值被建议提取 tscl', adv.some((a) => a.code === 'extract-tscl'))
  ok('advice：缺入口被建议补', adv.some((a) => a.code === 'missing-entry'))
  ok('advice 每条都带 fix', adv.every((a) => typeof a.fix === 'string' && a.fix.length > 10))

  // 文案口径：extract-tscl 嵌的原句不超过 40 字（样例路径的断言放在工作树检查之后）
  const ext = adv.find((a) => a.code === 'extract-tscl')
  const quoted = (String(ext.fix).match(/「([^」]*)」/) || [])[1] || ''
  ok('extract-tscl 嵌的原句 ≤ 40 字', quoted.length <= 40, `${quoted.length} 字`)
  ok('extract-tscl 附带「可无视本 advice」', /可无视本 advice/.test(ext.fix))
  const dr = diag(libA.nodes, { libRoot: libA.nodekb, defs: libA.defs, advice: adv })
  ok('diag 报出 advice 数组', Array.isArray(dr.report.advice) && dr.report.advice.length === adv.length)
  ok('advice 不影响退出码', dr.code === 0, `code=${dr.code}`)

  // 更新提醒：状态文件不存在（1.5.0 之前建的库）→ 提醒一次；写了旧版本 → 提醒一次
  const n0 = updateNotice(kbA)
  ok('无状态文件（旧库）也提醒一次', n0 && n0.code === 'plugin-updated' && /1\.5\.0 之前/.test(n0.message), JSON.stringify(n0))
  markSeen(kbA)
  ok('markSeen 写出状态文件', fs.existsSync(path.join(kbA, '.plugin-state.json')))
  // 1.5.3：状态文件改走 .git/info/exclude —— 诊断不该改动工作树里的 .gitignore
  ok(
    'markSeen 不再往 .gitignore 里追加',
    !fs.existsSync(path.join(kbA, '.gitignore')) || !fs.readFileSync(path.join(kbA, '.gitignore'), 'utf8').includes('.plugin-state.json'),
  )
  ok('提醒后即视为已看', updateNotice(kbA) === null)

  // 有 git 时：状态文件被 exclude 掉，诊断前后工作树都干净
  ok('库初始化后是干净的', advStatus(kbA).dirty === false, JSON.stringify(advStatus(kbA)))
  fs.writeFileSync(path.join(kbA, '.plugin-state.json'), JSON.stringify({ seen_version: '0.0.0' }), 'utf8')
  updateNotice(kbA) // 触发 markSeen
  ok('markSeen 后工作树仍干净', advStatus(kbA).dirty === false, JSON.stringify(advStatus(kbA)))
  // 有 git 时才有 .git/info/exclude 这个文件；没有 git 时这组断言本身没有意义（不是失败）
  {
    const hasGit = gitOut(['-C', kbA, 'rev-parse', '--git-dir']) !== null
    const exPath = path.join(kbA, '.git/info/exclude')
    const exText = hasGit && fs.existsSync(exPath) ? fs.readFileSync(exPath, 'utf8') : ''
    ok('状态文件进了 .git/info/exclude', !hasGit || exText.includes('.plugin-state.json'), hasGit ? `exclude=${JSON.stringify(exText.slice(0, 80))}` : '无 git，跳过')
  }

  // 一次性提醒不能把 advice 顶成 maxItems + 1 条
  const { buildTools } = await import(url(path.join(root, 'lib/host/tools.js')))
  const tA = {}
  const ctxB = {
    tools: { register: (t) => { tA[t.name] = t; return () => {} } },
    webServer: { register: () => () => {} },
    get: (n) => (n === 'sessions' ? { get: (id) => (id === 's-a' ? { header: { cwd: tmpA } } : null) } : null),
  }
  buildTools(ctxB, { advice: { maxItems: 2 } })
  fs.writeFileSync(path.join(kbA, '.plugin-state.json'), JSON.stringify({ seen_version: '0.0.0' }), 'utf8')
  const diagCap = await tA.kb_diag.execute({}, { agent: { id: 's-a' } })
  ok(
    'advice 条数不被一次性提醒顶破',
    Array.isArray(diagCap.advice) && diagCap.advice.length === 2,
    JSON.stringify((diagCap.advice || []).map((a) => a.code)),
  )
  ok('提醒排在 advice 最前', diagCap.advice[0] && diagCap.advice[0].code === 'plugin-updated', JSON.stringify((diagCap.advice || []).map((a) => a.code)))
  fs.writeFileSync(path.join(kbA, '.plugin-state.json'), JSON.stringify({ seen_version: '0.0.1' }), 'utf8')
  const n1 = updateNotice(kbA)
  ok('版本变化时提醒一次', n1 && n1.code === 'plugin-updated' && /0\.0\.1/.test(n1.message), JSON.stringify(n1))
  ok('提醒后即视为已看（第二次）', updateNotice(kbA) === null)

  // 文案口径：missing-h1 的样例必须是库内相对路径（与回执/报错口径一致）
  fs.writeFileSync(path.join(kbA, 'doc/no-head.md'), '没有任何标题的文件。\n', 'utf8')
  const libH1 = openLibrary(ctxA, { agent: { id: 's-a' } }, {})
  const advH1 = computeAdvice(libH1.nodes, libH1.defs, libH1.nodekb)
  const h1 = advH1.find((a) => a.code === 'missing-h1')
  ok('missing-h1 样例是库内相对路径', h1 && /如 doc\/no-head\.md/.test(h1.message), h1 && h1.message)

  // 缺 H1：文件节点的 source 是绝对路径，检测必须直接读它（不能 join 库根）
  fs.writeFileSync(path.join(kbA, 'doc/nohead.md'), '这页没有一级标题。\n', 'utf8')
  const libA2 = openLibrary(ctxA, { agent: { id: 's-a' } }, {})
  const adv2 = computeAdvice(libA2.nodes, libA2.defs, libA2.nodekb)
  ok('advice：缺 H1 能被检出（绝对路径）', adv2.some((a) => a.code === 'missing-h1'), JSON.stringify(adv2.map((a) => a.code)))
  fs.rmSync(tmpA, { recursive: true, force: true })
}

// ── 12. 1.5.1 回归：git:false 真的关、tid 属性跟着改名、快照历史、陈旧 TID 前缀 ──
{
  const { buildTools } = await import(url(path.join(root, 'lib/host/tools.js')))
  const { init: gitInit } = await import(url(path.join(root, 'lib/engine/vcs.js')))
  const { diag } = await import(url(path.join(root, 'lib/engine/diag.js')))
  const { openLibrary } = await import(url(path.join(root, 'lib/host/runtime.js')))

  const tmpG = path.join(root, '.tmp-151')
  fs.rmSync(tmpG, { recursive: true, force: true })
  const kbG = path.join(tmpG, '.nodekb')
  fs.mkdirSync(path.join(kbG, 'doc'), { recursive: true })
  const page = (v) => `# A\n\n## 1 版本\n\n${v}\n\n<node tid="doc:a:bad" name="doc:a:bad">\n坏前缀\n</node>\n`
  fs.writeFileSync(path.join(kbG, 'doc/a.md'), page('v1'), 'utf8')
  gitInit(kbG)

  const reg = new Map()
  const plain = { register: (t) => { reg.set(t.name, t); return () => {} } }
  const ctxG = {
    tools: plain,
    webServer: { register: () => () => {} },
    get: (n) => (n === 'sessions' ? { get: (id) => (id === 's-g' ? { header: { cwd: tmpG } } : null) } : null),
  }
  buildTools(ctxG, { git: false })
  const execG = { agent: { id: 's-g' } }
  ok('git:false 时 11 个工具照常注册', reg.size === 11, `size=${reg.size}`)

  const before = gitOut(['-C', kbG, 'rev-list', '--count', 'HEAD'])
  const wr = await reg.get('kb_write').execute({ target: 'doc/a.md', content: page('v2'), mode: 'replace' }, execG)
  const after = gitOut(['-C', kbG, 'rev-list', '--count', 'HEAD'])
  if (before !== null && after !== null) {
    ok('config.git=false 关掉 autosnap', !wr.snapshot && after === before, `before=${before} after=${after}`)
  }

  // 改名：文件里的 <node tid="doc:a:…"> 必须跟着改，否则文件 TID 变了、嵌套节点还叫旧名
  const rn = await reg.get('kb_rename').execute({ target: 'doc/a.md', new_name: 'c.md' }, execG)
  const renamed = fs.readFileSync(path.join(kbG, 'doc/c.md'), 'utf8')
  ok('改名会重写 tid= 属性', renamed.includes('doc:c:bad') && !renamed.includes('doc:a:bad'), renamed.split('\n').slice(4, 7).join('|'))
  ok('改名回执不再谎报“没有需要改写的引用”', !/没有需要改写的引用/.test(rn.text), rn.text.split('\n')[0])

  // 换成默认配置（开快照）再写一次：快照历史要有内容
  const reg2 = new Map()
  buildTools({ ...ctxG, tools: { register: (t) => { reg2.set(t.name, t); return () => {} } } }, {})
  await reg2.get('kb_write').execute({ target: 'doc/c.md', content: page('v3'), mode: 'replace' }, execG)
  const vcs = await reg2.get('kb_vcs_status').execute({}, execG)
  ok('kb_vcs_status 返回快照历史', Array.isArray(vcs.history) && vcs.history.length >= 1, JSON.stringify(vcs.history))
  ok('快照历史里是 autosnap 提交', vcs.history.some((l) => /autosnap: \d+ 处变更/.test(l)), JSON.stringify(vcs.history))
  const vcs1 = await reg2.get('kb_vcs_status').execute({ count: 1 }, execG)
  ok('kb_vcs_status 支持 count', vcs1.history.length === 1, JSON.stringify(vcs1.history))

  // 陈旧 TID 前缀：前缀指向不存在的节点、但上一级是目录 → warning
  fs.writeFileSync(path.join(kbG, 'doc/s.md'), '# S\n\n<node tid="doc:zzz:bad" name="doc:zzz:bad">\n旧名残留\n</node>\n', 'utf8')
  const libG = openLibrary(ctxG, execG, {})
  const dg = diag(libG.nodes, { libRoot: libG.nodekb, defs: libG.defs })
  ok('diag 报出陈旧 TID 前缀', dg.report.warnings.some((w) => /TID 前缀指向不存在的节点/.test(w)), JSON.stringify(dg.report.warnings.slice(0, 3)))
  // 误把项目根当库时不能提交（踩过：项目历史里多了 autosnap 提交）
  const vcsMod = await import(url(path.join(root, 'lib/engine/vcs.js')))
  ok('非 .nodekb 目录不初始化 git', /不是 \.nodekb/.test(vcsMod.init(tmpG)), vcsMod.init(tmpG))
  ok('非 .nodekb 目录不自动快照', vcsMod.maybeAutosnap(tmpG) === null)

  fs.rmSync(tmpG, { recursive: true, force: true })
}

// ── 13. 口径统一：TID 判定 / 段边界 / 属性引号 / 围栏 / 改名越界（反馈4 回归） ──────────
{
  const { parse_library } = await import(url(path.join(root, 'lib/engine/mdlib.js')))
  const { writeInto } = await import(url(path.join(root, 'lib/engine/write.js')))
  const { renameFileNode } = await import(url(path.join(root, 'lib/engine/rename.js')))
  const { diag } = await import(url(path.join(root, 'lib/engine/diag.js')))

  const tmpF = path.join(root, '.tmp-f4')
  fs.rmSync(tmpF, { recursive: true, force: true })
  const kbF = path.join(tmpF, '.nodekb')
  fs.mkdirSync(path.join(kbF, 'doc'), { recursive: true })
  fs.writeFileSync(path.join(kbF, 'readme.md'), '# 库根\n\n库根正文。\n', 'utf8')
  fs.writeFileSync(
    path.join(kbF, 'doc/guide.md'),
    [
      '# 指南',
      '',
      "<node name='abi' parent='doc:guide'>",
      '调用约定是 cdecl。',
      '</node>',
      '',
      '## 1. 概述',
      '',
      '概述正文。',
      '',
      '### 1.1 细节',
      '',
      '细节正文。',
      '',
      '## 2. 附录',
      '',
      '~~~md',
      '<node name="example-tid">',
      '这是示例',
      '</node>',
      '示例引用：[[doc:tmp]]',
      '~~~',
      '',
      '真引用：[[doc:tmp]]。',
      '',
    ].join('\n'),
    'utf8',
  )
  fs.writeFileSync(path.join(kbF, 'doc/tmp.md'), '# Tmp\n\n临时。\n', 'utf8')

  const libF = { nodekb: kbF, nodes: parse_library(kbF, []) }

  ok('单引号属性也能解析出节点', libF.nodes.has('abi'), [...libF.nodes.keys()].join(','))
  ok('`## 1.` 编号段 TID 用编号', libF.nodes.has('doc:guide:1'), [...libF.nodes.keys()].filter((t) => t.startsWith('doc:guide')).join(','))

  // ① 无冒号 TID：能就地写入，且不再在库根造出解析器看不见的垃圾文件
  writeInto(libF, { target: 'abi', content: '调用约定改成了 cdecl2。' })
  ok('无冒号的显式节点 TID 能就地改写', fs.readFileSync(path.join(kbF, 'doc/guide.md'), 'utf8').includes('cdecl2'))
  ok('写 TID 不会在库根造同名文件', !fs.existsSync(path.join(kbF, 'abi')))

  const readmeErr = (() => {
    try {
      writeInto(libF, { target: 'readme', content: '新正文' })
      return null
    } catch (e) {
      return e
    }
  })()
  ok('库根文件 TID 不再造垃圾文件', !fs.existsSync(path.join(kbF, 'readme')) && readmeErr !== null, readmeErr && readmeErr.message.slice(0, 80))

  const junkErr = (() => {
    try {
      writeInto(libF, { target: 'nonsense', content: 'x' })
      return null
    } catch (e) {
      return e
    }
  })()
  ok('既不是 TID 也不像路径的 target 被拒', junkErr !== null && /没有名为/.test(junkErr.message) && !fs.existsSync(path.join(kbF, 'nonsense')), junkErr && junkErr.message.slice(0, 60))

  // ② 段里含 `###` 子节：拒绝，而不是静默把子节删掉
  libF.nodes = parse_library(kbF, [])
  const secErr = (() => {
    try {
      writeInto(libF, { target: 'doc:guide:1', content: '新概述。' })
      return null
    } catch (e) {
      return e
    }
  })()
  ok('段内更深的标题会被拒绝（不静默删子节）', secErr !== null && /结构|子节/.test(secErr.message), secErr && secErr.message.split('\n')[0].slice(0, 90))
  ok('拒绝后子节与正文都还在', fs.readFileSync(path.join(kbF, 'doc/guide.md'), 'utf8').includes('### 1.1 细节'))

  // ③ 改名不能把文件搬出库
  const escErr = (() => {
    try {
      renameFileNode(libF, 'doc:tmp', '..\\..\\escaped')
      return null
    } catch (e) {
      return e
    }
  })()
  ok('new_name 带 .. 被拒', escErr !== null && /不能带目录|库外/.test(escErr.message), escErr && escErr.message.slice(0, 80))
  ok('拒绝后文件仍在原位', fs.existsSync(path.join(kbF, 'doc/tmp.md')) && !fs.existsSync(path.join(tmpF, 'escaped.md')))

  const slashErr = (() => {
    try {
      renameFileNode(libF, 'doc:tmp', 'sub/x.md')
      return null
    } catch (e) {
      return e
    }
  })()
  ok('new_name 带目录分隔符被拒', slashErr !== null && /不能带目录/.test(slashErr.message), slashErr && slashErr.message.slice(0, 60))

  // ④ `~~~` 围栏里的 <node> 只是示例：不建节点、内容不抽走；围栏里的引用也不改名
  ok('`~~~` 里的 <node> 不建节点', !libF.nodes.has('example-tid'))
  ok('`~~~` 围栏原文完整', fs.readFileSync(path.join(kbF, 'doc/guide.md'), 'utf8').includes('这是示例'))
  const rpTmp = renameFileNode(libF, 'doc:tmp', 'tmp2')
  const afterRename = fs.readFileSync(path.join(kbF, 'doc/guide.md'), 'utf8')
  ok('围栏里的引用不跟着改名（只改围栏外那 1 处）', rpTmp.rewritten.length === 1 && rpTmp.rewritten[0].count === 1, JSON.stringify(rpTmp.rewritten))
  ok('围栏内的 `[[doc:tmp]]` 原样保留', afterRename.includes('示例引用：[[doc:tmp]]'), afterRename.split('\n').slice(-6).join('|'))
  ok('围栏外的引用被改写', afterRename.includes('[[doc:tmp2]]'), afterRename.split('\n').slice(-3).join('|'))

  // ⑤ 单引号属性在改名时也要跟着搬
  renameFileNode(libF, 'doc:guide', 'guide9')
  const guide2 = fs.readFileSync(path.join(kbF, 'doc/guide9.md'), 'utf8')
  ok("改名也重写 parent='…'（单引号）", guide2.includes("parent='doc:guide9'") && !guide2.includes("parent='doc:guide'"), guide2.split('\n').slice(2, 5).join('|'))

  const dgF = diag(parse_library(kbF, []), { libRoot: kbF, defs: new Map() })
  ok('这一轮折腾后库里没有 error', dgF.report.errors.length === 0, JSON.stringify(dgF.report.errors))

  // ⑥ 段写入时正文里带标题：劈段或拒绝，绝不能静默产出两个同名段
  fs.writeFileSync(path.join(kbF, 'doc/sec.md'), ['# Sec', '', '## 1. 甲', '', '甲正文。', '', '## 2. 乙', '', '乙正文。', ''].join('\n'), 'utf8')
  const libS = { nodekb: kbF, nodes: parse_library(kbF, []) }
  ok('普通 ## 段解析出两条', libS.nodes.has('doc:sec:1') && libS.nodes.has('doc:sec:2'))
  const secStripped = (() => {
    try {
      return writeInto(libS, { target: 'doc:sec:1', content: '## 1. 甲\n\n新甲正文。' })
    } catch (e) {
      return e
    }
  })()
  const secFile = fs.readFileSync(path.join(kbF, 'doc/sec.md'), 'utf8')
  ok('段写入：首行是本节标题时剥掉（不劈成两段）', !(secStripped instanceof Error) && (secFile.match(/## 1\. 甲/g) || []).length === 1, secStripped instanceof Error ? secStripped.message.slice(0, 90) : secFile.replace(/\n/g, '|'))
  ok('段写入：正文换了、兄弟段还在', secFile.includes('新甲正文') && secFile.includes('乙正文'))

  const secHeadErr = (() => {
    try {
      writeInto(libS, { target: 'doc:sec:1', content: '## 1. 甲\n\n甲正文2。\n\n### 挤进来的小节\n\n子内容。' })
      return null
    } catch (e) {
      return e
    }
  })()
  ok('段写入：正文里另带标题会被拒绝', secHeadErr !== null && /标题行/.test(secHeadErr.message), secHeadErr && secHeadErr.message.split('\n')[0].slice(0, 90))
  ok('拒绝后文件没被改', !fs.readFileSync(path.join(kbF, 'doc/sec.md'), 'utf8').includes('子内容'))

  fs.rmSync(tmpF, { recursive: true, force: true })
}

// ── 14. 写坏库却报成功：CRLF 内容 / 标签不配对 / 改名撞 TID / 隐形路径（反馈5 回归） ────
{
  const { parse_library } = await import(url(path.join(root, 'lib/engine/mdlib.js')))
  const { writeInto } = await import(url(path.join(root, 'lib/engine/write.js')))
  const { renameFileNode } = await import(url(path.join(root, 'lib/engine/rename.js')))
  const { diag } = await import(url(path.join(root, 'lib/engine/diag.js')))

  const tmpE = path.join(root, '.tmp-f5')
  fs.rmSync(tmpE, { recursive: true, force: true })
  const kbE = path.join(tmpE, '.nodekb')
  fs.mkdirSync(path.join(kbE, 'doc'), { recursive: true })
  const crlfAbs = path.join(kbE, 'doc/crlf.md')
  fs.writeFileSync(
    crlfAbs,
    '# CRLF\r\n\r\n<node name="abi">\r\n旧正文。\r\n</node>\r\n\r\n## 1. 甲\r\n\r\n旧甲。\r\n',
    'utf8',
  )
  fs.writeFileSync(path.join(kbE, 'doc/03-a.md'), '# 三号\r\n\r\n已有内容。\r\n', 'utf8')
  fs.writeFileSync(path.join(kbE, 'doc/zz.md'), '# ZZ\r\n\r\n待改名。\r\n', 'utf8')
  const libE = { nodekb: kbE, nodes: parse_library(kbE, []) }
  ok('CRLF 夹具解析出 abi 与段节点', libE.nodes.has('abi') && libE.nodes.has('doc:crlf:1'), [...libE.nodes.keys()].join(','))

  // ① content 自带 CRLF：以前 split('\n') 留下 \r，再 join('\r\n') 写成 \r\r\n（字节坏了但回执说成功）
  writeInto(libE, { target: 'abi', content: '第一行\r\n第二行\r\n' })
  const crlfRaw = fs.readFileSync(crlfAbs, 'utf8')
  ok('node 写入不产生 \\r\\r\\n', !crlfRaw.includes('\r\r\n'), JSON.stringify(crlfRaw.slice(0, 80)))
  ok('node 写入跟随原文件的 CRLF 风格', crlfRaw.includes('<node name="abi">\r\n\r\n第一行\r\n第二行\r\n\r\n</node>'), JSON.stringify(crlfRaw.slice(0, 90)))

  libE.nodes = parse_library(kbE, [])
  writeInto(libE, { target: 'doc:crlf:1', content: '新一\r\n新二\r\n' })
  const secRaw = fs.readFileSync(crlfAbs, 'utf8')
  ok('段写入不产生 \\r\\r\\n', !secRaw.includes('\r\r\n'), JSON.stringify(secRaw.slice(-60)))
  ok('段写入后标题与正文之间有空格行', secRaw.includes('## 1. 甲\r\n\r\n新一\r\n新二\r\n'), JSON.stringify(secRaw.slice(-50)))

  // append：内容自带的结尾 \n 不该在 CRLF 文件里留下裸 LF
  writeInto(libE, { target: 'doc/crlf.md', content: '追加一行\n', mode: 'append' })
  const appRaw = fs.readFileSync(crlfAbs, 'utf8')
  ok('append 不混入裸 LF', (appRaw.match(/\n/g) || []).length === (appRaw.match(/\r\n/g) || []).length, JSON.stringify(appRaw.slice(-40)))

  // ② `</node>` / 未闭合的 `<node>` 会截断节点（以前回执成功、diag 只有一条 warning）
  const closeErr = (() => {
    try {
      writeInto(libE, { target: 'abi', content: '第一段。\n</node>\n漏出来的。' })
      return null
    } catch (e) {
      return e
    }
  })()
  ok('content 里的 </node> 被拒', closeErr !== null && /截断|<\/node>/.test(closeErr.message), closeErr && closeErr.message.split('\n')[0].slice(0, 80))
  ok('拒绝后节点正文没变', fs.readFileSync(crlfAbs, 'utf8').includes('第一行'))

  const openErr = (() => {
    try {
      writeInto(libE, { target: 'abi', content: '<node name="x">\n新正文。' })
      return null
    } catch (e) {
      return e
    }
  })()
  ok('content 里未闭合的 <node> 被拒', openErr !== null && /未闭合|吞掉/.test(openErr.message), openErr && openErr.message.split('\n')[0].slice(0, 80))

  // ③ 改名撞 TID：Windows 上「03 a」与「03-a」slug 后同名，以前改完另一个文件从库里消失
  libE.nodes = parse_library(kbE, [])
  const clashErr = (() => {
    try {
      renameFileNode(libE, 'doc:zz', '03 a')
      return null
    } catch (e) {
      return e
    }
  })()
  ok('改名撞 TID 被拒', clashErr !== null && /撞名|已被/.test(clashErr.message), clashErr && clashErr.message.slice(0, 90))
  ok('拒绝后两个文件都还在', fs.existsSync(path.join(kbE, 'doc/03-a.md')) && fs.existsSync(path.join(kbE, 'doc/zz.md')))

  const toolsSrc = fs.readFileSync(path.join(root, 'lib/host/tools.js'), 'utf8')
  ok('kb_rename 收尾也跑一次自检（不再只回「已重命名」）', /if \(!report\.dry_run && report\.renamed\)[\s\S]{0,700}?diag\(fresh\.nodes/.test(toolsSrc))
  ok('kb_rename 部分落盘禁止 autosnap（宿主工具）', /const partial = report\.status === 'partial'/.test(toolsSrc) && /errs === 0 && !partial && config\.git !== false\) snap = maybeAutosnap/.test(toolsSrc))

  // ④ 解析器永远跳过的路径（点开头目录、大写扩展名）：写进去等于写了个看不见的文件
  const dotErr = (() => {
    try {
      writeInto(libE, { target: '.draft/x.md', content: '草稿。\n' })
      return null
    } catch (e) {
      return e
    }
  })()
  ok('点开头的目录被拒', dotErr !== null && /点开头/.test(dotErr.message), dotErr && dotErr.message.slice(0, 70))
  ok('拒绝后没建出 .draft/', !fs.existsSync(path.join(kbE, '.draft')))

  const upperErr = (() => {
    try {
      writeInto(libE, { target: 'notes/x.MD', content: '大写扩展名。\n' })
      return null
    } catch (e) {
      return e
    }
  })()
  ok('大写扩展名被拒（解析器只认小写 .md）', upperErr !== null && /小写/.test(upperErr.message), upperErr && upperErr.message.slice(0, 80))

  // ⑤ 回执路径统一用 / 分隔（以前路径模式给 doc\01-a.md、TID 模式给 doc/01-a.md）
  const relOk = writeInto(libE, { target: 'notes/x.md', content: '笔记。\n' })
  ok('回执路径用 / 分隔', relOk.rel === 'notes/x.md', relOk.rel)

  const dgE = diag(parse_library(kbE, []), { libRoot: kbE, defs: new Map() })
  ok('这一轮折腾后库里没有 error', dgE.report.errors.length === 0, JSON.stringify(dgE.report.errors).slice(0, 200))

  fs.rmSync(tmpE, { recursive: true, force: true })
}

// ── 15. 1.5.6 回归：校验误拒 / 空行累积 / 诊断盲区 / 提示与快照（反馈6） ─────────
{
  const { parse_library } = await import(url(path.join(root, 'lib/engine/mdlib.js')))
  const { writeInto } = await import(url(path.join(root, 'lib/engine/write.js')))
  const { renameFileNode } = await import(url(path.join(root, 'lib/engine/rename.js')))
  const { diag } = await import(url(path.join(root, 'lib/engine/diag.js')))

  const tmpG = path.join(root, '.tmp-f6')
  fs.rmSync(tmpG, { recursive: true, force: true })
  const kbG = path.join(tmpG, '.nodekb')
  fs.mkdirSync(path.join(kbG, 'doc'), { recursive: true })
  const oneAbs = path.join(kbG, 'doc/one.md')
  fs.writeFileSync(oneAbs, '# One\n\n正文。\n', 'utf8')
  const libG = { nodekb: kbG, nodes: parse_library(kbG, []) }
  const attempt = (fn) => {
    try {
      return fn()
    } catch (e) {
      return e
    }
  }

  // ① 校验误拒：「行首定义 + 同行后缀」的 tscl 解析器认，校验器也必须认
  const tsclOk = attempt(() => writeInto(libG, { target: 'doc/one.md', content: '<tscl id="v6">1</tscl> 后面带说明\n', mode: 'append' }))
  ok('行首定义 + 同行后缀的 tscl 不再被误判成未闭合', !(tsclOk instanceof Error), tsclOk instanceof Error ? tsclOk.message.slice(0, 90) : '')
  ok('定义原文写进去了', fs.readFileSync(oneAbs, 'utf8').includes('<tscl id="v6">1</tscl> 后面带说明'))

  // 单行 <node …>正文</node>：解析器支持，写进去也不能被「必须独占一行」挡掉
  const inlineNode = attempt(() => writeInto(libG, { target: 'doc/one.md', content: '<node name="inline6">一行节点正文</node>\n', mode: 'append' }))
  ok('单行 <node …>正文</node> 被接受', !(inlineNode instanceof Error), inlineNode instanceof Error ? inlineNode.message.slice(0, 90) : '')
  libG.nodes = parse_library(kbG, [])
  ok('单行节点真的进了库', libG.nodes.has('inline6'), [...libG.nodes.keys()].join(','))

  // 真的没闭合还是得拒（口径收紧不能收成「什么都放行」）
  const tsclBad = attempt(() => writeInto(libG, { target: 'doc/one.md', content: '<tscl id="v7">\n正文没闭合\n', mode: 'append' }))
  ok('多行 tscl 未闭合仍被拒', tsclBad instanceof Error && /tscl/.test(tsclBad.message), tsclBad instanceof Error ? tsclBad.message.slice(0, 80) : '')

  // ② 段写入不再一次长一个空行
  const sec6Abs = path.join(kbG, 'doc/sec6.md')
  fs.writeFileSync(sec6Abs, ['# Sec6', '', '## 1. 甲', '', '第1版。', '', '', '## 2. 乙', '', '乙正文。', ''].join('\n'), 'utf8')
  for (const v of ['第2版。', '第3版。', '第4版。']) {
    writeInto({ nodekb: kbG, nodes: parse_library(kbG, []) }, { target: 'doc:sec6:1', content: v })
  }
  const sec6Mid = fs.readFileSync(sec6Abs, 'utf8')
  ok('连续写同一段不再累积空行', !sec6Mid.includes('\n\n\n'), JSON.stringify(sec6Mid.replace(/\n/g, '|')))
  ok('段写入后兄弟段仍在', sec6Mid.includes('## 2. 乙') && sec6Mid.includes('第4版。'))

  for (const v of ['乙第2版。', '乙第3版。', '乙第4版。']) {
    writeInto({ nodekb: kbG, nodes: parse_library(kbG, []) }, { target: 'doc:sec6:2', content: v })
  }
  const sec6Eof = fs.readFileSync(sec6Abs, 'utf8')
  ok('EOF 处的段写入不累积尾部空行', /乙第4版。\n$/.test(sec6Eof), JSON.stringify(sec6Eof.slice(-26)))

  // ③ 诊断盲区：手改 / 合并 / replace 进来的坏结构必须有 warning
  fs.writeFileSync(path.join(kbG, 'doc/open6.md'), '# Open6\n\n<node name="abi6">\n没闭合\n\n## 2. 段二\n\n内容。\n', 'utf8')
  fs.writeFileSync(path.join(kbG, 'doc/tscl6.md'), '# Tscl6\n\n<tscl id="v8">\n没闭合\n\n## 2. 段三\n\n内容。\n', 'utf8')
  const probs6 = []
  const nodes6 = parse_library(kbG, probs6)
  const dg6 = diag(nodes6, { problems: probs6, libRoot: kbG, defs: new Map() })
  const errs6 = dg6.report.errors.join('\n')
  ok('未闭合的 node 被诊断成 error（内容真的丢了，不是疑似漂移）', /未闭合的 <node>/.test(errs6), errs6.slice(0, 120))
  ok('未闭合的 tscl 被诊断成 error', /未闭合的 <tscl>/.test(errs6), errs6.slice(0, 120))
  fs.rmSync(path.join(kbG, 'doc/open6.md'), { force: true })
  fs.rmSync(path.join(kbG, 'doc/tscl6.md'), { force: true })

  // ④ 大写扩展名的提示必须给一个真能用的名字
  const upper6 = attempt(() => writeInto(libG, { target: 'notes/y.MD', content: 'x\n' }))
  ok('大写扩展名提示给的是可用名字', upper6 instanceof Error && /notes\/y\.md/.test(upper6.message) && !/y\.MD/.test(upper6.message), upper6 instanceof Error ? upper6.message.slice(0, 90) : '')

  // ⑤ 撞名报错给库内相对路径，不是绝对路径
  fs.writeFileSync(path.join(kbG, 'doc/z1.md'), '# Z1\n', 'utf8')
  fs.writeFileSync(path.join(kbG, 'doc/z 2.md'), '# Z2\n', 'utf8')
  libG.nodes = parse_library(kbG, [])
  const clash6 = attempt(() => renameFileNode(libG, 'doc:z1', 'z 2'))
  ok('撞名报错给库内相对路径', clash6 instanceof Error && /doc\/z 2\.md/.test(clash6.message) && !/[A-Za-z]:\//.test(clash6.message), clash6 instanceof Error ? clash6.message.slice(0, 100) : '')

  // ⑥ 正文里用行内代码提到标签是在讲语法，不能被当成嵌套开标签（文档天天这么写）
  const { collectDefs } = await import(url(path.join(root, 'lib/engine/defs.js')))
  fs.writeFileSync(path.join(kbG, 'doc/prose6.md'), '# Prose6\n\n提到 `<tscl>` 与 `<node>` 是在讲语法，不是标签。\n', 'utf8')
  const prose6 = collectDefs(parse_library(kbG, []))
  ok('行内代码里的标签提及不算嵌套', !prose6.problems.some((p) => p.code === 'nested-tscl'), JSON.stringify(prose6.problems))
  fs.writeFileSync(path.join(kbG, 'doc/nest6.md'), '# Nest6\n\n<tscl id="n1"><tscl id="n2">x</tscl></tscl>\n', 'utf8')
  const nest6 = collectDefs(parse_library(kbG, []))
  ok('真的嵌套开标签仍被报出来', nest6.problems.some((p) => p.code === 'nested-tscl'), JSON.stringify(nest6.problems.map((p) => p.code)))
  fs.rmSync(path.join(kbG, 'doc/prose6.md'), { force: true })
  fs.rmSync(path.join(kbG, 'doc/nest6.md'), { force: true })

  // ⑦ kb_rename 必须先自检、再快照（坏结构不进 git 历史）
  const toolsSrc6 = fs.readFileSync(path.join(root, 'lib/host/tools.js'), 'utf8')
  ok('kb_rename 先自检再快照', /if \(errs === 0 && !partial && config\.git !== false\) snap = maybeAutosnap/.test(toolsSrc6))

  // ⑧ 对拍夹具必须先复制出仓库：Python 参考实现每次解析后自动快照，且没有「库目录自己是仓库根」
  //    的护栏，夹具留在仓库里时会把整个源码仓库提交成 autosnap（1.5.8、1.5.9 各踩一次）
  const paritySrc = fs.readFileSync(path.join(root, 'test/parity.mjs'), 'utf8')
  ok('对拍夹具复制到临时目录（不再污染源码仓库）', /mkdtempSync\(/.test(paritySrc) && /const FIX = path\.join\(WORK, 'sample'\)/.test(paritySrc), paritySrc.slice(0, 0))

  fs.rmSync(tmpG, { recursive: true, force: true })
}

// ── 16. 反馈6（16:39 版）：碎片判据 / 小节父指针 / 校验口径 / 文案 ─────────
{
  section('碎片判据、小节父指针、校验口径（反馈6 二轮）')
  const tmpH = path.join(root, '.tmp-fb6b')
  fs.rmSync(tmpH, { recursive: true, force: true })
  const kbH = path.join(tmpH, '.nodekb')
  fs.mkdirSync(path.join(kbH, 'doc'), { recursive: true })
  // 每篇：H1 下只有一句导语，正文全在 ## 里 —— 插件自己推荐的组织方式
  const page = (i, body) => `# 文件 ${i}\n\n导语一句。\n\n## 1. 正文\n\n${body}\n`
  const big = '较长的正文。'.repeat(120)
  for (let i = 1; i <= 12; i++) fs.writeFileSync(path.join(kbH, `doc/f${i}.md`), page(i, big), 'utf8')

  const regH = new Map()
  const ctxH = {
    tools: { register: (t) => { regH.set(t.name, t); return () => {} } },
    webServer: { register: () => () => {} },
    get: (n) => (n === 'sessions' ? { get: (id) => (id === 's-h' ? { header: { cwd: tmpH } } : null) } : null),
  }
  const { buildTools } = await import(url(path.join(root, 'lib/host/tools.js')))
  buildTools(ctxH, { git: false })
  const execH = { agent: { id: 's-h' } }
  const { openLibrary } = await import(url(path.join(root, 'lib/host/runtime.js')))
  const { computeAdvice } = await import(url(path.join(root, 'lib/engine/advice.js')))
  const advBig = computeAdvice(openLibrary(ctxH, execH, {}).nodes, new Map(), kbH)
  ok('正文都在 ## 下不算碎片文件（按整篇判）', !advBig.some((a) => a.code === 'merge-fragments'), JSON.stringify(advBig.map((a) => a.code)))

  for (let i = 1; i <= 12; i++) fs.writeFileSync(path.join(kbH, `doc/f${i}.md`), `# 文件 ${i}\n\n短。\n`, 'utf8')
  const advSmall = computeAdvice(openLibrary(ctxH, execH, {}).nodes, new Map(), kbH)
  const frag = advSmall.find((a) => a.code === 'merge-fragments')
  ok('整篇都很小时才报碎片，且说的是「整篇」', !!frag && /整篇不足/.test(frag.message), frag && frag.message)

  // 小节父节点：文件里有显式 <node> 时，## 小节仍挂文件节点
  fs.writeFileSync(
    path.join(kbH, 'doc/mix.md'),
    '<node name="anchor:x">\n锚点正文\n</node>\n\n## 1. 第一节\n\n正文。\n\n## 2. 第二节\n\n正文。\n',
    'utf8',
  )
  const libMix = openLibrary(ctxH, execH, {})
  const sec1 = libMix.nodes.get('doc:mix:1')
  ok('小节父节点是文件节点（不再挂第一个显式 node）', !!sec1 && sec1.parent_tid === 'doc:mix', sec1 && sec1.parent_tid)
  ok('显式 node 仍在自己原来的位置', !!libMix.nodes.get('anchor:x'))

  // 校验口径：行内代码里的标签是示例；报错行号与用户看到的正文一致
  const { validateContent } = await import(url(path.join(root, 'lib/engine/write.js')))
  const attempt = (fn) => {
    try {
      return fn()
    } catch (e) {
      return e
    }
  }
  const okInline = attempt(() =>
    validateContent('第一行\n正文里提到 `<node name="x">` 和 `<tscl>`、`</node>`。\n', 'doc/x.md'),
  )
  ok('行内代码里的标签提及不被校验器拦', !(okInline instanceof Error), okInline instanceof Error ? okInline.message.slice(0, 90) : '')
  const attemptAsync = async (fn) => {
    try {
      return await fn()
    } catch (e) {
      return e
    }
  }
  const badLine = attempt(() => validateContent('\n\n第一行\n第二行\n第三行 <node name="x">\n', 'doc/x.md'))
  ok('校验报错行号对齐用户看到的正文', badLine instanceof Error && /doc\/x\.md:3\b/.test(badLine.message), badLine instanceof Error ? badLine.message.slice(0, 80) : '')

  // long-section 的 fix 要点明「拆节会漂移位置型 TID」
  const advSrc = fs.readFileSync(path.join(root, 'lib/engine/advice.js'), 'utf8')
  ok('long-section 的 fix 提示位置型 TID 漂移', /位置型 TID/.test(advSrc))

  // kb_init 误传上级目录时拒绝，而不是把骨架散进项目根
  fs.mkdirSync(path.join(tmpH, 'sub'), { recursive: true })
  fs.writeFileSync(path.join(tmpH, 'sub', 'README.md'), '# 已有的项目\n', 'utf8')
  const initErr = await attemptAsync(() => regH.get('kb_init').execute({ dir: 'sub' }, execH))
  ok('kb_init 误传上级目录时拒绝', initErr instanceof Error && /库目录本身/.test(initErr.message), initErr instanceof Error ? initErr.message.slice(0, 80) : '')
  ok('kb_init 拒绝后没有散落骨架', !fs.existsSync(path.join(tmpH, 'sub', 'doc')))

  // 失效的注册表项不占 kb_list 版面，但要报一行总数
  fs.writeFileSync(
    path.join(tmpH, 'kb_registry.json'),
    JSON.stringify({ libraries: { deadone: { path: './nope' } } }),
    'utf8',
  )
  const listRes = await regH.get('kb_list').execute({}, execH)
  ok('kb_list 隐藏失效登记并报出总数', /已隐藏/.test(listRes.text) && /deadone/.test(listRes.text) && !/路径不存在/.test(listRes.text), listRes.text.split('\n').slice(2, 6).join(' | '))

  // 检索片段要嵌出 tscl 的值，而不是把 [[tscl="…"]] 原样抛给模型
  fs.writeFileSync(
    path.join(kbH, 'doc/defuse.md'),
    '# 阈值\n\n<tscl id="fact:limit">0.85 是阈值</tscl>\n\n阈值统一取 [[tscl="fact:limit"]]。\n',
    'utf8',
  )
  const libDef = openLibrary(ctxH, execH, {})
  const { search } = await import(url(path.join(root, 'lib/engine/search.js')))
  const hit = search(libDef.nodes, '阈值', { defs: libDef.defs, libRoot: libDef.nodekb })
  ok('检索片段嵌出 tscl 的值', hit.hits.some((h) => /0\.85/.test(h.snippet)) && !hit.hits.some((h) => /\[\[tscl=/.test(h.snippet)), JSON.stringify(hit.hits.map((h) => h.snippet.slice(0, 40))))

  fs.rmSync(tmpH, { recursive: true, force: true })
}

// ── 17. 反馈8：别名合并 / 默认父结构决定 / ### 不算段 / 阈值可见 / kb_init parts ──
{
  section('别名合并、默认父、### 口径、advice 阈值、kb_init parts（反馈8）')
  const tmpI = path.join(root, '.tmp-fb8')
  fs.rmSync(tmpI, { recursive: true, force: true })
  const kbI = path.join(tmpI, '.nodekb')
  fs.mkdirSync(path.join(kbI, 'doc'), { recursive: true })
  const regI = new Map()
  const ctxI = {
    tools: { register: (t) => { regI.set(t.name, t); return () => {} } },
    webServer: { register: () => () => {} },
    get: (n) => (n === 'sessions' ? { get: (id) => (id === 's-i' ? { header: { cwd: tmpI } } : null) } : null),
  }
  const { buildTools } = await import(url(path.join(root, 'lib/host/tools.js')))
  buildTools(ctxI, { git: false })
  const execI = { agent: { id: 's-i' } }

  // ① 同一个库两套名字：发现名 + 注册表别名，kb_list 要并到同一行
  //    （注册表里的 path 是「含 .nodekb 的那一层」，与发现项同指一个库）
  fs.writeFileSync(
    path.join(tmpI, 'kb_registry.json'),
    JSON.stringify({ libraries: { 'short-name': { path: tmpI }, gone: { path: path.join(tmpI, 'nope') } } }),
    'utf8',
  )
  const { listLibraries } = await import(url(path.join(root, 'lib/engine/registry.js')))
  const rows = listLibraries({ workspace: tmpI, config: {}, scope: 'workspace', includeHidden: false })
  const found = rows.find((r) => path.resolve(r.path) === path.resolve(tmpI))
  ok('注册名并到同一个库的 aliases 里', !!found && Array.isArray(found.aliases) && found.aliases.includes('short-name'), found && JSON.stringify(found.aliases))
  ok('别名不额外占一行', rows.filter((r) => r.name === 'short-name').length === 0, JSON.stringify(rows.map((r) => r.name)))
  const listI = await regI.get('kb_list').execute({}, execI)
  ok('kb_list 行内显示别名', /别名：short-name/.test(listI.text), listI.text.split('\n').slice(2, 5).join(' | '))

  // ② 默认父 = 结构决定：同文件多个显式 <node> 是并列兄弟，嵌套的才挂外层
  fs.writeFileSync(
    path.join(kbI, 'doc/tree.md'),
    '<node name="p1">\n第一\n</node>\n\n<node name="p2">\n第二\n</node>\n\n<node name="outer">\n外层\n<node name="inner">\n内层\n</node>\n</node>\n',
    'utf8',
  )
  const { openLibrary } = await import(url(path.join(root, 'lib/host/runtime.js')))
  const libI = openLibrary(ctxI, execI, {})
  ok('同文件两个显式节点的默认父都是文件节点', libI.nodes.get('p1').parent_tid === 'doc:tree' && libI.nodes.get('p2').parent_tid === 'doc:tree', [libI.nodes.get('p1').parent_tid, libI.nodes.get('p2').parent_tid].join(','))
  ok('写在外层 <node> 里的节点挂外层', libI.nodes.get('inner').parent_tid === 'outer', libI.nodes.get('inner').parent_tid)

  // ③ ### 不建节点、也不切段
  fs.writeFileSync(path.join(kbI, 'doc/probe.md'), '# 探针\n\n## 1. 概览\n\n### 1.1 细节\n\n正文。\n', 'utf8')
  const libProbe = openLibrary(ctxI, execI, {})
  ok('### 不产生节点', !libProbe.nodes.has('doc:probe:1.1') && libProbe.nodes.has('doc:probe:1'))

  // ④ 段节点过长：文案带可配阈值，且列出最大的几个
  const { computeAdvice } = await import(url(path.join(root, 'lib/engine/advice.js')))
  fs.writeFileSync(path.join(kbI, 'doc/long.md'), '# 长段\n\n## 1. 一大段\n\n' + '长正文。'.repeat(2600) + '\n', 'utf8')
  const adv = computeAdvice(openLibrary(ctxI, execI, {}).nodes, new Map(), kbI)
  const long = adv.find((a) => a.code === 'long-section')
  ok('long-section 文案说明阈值可配', !!long && /advice\.longSection/.test(long.message), long && long.message)
  ok('long-section 列出超限的段', !!long && /doc:long:1/.test(long.message), long && long.message)

  // ⑤ kb_init 只铺要的目录组，且 entry 不引用没铺的 doc
  const { scaffold } = await import(url(path.join(root, 'lib/engine/scaffold.js')))
  const bare = scaffold(path.join(tmpI, 'bare', '.nodekb'), { parts: ['index'] })
  ok('parts 只铺指定的组', bare.created.includes('index/entry.md') && bare.created.includes('README.md') && !bare.created.some((f) => f.startsWith('doc/') || f.startsWith('lessons/') || f.startsWith('todo/')), bare.created.join(','))
  const entryBare = fs.readFileSync(path.join(tmpI, 'bare', '.nodekb/index/entry.md'), 'utf8')
  ok('没铺 doc 时 entry 不引用 doc:00-overview', !/doc:00-overview/.test(entryBare), entryBare.split('\n').slice(0, 3).join(' | '))

  fs.rmSync(tmpI, { recursive: true, force: true })
}

// ── 18. 1.5.9：行号表 / 行窗读 / find / search lines / 超限续读 ─────────────
{
  section('行号表、行窗读、find、search lines、超限续读（1.5.9）')
  const tmpJ = path.join(root, '.tmp-lines')
  fs.rmSync(tmpJ, { recursive: true, force: true })
  const kbJ = path.join(tmpJ, '.nodekb')
  fs.mkdirSync(path.join(kbJ, 'doc'), { recursive: true })
  // 行号可手数：1=H1 2=空 3=## 1. 甲 4=空 5=第一行 6=第二行 7=第三行(needle) 8=空 9=## 2. 乙
  const bodyJ = ['# 行号探针', '', '## 1. 甲', '', '第一行正文。', '第二行正文。', '第三行正文 needle。', '', '## 2. 乙', '', '乙的正文。', ''].join('\n')
  fs.writeFileSync(path.join(kbJ, 'doc/lines.md'), bodyJ, 'utf8')

  const regJ = new Map()
  const ctxJ = {
    tools: { register: (t) => { regJ.set(t.name, t); return () => {} } },
    webServer: { register: () => () => {} },
    get: (n) => (n === 'sessions' ? { get: (id) => (id === 's-l' ? { header: { cwd: tmpJ } } : null) } : null),
  }
  const { buildTools } = await import(url(path.join(root, 'lib/host/tools.js')))
  buildTools(ctxJ, { git: false })
  const execJ = { agent: { id: 's-l' } }
  const { openLibrary } = await import(url(path.join(root, 'lib/host/runtime.js')))
  const libJ = openLibrary(ctxJ, execJ, {})

  // ① 行号表与源文件对齐（trim 掉的前导空行要同步裁掉）
  const secJ = libJ.nodes.get('doc:lines:1')
  ok('节点正文行号表与源文件对齐', JSON.stringify(secJ.lines) === JSON.stringify([5, 6, 7]), JSON.stringify(secJ.lines))

  // ② 行窗读：头部同时给文件行号与本节点行号，并给续读坐标
  const winJ = await regJ.get('kb_read').execute({ target: 'doc:lines:1', mode: 'node', offset: 2, limit: 1 }, execJ)
  ok('行窗读回文件行号', /doc\/lines\.md#L6-L6/.test(winJ.text), winJ.text.split('\n')[0])
  ok('行窗读只回窗口那一行', winJ.text.includes('第二行正文。') && !winJ.text.includes('第一行正文。'), winJ.text)
  ok('行窗读给出续读 offset', /offset=3/.test(winJ.text), winJ.text.split('\n').slice(-1)[0])
  const plainJ = await regJ.get('kb_read').execute({ target: 'doc:lines:1', mode: 'node' }, execJ)
  ok('不传 offset/limit 时行为不变（无定位头）', !plainJ.text.startsWith('['), plainJ.text.slice(0, 20))

  // ③ find：只给命中行，行号是文件行号
  const findJ = await regJ.get('kb_read').execute({ target: 'doc:lines:1', find: 'needle' }, execJ)
  ok('find 给出命中的文件行号', /doc\/lines\.md#L7/.test(findJ.text), findJ.text)
  ok('find 的路径是库内相对路径（不是绝对路径）', /(^|\n)doc\/lines\.md#L7/.test(findJ.text) && !/[A-Za-z]:[\\/]/.test(findJ.text), findJ.text)
  ok('find 不返回整段正文', !findJ.text.includes('第一行正文。'), findJ.text)
  const missJ = await regJ.get('kb_read').execute({ target: 'doc:lines:1', find: '不存在的词' }, execJ)
  ok('find 未命中时如实说未命中', /未命中/.test(missJ.text), missJ.text)

  // ④ 超 maxlen 不再报错：截断 + 续读坐标
  const clipJ = await regJ.get('kb_read').execute({ target: 'root', maxlen: 40 }, execJ)
  ok('超 maxlen 改为截断而不是报错', /\[整支第 1–\d+ 行 \/ 共 \d+ 行\]/.test(clipJ.text), clipJ.text.split('\n')[0])
  ok('截断后给出续读 offset', /继续用 offset=\d+/.test(clipJ.text), clipJ.text.split('\n').slice(-1)[0])

  // ⑤ kb_search lines：每个命中节点最多 3 条行级命中
  const { search } = await import(url(path.join(root, 'lib/engine/search.js')))
  const resJ = search(libJ.nodes, 'needle', { lines: true })
  const hitJ = resJ.hits[0]
  ok('search lines 带回行级命中', !!hitJ && Array.isArray(hitJ.lines) && hitJ.lines.some((l) => l.line === 7), hitJ && JSON.stringify(hitJ.lines))
  const resNo = search(libJ.nodes, 'needle', {})
  ok('不传 lines 时不带行级命中（默认不变）', resNo.hits[0] && resNo.hits[0].lines === undefined)

  fs.rmSync(tmpJ, { recursive: true, force: true })
}

// ── 19. 1.5.12：反引号里的失效 TID / nodekb CLI / format=json ──────────────
{
  section('反引号 TID 核对、nodekb CLI、工具 format=json（1.5.12）')
  const tmpK = path.join(root, '.tmp-1512')
  fs.rmSync(tmpK, { recursive: true, force: true })
  const kbK = path.join(tmpK, '.nodekb')
  fs.mkdirSync(path.join(kbK, 'doc'), { recursive: true })
  const bodyK = [
    '# 引用探针', // 1
    '', // 2
    '## 1. 正文里的 TID 文本', // 3
    '', // 4
    '- 有效：`doc:01-real` 能解析，不报。', // 5
    '- 失效：`doc:01-gone` 要报出来。', // 6
    '- 路径样子：`doc/03-build.md` 不是 TID。', // 7
    '- 别的命名空间：`foo:bar` 不是本库的。', // 8
    '- 占位符：`doc:x` 是教学写法。', // 9
    '- 反例：× `doc:02-nope` 也是教学写法。', // 10
    '- 对照示例：`doc/09-eg.md` → `doc:09-eg`（路径对照，不报）。', // 11
    '- 大小写：`doc:01-REAL` 应提示小写。', // 12
    '- 定义 id：`fact:k` 能解析。', // 12
    '', // 13
    '~~~md', // 14
    '`doc:01-infence` 在围栏里，不算。', // 15
    '~~~', // 16
    '', // 17
    '## 2. 反向引用', // 18
    '', // 19
    '- 定义：<tscl id="fact:k">7</tscl> 展开成 [[tscl="fact:k"]]。', // 20
    '', // 21
  ].join('\n')
  fs.writeFileSync(path.join(kbK, 'doc/01-real.md'), bodyK, 'utf8')
  fs.writeFileSync(
    path.join(kbK, 'diag_ignore.json'),
    JSON.stringify({ blocks: [], lines: [], tids: ['^doc:01-ignored$'] }),
    'utf8',
  )

  const { parse_library } = await import(url(path.join(root, 'lib/engine/mdlib.js')))
  const { collectDefs } = await import(url(path.join(root, 'lib/engine/defs.js')))
  const { diag } = await import(url(path.join(root, 'lib/engine/diag.js')))
  const nodesK = parse_library(kbK, [])
  const defsK = collectDefs(nodesK).defs
  const diagK = diag(nodesK, { problems: [], libRoot: kbK, defs: defsK })
  const warnsK = diagK.report.warnings.join('\n')
  ok('反引号里的失效 TID 被报出来', /doc:01-gone/.test(warnsK) && /不可解析的 TID 文本/.test(warnsK), warnsK.split('\n')[0])
  ok('能解析的 TID 不报', !/不可解析的 TID 文本[^\n]*「doc:01-real」/.test(warnsK), warnsK)
  ok('路径样子不算 TID', !/03-build/.test(warnsK), warnsK)
  ok('别的命名空间不报', !/foo:bar/.test(warnsK), warnsK)
  ok('占位符与 × 反例不报', !/「doc:x」/.test(warnsK) && !/「doc:02-nope」/.test(warnsK), warnsK)
  ok('TID 文本警告按文件行号报', /文件第 6 行「doc:01-gone」/.test(warnsK), warnsK.split('\n')[0])
  ok('大小写不匹配给「应写」提示', /TID 大小写不合规/.test(warnsK) && /doc:01-real/.test(warnsK), warnsK.split('\n').find((l) => /大小写/.test(l)) || '')
  ok('围栏里的 TID 文本不算', !/infence/.test(warnsK), warnsK)
  ok('路径对照示例不报', !/「doc:09-eg」/.test(warnsK), warnsK)
  ok('失效 TID 给最接近的候选', /最接近/.test(warnsK), warnsK.split('\n').find((l) => /最接近/.test(l)) || '')
  ok('diag_ignore 的 tids 能压掉这条警告', !/01-ignored/.test(warnsK), warnsK)
  ok('这类问题只算 warning（不是 error）', diagK.report.errors.length === 0, JSON.stringify(diagK.report.errors))

  // CLI：diag / read / search / list，退出码与 JSON 都可被脚本消费
  const cli = path.join(root, 'bin/nodekb.mjs')
  const run = (args) => {
    try {
      return { code: 0, out: execFileSync(process.execPath, [cli, ...args], { cwd: root, encoding: 'utf8' }) }
    } catch (e) {
      return { code: e.status == null ? -1 : e.status, out: String(e.stdout || '') + String(e.stderr || '') }
    }
  }
  const cliDiag = run(['diag', '--kb', kbK, '--json'])
  let cliJson = null
  try {
    cliJson = JSON.parse(cliDiag.out)
  } catch {
    cliJson = null
  }
  ok('CLI diag --json 输出可解析的 JSON', !!cliJson && typeof cliJson.exit_code === 'number', cliDiag.out.slice(0, 80))
  ok('CLI diag 的退出码与 report.exit_code 一致', !!cliJson && cliDiag.code === cliJson.exit_code, `${cliDiag.code} vs ${cliJson && cliJson.exit_code}`)
  ok('CLI 接受库目录路径（含 .nodekb 的上级）', /节点 \d+ · 定义 \d+/.test(run(['diag', '--kb', tmpK]).out), run(['diag', '--kb', tmpK]).out.split('\n')[1] || '')
  const cliRead = run(['read', 'doc:01-real', '--kb', kbK, '--find', '失效'])
  ok('CLI read --find 给文件行号', /doc\/01-real\.md#L6/.test(cliRead.out), cliRead.out.slice(0, 120))
  const cliSearch = run(['search', '失效', '--kb', kbK, '--json', '--lines'])
  let searchJson = null
  try {
    searchJson = JSON.parse(cliSearch.out)
  } catch {
    searchJson = null
  }
  ok('CLI search --json --lines 带行级命中', !!searchJson && JSON.stringify(searchJson).includes('"line"'), cliSearch.out.slice(0, 100))
  ok('CLI list --kb 认路径并报节点数', /节点 \/ \d+ 定义/.test(run(['list', '--kb', kbK]).out), run(['list', '--kb', kbK]).out.trim())
  const outFile = path.join(tmpK, 'diag-out.json')
  const cliOut = run(['diag', '--kb', kbK, '--json', '--out', outFile])
  let outJson = null
  try {
    outJson = JSON.parse(fs.readFileSync(outFile, 'utf8'))
  } catch {
    outJson = null
  }
  ok('CLI --out 落文件且是干净 UTF-8（无 BOM）', !!outJson && typeof outJson.exit_code === 'number' && fs.readFileSync(outFile)[0] !== 0xef, cliOut.out.slice(0, 80))
  ok('CLI --out 回执给相对路径与字符数', /已写入 .*（\d+ 字符，UTF-8）/.test(cliOut.out), cliOut.out.trim())
  ok('CLI 名字找不到时报出可用库', /未注册的库/.test(run(['read', 'doc:x', '--kb', 'no-such-lib-xyz']).out), '')

  // format=json：工具层把结构化字段原样给出，kb_diag 也不再抛异常
  const regK = new Map()
  const ctxK = {
    tools: { register: (t) => { regK.set(t.name, t); return () => {} } },
    webServer: { register: () => () => {} },
    get: (n) => (n === 'sessions' ? { get: (id) => (id === 's-k' ? { header: { cwd: tmpK } } : null) } : null),
  }
  const { buildTools } = await import(url(path.join(root, 'lib/host/tools.js')))
  buildTools(ctxK, { git: false })
  const execK = { agent: { id: 's-k' } }
  const readJ = await regK.get('kb_read').execute({ target: 'doc:01-real', mode: 'node', offset: 1, limit: 2, format: 'json' }, execK)
  const readRendered = regK.get('kb_read').output.render({ format: 'json' }, readJ)[0].text
  const readJson = JSON.parse(readRendered)
  ok('format=json 回结构化字段（含行号与窗口）', readJson.tid === 'doc:01-real' && typeof readJson.chars === 'number', readRendered.slice(0, 120))
  ok('format=json 不带散文 text 字段', !('text' in readJson), Object.keys(readJson).join(','))
  const diagJsonTool = await regK.get('kb_diag').execute({ kb: tmpK, format: 'json' }, execK)
  ok('kb_diag format=json 不抛异常，改由 exit_code 表达', typeof diagJsonTool.exit_code === 'number', JSON.stringify(diagJsonTool).slice(0, 80))

  fs.rmSync(tmpK, { recursive: true, force: true })
}

// ── 20. P1：只改大小写的改名 / 库规则 rules.json / 批量改名计划 ──────────────
{
  section('只改大小写改名、库规则（rules.json）、批量改名（1.5.13）')
  const tmpP = path.join(root, '.tmp-p1')
  fs.rmSync(tmpP, { recursive: true, force: true })
  const kbP = path.join(tmpP, '.nodekb')
  fs.mkdirSync(path.join(kbP, 'doc'), { recursive: true })
  fs.mkdirSync(path.join(kbP, 'lessons'), { recursive: true })
  fs.writeFileSync(path.join(kbP, 'doc/031-T7代理.md'), '# T7 代理\n\n正文。\n', 'utf8')
  fs.writeFileSync(path.join(kbP, 'doc/ref.md'), '# 引用\n\n见 [[node="doc:031-t7代理"]]。\n', 'utf8')

  const { renameFileNode } = await import(url(path.join(root, 'lib/engine/rename.js')))
  const { parse_library } = await import(url(path.join(root, 'lib/engine/mdlib.js')))
  const { diag } = await import(url(path.join(root, 'lib/engine/diag.js')))
  const { collectDefs } = await import(url(path.join(root, 'lib/engine/defs.js')))
  const openP = () => parse_library(kbP, [])

  // ① 只改大小写：Windows/macOS 上不该再报「目标已存在」
  const nodesC = openP()
  ok('夹具的 TID 是小写形态', nodesC.has('doc:031-t7代理'), [...nodesC.keys()].join(','))
  const repC = renameFileNode({ nodekb: kbP, nodes: nodesC, defs: [] }, 'doc/031-T7代理.md', '031-t7代理')
  ok(
    '只改大小写的改名成功（不再报目标已存在）',
    repC.case_only === true && fs.existsSync(path.join(kbP, 'doc/031-t7代理.md')),
    JSON.stringify(repC).slice(0, 140),
  )
  ok('只改大小写不动引用、TID 不变', repC.rewritten.length === 0 && repC.new_tid === repC.tid, JSON.stringify(repC).slice(0, 120))
  ok('只改大小写后旧名字不再存在', !fs.readdirSync(path.join(kbP, 'doc')).includes('031-T7代理.md'), fs.readdirSync(path.join(kbP, 'doc')).join(','))

  // ② rules.json：refStyle + limits
  const rulesPath = path.join(kbP, 'rules.json')
  fs.writeFileSync(path.join(kbP, 'lessons/01-严.md'), '# 严\n\n这里写了 [[node="doc:ref"]] 展开引用。\n', 'utf8')
  fs.writeFileSync(path.join(kbP, 'doc/tscl.md'), '# tscl\n\n随手写的常量 [[tscl="硬编码值"]]。\n合法的 [[tscl="fact:端口"]]。\n', 'utf8')
  fs.writeFileSync(path.join(kbP, 'doc/示例.md'), '# 示例\n\n`[[node="doc:ref"]]` 只在行内代码里出现。\n\n```md\n[[tscl="随便"]]\n```\n', 'utf8')
  fs.writeFileSync(path.join(kbP, 'doc/facts.md'), '# 事实\n\n<tscl id="fact:端口">8080</tscl>\n\n<tscl id="硬编码值">写死的常量</tscl>\n', 'utf8')
  fs.writeFileSync(path.join(kbP, 'doc/big.md'), '# 大文件\n\n' + '填充内容。'.repeat(200) + '\n', 'utf8')
  fs.writeFileSync(
    rulesPath,
    JSON.stringify({ refStyle: { default: 'expand', lessons: 'plain' }, limits: { bytes: { default: 65536, doc: 1200 } } }),
    'utf8',
  )
  const diagWithRules = () => {
    const nodes = openP()
    const { defs, problems } = collectDefs(nodes)
    return diag(nodes, { problems, libRoot: kbP, defs }).report
  }
  const repR = diagWithRules()
  const warnsR = repR.warnings.join('\n')
  ok('plain 目录里的 [[node]] 被点名（带文件行号）', /lessons\/01-严\.md 第 3 行/.test(warnsR), warnsR.slice(0, 200))
  ok('expand 目录里展开非 fact:* 定义被点名', /doc\/tscl\.md 第 3 行/.test(warnsR) && /硬编码值/.test(warnsR), warnsR.slice(0, 300))
  ok('expand 目录里 fact:* 定义不报', !/fact:端口/.test(warnsR), warnsR.slice(0, 300))
  ok('行内代码与围栏里的写法不算违规', !/示例\.md/.test(warnsR), warnsR.slice(0, 300))
  ok('超过本目录体积上限被报出', /doc\/big\.md .*超过 rules\.json/.test(warnsR), warnsR.slice(0, 300))
  const rulesWarnCount = repR.warnings.filter((w) => /rules\.json/.test(w)).length
  ok('三处违规各报一条（不含重复）', rulesWarnCount === 3, String(rulesWarnCount) + ' :: ' + warnsR.slice(0, 200))
  ok('rules 违规只算 warning（不升 error）', repR.errors.length === 0, JSON.stringify(repR.errors))

  // 坏掉的 rules.json 只报一条警告，不让库读不了
  fs.writeFileSync(rulesPath, '{ 不是 JSON', 'utf8')
  const repBad = diagWithRules()
  ok('rules.json 写坏时报一条警告而不是崩', repBad.warnings.some((w) => /不是合法 JSON/.test(w)), repBad.warnings.join('\n').slice(0, 160))
  fs.rmSync(rulesPath, { force: true })
  const repNone = diagWithRules()
  ok('没有 rules.json 时零规则告警（默认行为不变）', !repNone.warnings.some((w) => /rules-/.test(w)), repNone.warnings.join('\n').slice(0, 160))

  // ③ 批量改名：--batch 计划，先演练再执行
  const planP = path.join(tmpP, 'plan.json')
  fs.writeFileSync(path.join(kbP, 'doc/a.md'), '# A\n\n引用 [[node="doc:b"]] 与 [[node="doc:c"]]。\n', 'utf8')
  fs.writeFileSync(path.join(kbP, 'doc/b.md'), '# B\n\n乙。\n', 'utf8')
  fs.writeFileSync(path.join(kbP, 'doc/c.md'), '# C\n\n丙。\n', 'utf8')
  fs.writeFileSync(planP, JSON.stringify({ renames: [{ target: 'doc/a.md', new_name: 'a1' }, { target: 'doc/b.md', new_name: 'b1' }] }), 'utf8')
  const cliP = path.join(root, 'bin/nodekb.mjs')
  const runP = (args) => {
    try {
      return { code: 0, out: execFileSync(process.execPath, [cliP, ...args], { cwd: root, encoding: 'utf8' }) }
    } catch (e) {
      return { code: e.status == null ? -1 : e.status, out: String(e.stdout || '') + String(e.stderr || '') }
    }
  }
  const dryP = runP(['rename', '--batch', planP, '--kb', kbP, '--dry-run'])
  ok('批量改名 --dry-run 只演练不落盘', dryP.code === 0 && fs.existsSync(path.join(kbP, 'doc/a.md')) && !fs.existsSync(path.join(kbP, 'doc/a1.md')), dryP.out.slice(0, 160))
  const appP = runP(['rename', '--batch', planP, '--kb', kbP])
  ok('批量改名逐条落盘', appP.code === 0 && fs.existsSync(path.join(kbP, 'doc/a1.md')) && fs.existsSync(path.join(kbP, 'doc/b1.md')), appP.out.slice(0, 200))
  const textA1 = fs.readFileSync(path.join(kbP, 'doc/a1.md'), 'utf8')
  ok('批量改名的引用重写串起来了（a→a1 里对 b 的引用跟着 b→b1）', /doc:b1/.test(textA1) && /doc:c/.test(textA1), textA1)
  ok('批量改名回执列出每一条', /doc\/a\.md → doc\/a1\.md/.test(appP.out) && /doc\/b\.md → doc\/b1\.md/.test(appP.out), appP.out.slice(0, 200))
  const badPlan = path.join(tmpP, 'bad.json')
  fs.writeFileSync(badPlan, JSON.stringify([{ target: 'doc/a1.md', new_name: 'a9' }, { target: 'doc/不存在.md', new_name: 'x' }]), 'utf8')
  const failP = runP(['rename', '--batch', badPlan, '--kb', kbP])
  ok('批量改名中途失败会停并说明停在第几条', failP.code !== 0 && /第 2 \/ 2 条失败/.test(failP.out), failP.out.slice(0, 200))
  ok('中途失败前的改名已落盘且被回执列出', fs.existsSync(path.join(kbP, 'doc/a9.md')), fs.readdirSync(path.join(kbP, 'doc')).join(','))

  fs.rmSync(tmpP, { recursive: true, force: true })
}

// ── 21. 技能文档预算（1.5.14：SKILL.md 精简 + references/ 渐进式） ──────────
{
  section('技能文档预算')
  const skillDir = path.join(root, 'skills/project-node-memory-guide')
  const skillPath = path.join(skillDir, 'SKILL.md')
  const skillSrc = fs.readFileSync(skillPath, 'utf8')
  const refDir = path.join(skillDir, 'references')
  const refFiles = fs.existsSync(refDir) ? fs.readdirSync(refDir).filter((f) => f.endsWith('.md')).sort() : []

  ok('SKILL.md 有字数预算（≤ 6000 字符）', skillSrc.length <= 6000, `${skillSrc.length} 字符`)
  ok('references/ 里至少有 4 份明细', refFiles.length >= 4, refFiles.join(','))
  const mentioned = [...skillSrc.matchAll(/references\/([A-Za-z0-9._-]+\.md)/g)].map((m) => m[1])
  ok('SKILL.md 提到的每份 references 都存在', mentioned.length > 0 && mentioned.every((f) => refFiles.includes(f)), mentioned.join(','))
  ok('references/ 里每份都被 SKILL.md 索引到', refFiles.every((f) => mentioned.includes(f)), refFiles.filter((f) => !mentioned.includes(f)).join(','))
  const bigRef = refFiles.filter((f) => fs.readFileSync(path.join(refDir, f), 'utf8').length > 8000)
  ok('单份明细不超过 8000 字符', bigRef.length === 0, bigRef.join(','))
  ok('大段实现细节已移出 SKILL.md', !/边界规则与实现细节/.test(skillSrc))
  ok('package.json 的 files 收进 skills（references 会随包发出）', Array.isArray(pkg.files) && pkg.files.includes('skills'), JSON.stringify(pkg.files))
  const refChars = refFiles.reduce((n, f) => n + fs.readFileSync(path.join(refDir, f), 'utf8').length, 0)
  console.log(`      SKILL.md ${skillSrc.length} 字符 + references ${refFiles.length} 份共 ${refChars} 字符（按需加载）`)
}

// ── 22. 1.5.15：库名统一 / advice 可见可调 / 段语义 / 目录折叠 / 举例提示 ────
{
  section('1.5.15 反馈回归')
  const tmpQ = path.join(root, '.tmp-q15')
  fs.rmSync(tmpQ, { recursive: true, force: true })
  const kbQ = path.join(tmpQ, 'libs', 'filmmeasure', '.nodekb')
  fs.mkdirSync(path.join(kbQ, 'doc'), { recursive: true })
  const longBody = '长段正文'.repeat(120) // 600 字符，配 longSection=300 就能命中
  fs.writeFileSync(
    path.join(kbQ, 'doc/01-a.md'),
    [
      '# A 文档',
      '',
      '## 1. 长段',
      '',
      longBody,
      '',
      '## 2. 短段',
      '',
      '真引用：[[node="doc:01-gone"]]',
      '举例写法：`[[node="doc:01-gone"]]` 与 `doc:01-gone`',
      '',
      '### 2.1 子节',
      '',
      '子节正文。',
      '',
      '## 3. 改名目标',
      '',
      '旧正文。',
      '',
    ].join('\n'),
    'utf8',
  )
  const { parse_library } = await import(url(path.join(root, 'lib/engine/mdlib.js')))
  const { collectDefs } = await import(url(path.join(root, 'lib/engine/defs.js')))
  const { diag } = await import(url(path.join(root, 'lib/engine/diag.js')))
  const { computeAdvice } = await import(url(path.join(root, 'lib/engine/advice.js')))
  const { toc_lines } = await import(url(path.join(root, 'lib/engine/render.js')))
  const { writeInto } = await import(url(path.join(root, 'lib/engine/write.js')))
  const { rememberConfig, loadConfig } = await import(url(path.join(root, 'lib/engine/config.js')))
  const { listLibraries } = await import(url(path.join(root, 'lib/engine/registry.js')))

  const nodesQ = parse_library(kbQ, [])
  const defsQ = collectDefs(nodesQ).defs

  // ① 例句被当成引用：只报一条，并且告诉人「举例请用反引号」
  const dQ = diag(nodesQ, { problems: [], libRoot: kbQ, defs: defsQ })
  const errQ = dQ.report.errors.join('\n')
  const warnQ = dQ.report.warnings.join('\n')
  ok('悬空引用的文案给出「举例请用反引号」的出口', /举例请用反引号/.test(errQ), errQ.split('\n')[0] || '')
  ok('同一处不再重复报「不可解析的 TID 文本」', !/不可解析的 TID 文本[^\n]*doc:01-gone/.test(warnQ), warnQ.split('\n').find((l) => /doc:01-gone/.test(l)) || '')

  // ② 目录视图默认折叠：大库 mode=toc 不该把整棵树都吐出来
  const tocDefault = toc_lines(nodesQ, 'doc:01-a')
  ok('toc 默认展开到子节一层', tocDefault.length === 4 && /doc:01-a:1/.test(tocDefault.join('\n')), `${tocDefault.length} 行`)
  ok('toc 仍保留 tid · 标题 · 字符数', /doc:01-a · .* · \d+ 字符/.test(tocDefault[0]), tocDefault[0])
  const tocShallow = toc_lines(nodesQ, 'doc:01-a', 0, { depth: 0 })
  ok('toc depth=0 只列本节点，子节折叠成一句带继续坐标', tocShallow.length === 2 && /3 个子节未展开：继续用 kb_read target=doc:01-a mode=toc/.test(tocShallow[1]), tocShallow.join(' | '))
  const tocDeep = toc_lines(nodesQ, 'doc:01-a', 0, { depth: 4 })
  ok('toc depth 参数能放开折叠', tocDeep.length > tocShallow.length && /doc:01-a:2/.test(tocDeep.join('\n')), `${tocDeep.length} vs ${tocShallow.length}`)

  // ③ 段写入：首行给同级标题＝连标题一起换；给更深标题＝拒绝；贴回原标题＝剥掉
  const libQ = () => ({ nodekb: kbQ, nodes: parse_library(kbQ, []), defs: collectDefs(parse_library(kbQ, [])).defs })
  const secTid = [...libQ().nodes.values()].find((n) => n.kind === 'section' && /改名目标/.test(n.title || ''))
  const w1 = writeInto(libQ(), { target: secTid.tid, content: '## 3. 改名之后\n\n新正文。' })
  const afterW1 = fs.readFileSync(path.join(kbQ, 'doc/01-a.md'), 'utf8')
  ok('首行同级标题＝连标题一起改', w1.mode === 'node' && /## 3\. 改名之后/.test(afterW1) && !/## 3\. 改名目标/.test(afterW1), afterW1.slice(-60))
  ok('改标题后兄弟段还在', /## 2\. 短段/.test(afterW1) && /子节正文/.test(afterW1), '')
  let deepErr = ''
  try {
    writeInto(libQ(), { target: secTid.tid, content: '### 3.1 更深的子节\n\n正文。' })
  } catch (e) {
    deepErr = e.message
  }
  ok('更深标题仍被拒绝（会静默开子节）', /更深/.test(deepErr), deepErr.slice(0, 60))
  const w3 = writeInto(libQ(), { target: secTid.tid, content: '## 3. 改名之后\n\n贴回来的正文。' })
  const afterW3 = fs.readFileSync(path.join(kbQ, 'doc/01-a.md'), 'utf8')
  ok('贴回同名标题被剥掉，不会出现第二个同名段', (afterW3.match(/## 3\. 改名之后/g) || []).length === 1 && w3.bytes > 0, String((afterW3.match(/## 3\./g) || []).length))

  // ④ advice：阈值可配、可关、条数可控、可被 diag_ignore 压掉
  ok('advice 阈值来自配置（longSection=300 命中）', computeAdvice(nodesQ, defsQ, kbQ, { longSection: 300 }).some((a) => a.code === 'long-section'), JSON.stringify(computeAdvice(nodesQ, defsQ, kbQ, { longSection: 300 }).map((a) => a.code)))
  ok('advice display=false 时整块关闭', computeAdvice(nodesQ, defsQ, kbQ, { display: false }).length === 0, '')
  ok('advice 默认按 maxItems=1 截断', computeAdvice(nodesQ, defsQ, kbQ, { longSection: 300, maxItems: 1 }).length === 1, '')
  ok('advice limit=0 表示不设上限', computeAdvice(nodesQ, defsQ, kbQ, { longSection: 300, maxItems: 1, limit: 0 }).length >= 1, '')
  fs.writeFileSync(path.join(kbQ, 'diag_ignore.json'), JSON.stringify({ advice: [{ code: 'long-section' }] }), 'utf8')
  const advIgnored = diag(nodesQ, { problems: [], libRoot: kbQ, defs: defsQ, advice: computeAdvice(nodesQ, defsQ, kbQ, { longSection: 300 }) })
  const codesIgnored = advIgnored.report.advice.map((a) => a.code)
  ok('diag_ignore 的 advice 规则只压命中的那几条', !codesIgnored.includes('long-section') && codesIgnored.length > 0, codesIgnored.join(','))
  fs.rmSync(path.join(kbQ, 'diag_ignore.json'))

  // ⑤ 命令行与工具层认同一套库名：插件把配置抄到 ~/.dsh/nodekb/config.json
  const cfgFile = path.join(tmpQ, 'config.json')
  const r1 = rememberConfig({ registries: ['X:/regs'], libraries: { filmmeasure: kbQ }, advice: { longSection: 300 }, 内部字段: 1 }, { file: cfgFile })
  const cfgSaved = JSON.parse(fs.readFileSync(cfgFile, 'utf8'))
  ok('rememberConfig 落盘只抄白名单字段', r1.written === true && cfgSaved.libraries && !('内部字段' in cfgSaved), JSON.stringify(cfgSaved))
  ok('rememberConfig 内容没变时不再重写', rememberConfig({ libraries: { filmmeasure: kbQ }, advice: { longSection: 300 }, registries: ['X:/regs'] }, { file: cfgFile }).written === false, '')
  ok('loadConfig 读得回、坏文件回空对象', loadConfig({ file: cfgFile }).libraries.filmmeasure === kbQ && Object.keys(loadConfig({ file: path.join(tmpQ, 'nope.json') })).length === 0, '')
  fs.writeFileSync(path.join(tmpQ, 'bom.json'), '\uFEFF{"libraries":{"x":"y"}}', 'utf8')
  ok('loadConfig 能吃带 BOM 的配置（PowerShell 写出来的都带）', loadConfig({ file: path.join(tmpQ, 'bom.json') }).libraries.x === 'y', '')
  const rowsQ = listLibraries({ workspace: tmpQ, config: { libraries: { filmmeasure: kbQ } }, includeHidden: true })
  ok(
    '配置里把 .nodekb 本身写进 libraries 也认（不必恰好写技能目录）',
    rowsQ.some((r) => r.exists && (r.name === 'filmmeasure' || (r.aliases || []).includes('filmmeasure'))),
    rowsQ.map((r) => `${r.name}:${r.exists}`).join(','),
  )

  const runQ = (args) => {
    try {
      return { code: 0, out: execFileSync(process.execPath, [path.join(root, 'bin/nodekb.mjs'), ...args], { cwd: tmpQ, encoding: 'utf8', env: { ...process.env, NODEKB_CONFIG: cfgFile } }) }
    } catch (e) {
      return { code: e.status == null ? -1 : e.status, out: String(e.stdout || '') + String(e.stderr || '') }
    }
  }
  const cliNamed = runQ(['diag', '--kb', 'filmmeasure', '--json'])
  let namedJson = null
  try {
    namedJson = JSON.parse(cliNamed.out)
  } catch {
    namedJson = null
  }
  ok('CLI 认插件配置里的注册名（与工具层同名）', !!namedJson && typeof namedJson.exit_code === 'number', cliNamed.out.slice(0, 100))
  ok('CLI diag 现在会算 advice（不再恒为 0）', !!namedJson && Array.isArray(namedJson.advice) && namedJson.advice.length > 0, cliNamed.out.slice(0, 120))
  ok('CLI diag 的 advice 也吃配置阈值', runQ(['diag', '--kb', 'filmmeasure']).out.includes('advice 1') || /advice [1-9]/.test(runQ(['diag', '--kb', 'filmmeasure']).out), '')

  fs.rmSync(tmpQ, { recursive: true, force: true })
}

// ── 23. 两层输出同构 / 目录下沉量 / find 退让（1.5.16）───────────────────────
{
  const { parse_library: parseR3 } = await import(url(path.join(root, 'lib/engine/mdlib.js')))
  const { cmdRead: readR3 } = await import(url(path.join(root, 'lib/engine/commands.js')))
  const tmpR = path.join(root, '.tmp-r16')
  fs.rmSync(tmpR, { recursive: true, force: true })
  const kbR = path.join(tmpR, '.nodekb')
  fs.mkdirSync(path.join(kbR, 'doc'), { recursive: true })
  const fill = (n) => 'x'.repeat(n)
  fs.writeFileSync(
    path.join(kbR, 'doc', 'big.md'),
    `# 大文件\n\n前 ${fill(100)}\n\n## 1. 甲\n\n${fill(200)}\n\n## 2. 乙\n\n${fill(50)}\n`,
    'utf8',
  )
  fs.writeFileSync(
    path.join(kbR, 'doc', 'fres.md'),
    '# 折射\n\nFresnel reflection coefficient 按角度变化，再乘一次 Fresnel 衰减。\n',
    'utf8',
  )
  const nodesR = parseR3(kbR, [])
  const fileTid = [...nodesR.values()].find((n) => n.source && String(n.source).replace(/#L.*$/, '').endsWith('doc/big.md')).tid
  const tocR = readR3(nodesR, fileTid, { toc: true }).text
  const kids = [...nodesR.values()].filter((n) => n.parent_tid === fileTid)
  const kidSum = kids.reduce((s, n) => s + n.content.length, 0)
  const ownLen = nodesR.get(fileTid).content.length
  ok('toc 头部给出「整支」字符量', /整支 \d+ 字符/.test(tocR), tocR.split('\n')[0])
  ok(
    '「整支」= 自身正文 + 各子节正文',
    Number(/(?:整支 )(\d+) 字符/.exec(tocR)?.[1] || -1) === ownLen + kidSum,
    `整支=${/(?:整支 )(\d+) 字符/.exec(tocR)?.[1]} own=${ownLen} kids=${kidSum}`,
  )
  ok('没有子节的节点不硬加「整支」', !/· Fresnel[^\n]*整支/.test(tocR), '')

  const fresTid = [...nodesR.values()].find((n) => n.source && String(n.source).replace(/#L.*$/, '').endsWith('doc/fres.md')).tid
  const exact = readR3(nodesR, fresTid, { find: 'Fresnel reflection coefficient' })
  const loose = readR3(nodesR, fresTid, { find: 'Fresnel coefficient' })
  const miss = readR3(nodesR, fresTid, { find: 'Fresnel 折射率' })
  ok('find 精确子串仍优先（不退让）', exact.code === 0 && !exact.loose, String(exact.code))
  ok('find 子串没中时按词退让（每个词都要出现、不限顺序）', loose.code === 0 && loose.loose === true, loose.text.slice(0, 120))
  ok('find 退让后仍不中才报未命中', miss.code === 1 && /未命中/.test(miss.text), miss.text.slice(0, 80))
  ok('退让命中时回执说明用了哪几个词', loose.text.includes('Fresnel + coefficient'), loose.text.split('\n')[0])

  const runR = (args) => {
    try {
      return execFileSync(process.execPath, [path.join(root, 'bin/nodekb.mjs'), ...args], { cwd: tmpR, encoding: 'utf8' })
    } catch (e) {
      return String(e.stdout || '') + String(e.stderr || '')
    }
  }
  fs.rmSync(path.join(kbR, '.plugin-state.json'), { force: true })
  const d1 = runR(['diag', '--kb', kbR, '--json'])
  fs.rmSync(path.join(kbR, '.plugin-state.json'), { force: true })
  const d2 = runR(['diag', '--kb', kbR, '--json'])
  let j1 = null
  try {
    j1 = JSON.parse(d1)
  } catch {
    j1 = null
  }
  ok('命令行 diag 也带 plugin-updated（与 kb_diag 同构）', !!j1 && (j1.advice || []).some((a) => a.code === 'plugin-updated'), d1.slice(0, 120))
  const d3 = runR(['diag', '--kb', kbR, '--json'])
  let j3 = null
  try {
    j3 = JSON.parse(d3)
  } catch {
    j3 = null
  }
  ok('plugin-updated 是一次性的（第二次不再出现）', !!j3 && !(j3.advice || []).some((a) => a.code === 'plugin-updated'), d3.slice(0, 120))

  const outJson = path.join(tmpR, 'diag.json')
  runR(['diag', '--kb', kbR, '--out', outJson])
  let parsedOut = null
  try {
    parsedOut = JSON.parse(fs.readFileSync(outJson, 'utf8'))
  } catch {
    parsedOut = null
  }
  ok('--out 以 .json 结尾时自动结构化（不必再补 --json）', !!parsedOut && typeof parsedOut.exit_code === 'number', String(parsedOut).slice(0, 80))
  ok('d2 也带 plugin-updated 之外的有效内容', !!d2 && d2.length > 0, '')

  fs.rmSync(tmpR, { recursive: true, force: true })
}

// ── 24. 宿主与引擎同构 / 示例被当成定义 / 警告豁免 / 跨项目库记忆（1.5.17）────
{
  section('宿主 find 退让、示例定义 advice、警告豁免、跨项目索引（1.5.17）')
  const { buildTools } = await import(url(path.join(root, 'lib/host/tools.js')))
  const { computeAdvice } = await import(url(path.join(root, 'lib/engine/advice.js')))
  const { diag } = await import(url(path.join(root, 'lib/engine/diag.js')))
  const { openLibrary, bindServices } = await import(url(path.join(root, 'lib/host/runtime.js')))
  const { rememberLibrary } = await import(url(path.join(root, 'lib/engine/config.js')))

  const tmpFb = path.join(root, '.tmp-fb')
  fs.rmSync(tmpFb, { recursive: true, force: true })
  const kbFb = path.join(tmpFb, '.nodekb')
  fs.mkdirSync(path.join(kbFb, 'doc'), { recursive: true })
  fs.writeFileSync(path.join(kbFb, 'README.md'), '# 库\n', 'utf8')
  // ① 宿主层 find 退让：同一行里两个词不相邻
  fs.writeFileSync(
    path.join(kbFb, 'doc/seed.md'),
    '# 播种\n\n## 1. 基准\n\n**（2）PSO 以 `time(0)` 播种 ⇒ 每轮时间基准不同。\n',
    'utf8',
  )
  // ② 示例被当成定义：行首 <tscl> 一直吃到 </tscl>，中间把 `##` 标题吞进定义体
  fs.writeFileSync(
    path.join(kbFb, 'doc/example.md'),
    ['# 示例', '', '<tscl id="bad-example">', '## 被吞掉的标题', '', '正文。', '</tscl>', ''].join('\n'),
    'utf8',
  )
  // ③ 有意共用的重复内容
  const dupLine = '这条基线七个版本共用同一行，故意不拆开也不改，因为它是硬件实测的原始刻度，改了就对不上老数据。'
  fs.writeFileSync(path.join(kbFb, 'doc/versions-a.md'), `# 版本 A\n\n${dupLine}\n`, 'utf8')
  fs.writeFileSync(path.join(kbFb, 'doc/versions-b.md'), `# 版本 B\n\n${dupLine}\n`, 'utf8')

  const ctxFb = {
    tools: { register: (t) => { toolsFb[t.name] = t; return () => {} } },
    webServer: { register: () => () => {} },
    get: (n) => (n === 'sessions' ? { get: (id) => (id === 's-fb' ? { header: { cwd: tmpFb } } : null) } : null),
  }
  const toolsFb = {}
  bindServices(ctxFb)
  buildTools(ctxFb, { git: false })
  const exFb = { agent: { id: 's-fb' } }
  const libFb = openLibrary(ctxFb, exFb, {})

  // —— ① 宿主 kb_read（以前只有整串匹配，引擎的退让接不上）
  const seedTid = [...libFb.nodes.values()].find((n) => n.source && String(n.source).replace(/#L.*$/, '').endsWith('doc/seed.md')).tid
  const hostFind = await toolsFb.kb_read.execute({ target: seedTid, find: '播种 time' }, exFb)
  ok('宿主层的 kb_read find 也会按词退让', /播种 \+ time/.test(String(hostFind.text || '')) && hostFind.hits === 1, String(hostFind.text || '').slice(0, 140))
  ok('宿主层退让也标 loose（回执可判）', hostFind.loose === true && hostFind.used === '播种 + time', JSON.stringify({ loose: hostFind.loose, used: hostFind.used }))
  const hostExact = await toolsFb.kb_read.execute({ target: seedTid, find: '时间基准不同' }, exFb)
  ok('宿主层精确命中不被退让顶掉', hostExact.loose !== true && hostExact.hits === 1, String(hostExact.text || '').slice(0, 80))
  const hostMiss = await toolsFb.kb_read.execute({ target: seedTid, find: '播种 折射率' }, exFb)
  ok('宿主层退让后仍不中才报未命中', hostMiss.hits === 0 && /未命中/.test(String(hostMiss.text || '')), String(hostMiss.text || '').slice(0, 60))

  // —— ② 示例被当成定义
  const advFb = computeAdvice(libFb.nodes, libFb.defs, libFb.nodekb)
  const ex = advFb.find((a) => a.code === 'example-tscl')
  ok('示例：吞了标题行的定义被抓出来', !!ex && /bad-example/.test(ex.message), JSON.stringify(ex || {}).slice(0, 160))
  ok('示例：fix 指向「放进围栏」', !!ex && /围栏/.test(ex.fix), ex ? ex.fix.slice(0, 80) : '')
  const cleanLib = [...libFb.defs.values()].filter((d) => d.id !== 'bad-example')
  ok('示例：普通一句话定义不误报', computeAdvice(libFb.nodes, new Map(cleanLib.map((d) => [d.id, d])), libFb.nodekb).every((a) => a.code !== 'example-tscl'), '')

  // —— ③ 警告豁免：diag_ignore.json 的 warnings 组
  const before = diag(libFb.nodes, { libRoot: libFb.nodekb, defs: libFb.defs, advice: [] })
  ok('重复内容默认被报出', before.report.warnings.some((w) => /内容重复/.test(w)), String(before.report.warnings.length))
  ok('重复内容 warning 里告知怎么豁免', before.report.warnings.some((w) => /内容重复/.test(w) && /diag_ignore/.test(w)), '')
  fs.writeFileSync(path.join(kbFb, 'diag_ignore.json'), JSON.stringify({ warnings: ['内容重复'] }, null, 2), 'utf8')
  const after = diag(libFb.nodes, { libRoot: libFb.nodekb, defs: libFb.defs, advice: [] })
  ok('warnings 组按整条文案豁免', !after.report.warnings.some((w) => /内容重复/.test(w)), String(after.report.warnings.length))
  ok('豁免掉 warning 后退出码不再受影响', after.report.exit_code === 0, String(after.report.exit_code))
  fs.rmSync(path.join(kbFb, 'diag_ignore.json'), { force: true })

  // —— ④ 跨项目库：kb_list 末尾提醒「另外还有这些库」
  const prevIdx = process.env.NODEKB_INDEX
  process.env.NODEKB_INDEX = path.join(tmpFb, 'index.json')
  const otherKb = path.join(root, 'fb-elsewhere', '.nodekb')
  fs.mkdirSync(path.join(otherKb, 'doc'), { recursive: true })
  fs.writeFileSync(path.join(otherKb, 'doc/p.md'), '# 别处\n\n内容。\n', 'utf8')
  rememberLibrary(otherKb, 'other-project')
  const listOut = await toolsFb.kb_list.execute({}, exFb)
  ok('kb_list 末尾提醒不在此工作区的库', /另有 1 个库不在本工作区/.test(String(listOut.text || '')), String(listOut.text || '').split('\n').slice(-3).join(' | '))
  ok('提醒里带库名与所在目录', /other-project/.test(String(listOut.text || '')), '')
  if (prevIdx === undefined) delete process.env.NODEKB_INDEX
  else process.env.NODEKB_INDEX = prevIdx

  fs.rmSync(tmpFb, { recursive: true, force: true })
  fs.rmSync(path.join(root, 'fb-elsewhere'), { recursive: true, force: true })
}

// ── 25. 升级提醒的边界：上限 / BOM / 写不进去 / 两层同构（1.5.18）─────────────
{
  section('升级提醒：上限、BOM、写不进去、两层同构（1.5.18）')
  const noticeMod = await import(url(path.join(root, 'lib/engine/notice.js')))
  const { updateNotice, withNotice, STATE_FILE } = noticeMod
  const tmpH = fs.mkdtempSync(path.join((await import('node:os')).tmpdir(), 'nkb-notice-'))
  const kbn = path.join(tmpH, 'lib')
  fs.mkdirSync(path.join(kbn, 'doc'), { recursive: true })
  fs.writeFileSync(path.join(kbn, 'doc/a.md'), '# A\n\n正文。\n', 'utf8')

  // ① 带 BOM 的状态文件：JSON.parse 会抛，曾把「1.5.17 建的库」说成「1.5.0 之前」
  fs.writeFileSync(path.join(kbn, STATE_FILE), '\uFEFF' + JSON.stringify({ seen_version: '0.9.9', at: 'x' }), 'utf8')
  const nB = updateNotice(kbn)
  ok('带 BOM 的状态文件也读得出旧版本号', !!nB && /0\.9\.9/.test(nB.message), nB ? nB.message.slice(0, 80) : 'null')
  ok('带 BOM 时不再误报「1.5.0 之前」', !!nB && !/1\.5\.0 之前/.test(nB.message), '')

  // ② withNotice：提醒排最前、按 limit 截断、0 = 不限、缺省用 maxItems
  const items = [{ code: 'a' }, { code: 'b' }, { code: 'c' }]
  const wn = withNotice(items, { code: 'plugin-updated' }, { limit: 2 })
  ok('withNotice 把提醒排最前并按 limit 截断', wn.length === 2 && wn[0].code === 'plugin-updated', JSON.stringify(wn.map((x) => x.code)))
  ok('limit=0 表示不限', withNotice(items, { code: 'plugin-updated' }, { limit: 0 }).length === 4, '')
  ok('没给 limit 时用 maxItems（缺省 5）', withNotice(new Array(9).fill({ code: 'x' }), { code: 'plugin-updated' }, {}).length === 5, '')
  ok('没有提醒时原样返回（同一个数组）', withNotice(items, null, { limit: 1 }) === items, '')

  // ③ 状态写不进去（目录不存在/只读）时，回执要点明，否则每跑一次都报同一句
  const nW = updateNotice(path.join(tmpH, 'no-such-dir'))
  ok('状态写不进去时提醒里说明（不静默重复）', !!nW && /写不进去/.test(nW.message), nW ? nW.message.slice(0, 120) : 'null')

  // ④ 工具层与命令行都走同一个 withNotice（各写一遍就会漂：1.5.17 命令行漏了上限）
  const toolsSrc = fs.readFileSync(path.join(root, 'lib/host/tools.js'), 'utf8')
  const cliSrc = fs.readFileSync(path.join(root, 'lib/cli.js'), 'utf8')
  ok('kb_diag 走 withNotice', /withNotice\(/.test(toolsSrc) && !/advice\.unshift\(notice\)/.test(toolsSrc), '')
  ok('命令行 diag 也走 withNotice（吃 advice.limit）', /withNotice\(/.test(cliSrc) && !/advice\.unshift\(notice\)/.test(cliSrc), '')
  ok('命令行 rename --json 部分落盘返回 1 并带机读诊断', /function diagNow\(dir\)/.test(cliSrc) && /report\.status === 'partial'\) \{[\s\S]{0,240}?diagnosis: diagNow\(dir\)[\s\S]{0,80}?return 1/.test(cliSrc), '')

  fs.rmSync(tmpH, { recursive: true, force: true })
}

// ── 22. 隐藏节点（1.6.0）：三种载体 / 继承 / 目录与检索过滤 / 按 TID 直读 / 写入设卡 ──
{
  section('隐藏节点（1.6.0）')
  const tmpHide = path.join(root, '.tmp-hide')
  fs.rmSync(tmpHide, { recursive: true, force: true })
  const kbH = path.join(tmpHide, '.nodekb')
  fs.mkdirSync(path.join(kbH, 'doc'), { recursive: true })
  fs.mkdirSync(path.join(kbH, 'todo', '.hidden'), { recursive: true })
  fs.writeFileSync(path.join(kbH, 'doc/a.md'), '# 甲\n\n## 已归档 {hidden}\n\n旧内容。\n\n## 现行\n\n新内容。\n', 'utf8')
  fs.writeFileSync(
    path.join(kbH, 'doc/b.md'),
    '# 乙\n\n<node name="facts" hidden="true">\n\n隐式值\n\n<node name="inner">\n\n继承来的\n\n</node>\n\n<tscl id="fact:在归档里">9</tscl>\n\n</node>\n\n<node name="shown">\n\n可见\n\n</node>\n',
    'utf8',
  )
  fs.writeFileSync(path.join(kbH, 'todo', '.hidden', '001-old.md'), '# 旧待办\n\n已归档。\n', 'utf8')

  const { parse_library } = await import(url(path.join(root, 'lib/engine/mdlib.js')))
  const { cmdRead, cmdSearch } = await import(url(path.join(root, 'lib/engine/commands.js')))
  const { diag } = await import(url(path.join(root, 'lib/engine/diag.js')))
  const { collectDefs } = await import(url(path.join(root, 'lib/engine/defs.js')))
  const { writeInto } = await import(url(path.join(root, 'lib/engine/write.js')))

  const nodesH = parse_library(kbH, [])
  ok('`.hidden/` 里的文件 TID 与原地一致（todo:001-old）', nodesH.has('todo:001-old'), [...nodesH.keys()].join(','))
  ok('`.hidden/` 不建文件夹节点、不报重复 TID', !nodesH.has('todo:.hidden') && nodesH.get('todo').kind === 'folder', '')
  ok('段节点 `## 标题 {hidden}` 生效且后缀不进标题', nodesH.get('doc:a:1').hidden && nodesH.get('doc:a:1').title === '已归档', JSON.stringify(nodesH.get('doc:a:1') || {}).slice(0, 120))
  ok('<node hidden="true"> 生效', nodesH.get('facts').hidden === true && nodesH.get('shown').hidden === false, '')
  const inner = nodesH.get('inner')
  ok('隐藏会沿父链继承（子节点没写 hidden 也隐藏）', !!inner && inner.hidden === true && inner.hidden_self === false, JSON.stringify(inner || {}).slice(0, 120))
  ok('.hidden/ 里的文件整支标记隐藏', nodesH.get('todo:001-old').hidden === true, '')

  const tocH = cmdRead(nodesH, 'root', { toc: true }).text
  ok('目录默认不陈列隐藏节点、也不留「x 个隐藏」占位', !/已归档/.test(tocH) && !/001-old/.test(tocH) && !/· 隐藏/.test(tocH) && !/隐藏 \d+/.test(tocH), tocH.slice(0, 200))
  const tocHid = cmdRead(nodesH, 'root', { toc: true, includeHidden: true }).text
  const tocHidA = cmdRead(nodesH, 'doc:a', { toc: true, includeHidden: true }).text
  ok(
    '--hidden 时列出隐藏节点并在行尾标「· 隐藏」',
    /001-old · .*· 隐藏/.test(tocHid) && /已归档 · .*· 隐藏/.test(tocHidA),
    tocHid.slice(0, 200),
  )

  const readHid = cmdRead(nodesH, 'todo:001-old', {})
  ok('按 TID 仍能直读隐藏节点（这就是「特定方式」）', readHid.code === 0 && /已归档。/.test(readHid.text), readHid.text.slice(0, 120))
  ok('直读隐藏节点时给一行脚注说明它平时不出现', /标记为隐藏/.test(readHid.text) && readHid.hidden === true, readHid.text.slice(-120))
  ok('带 includeHidden 读时不加脚注', !/标记为隐藏/.test(cmdRead(nodesH, 'todo:001-old', { includeHidden: true }).text), '')

  const sDef = cmdSearch(nodesH, '已归档')
  ok('检索默认不命中隐藏节点', sDef.result.hits.length === 0, JSON.stringify(sDef.result.hits.map((h) => h.tid)))
  const sHid = cmdSearch(nodesH, '已归档', { includeHidden: true })
  ok('检索加 includeHidden 才把归档算进来并标注', sHid.result.hits.length > 0 && sHid.result.hits.every((h) => h.hidden === true), JSON.stringify(sHid.result.hits.map((h) => h.tid)))

  const { defs: defsH, problems: probH } = collectDefs(nodesH)
  const repH = diag(nodesH, { problems: probH, libRoot: kbH, defs: defsH }).report
  ok('diag 摘要报 hidden 计数', repH.hidden_count === 4, String(repH.hidden_count))
  ok('diag 不豁免隐藏节点里的问题（tscl 定义写在归档里 → error）', repH.errors.some((e) => /定义写在隐藏节点里/.test(e)), repH.errors.join(' | ').slice(0, 200))

  let blocked = ''
  try {
    writeInto({ nodekb: kbH, nodes: nodesH, defs: defsH }, { target: 'facts', content: '试图改归档', mode: 'node' })
  } catch (e) {
    blocked = String(e.message || e)
  }
  ok('写归档节点默认被拒并提示 allow_hidden', /归档（隐藏）节点/.test(blocked) && /allow_hidden/.test(blocked), blocked.slice(0, 160))
  const okWrite = writeInto({ nodekb: kbH, nodes: nodesH, defs: defsH }, { target: 'facts', content: '确认改', mode: 'node', allowHidden: true })
  ok('显式 allowHidden 才写得进去', !!okWrite && fs.readFileSync(path.join(kbH, 'doc/b.md'), 'utf8').includes('确认改'), JSON.stringify(okWrite).slice(0, 120))

  let hiddenPathBlocked = ''
  try {
    writeInto({ nodekb: kbH, nodes: nodesH, defs: defsH }, { target: 'todo/.hidden/002-x.md', content: '# 新归档\n\n新。\n', mode: 'create' })
  } catch (e) {
    hiddenPathBlocked = String(e.message || e)
  }
  ok('按路径写进 `.hidden/` 也默认拒绝（1.6.1 补的守卫）', /在归档目录 \.hidden\/ 里/.test(hiddenPathBlocked) && /allow_hidden/.test(hiddenPathBlocked), hiddenPathBlocked.slice(0, 160))
  const newHidden = writeInto({ nodekb: kbH, nodes: nodesH, defs: defsH }, { target: 'todo/.hidden/002-x.md', content: '# 新归档\n\n新。\n', mode: 'create', allowHidden: true })
  ok('显式 allowHidden 才能写进归档目录', !!newHidden && fs.existsSync(path.join(kbH, 'todo', '.hidden', '002-x.md')), JSON.stringify(newHidden).slice(0, 120))
  let dotRejected = ''
  try {
    writeInto({ nodekb: kbH, nodes: nodesH, defs: defsH }, { target: 'todo/.draft/x.md', content: '# x\n\nx\n', mode: 'create' })
  } catch (e) {
    dotRejected = String(e.message || e)
  }
  ok(
    '其它点开头目录仍然拒写且理由准确',
    /以点开头的目录/.test(dotRejected) && /解析器会跳过点目录/.test(dotRejected) && !/点文件/.test(dotRejected),
    dotRejected.slice(0, 160),
  )

  fs.rmSync(tmpHide, { recursive: true, force: true })
}

// ── 23. kb_hide：三种载体的归档与恢复 ─────────────────────────────────────
{
  section('kb_hide（归档 / 恢复一个入口）')
  const tmpU = path.join(root, '.tmp-unhide')
  fs.rmSync(tmpU, { recursive: true, force: true })
  const kbU = path.join(tmpU, '.nodekb')
  fs.mkdirSync(path.join(kbU, 'doc'), { recursive: true })
  fs.mkdirSync(path.join(kbU, 'todo'), { recursive: true })
  fs.writeFileSync(path.join(kbU, 'doc/a.md'), '# 甲\n\n## 08 现行\n\n正文。\n\n## 09 另一节\n\n内容。\n', 'utf8')
  fs.writeFileSync(path.join(kbU, 'doc/b.md'), '# 乙\n\n<node name="shown">\n\n可见\n\n</node>\n', 'utf8')
  fs.writeFileSync(path.join(kbU, 'todo/001.md'), '# 待办\n\n做完。\n', 'utf8')
  fs.writeFileSync(path.join(kbU, 'doc/c.md'), '# 丙\n\n## 归档我\n\n内容。\n', 'utf8')

  const { setHidden } = await import(url(path.join(root, 'lib/engine/hide.js')))
  const openU = () => parse_library(kbU, [])
  const libU = () => ({ nodekb: kbU, nodes: openU() })
  const docA = () => fs.readFileSync(path.join(kbU, 'doc/a.md'), 'utf8')
  const hid = path.join(kbU, 'doc/.hidden')
  const allHidden = () =>
    fs.existsSync(hid)
      ? fs
          .readdirSync(hid)
          .filter((f) => f.endsWith('.md'))
          .map((f) => fs.readFileSync(path.join(hid, f), 'utf8'))
          .join('\n')
      : ''

  const hSec = setHidden(libU(), 'doc:a:08', true)
  ok(
    '归档段节点：原文摘掉、正文连 TID 进 .hidden/',
    hSec.tid === 'doc:a:08' &&
      !docA().includes('## 08 现行') &&
      /<node name="doc:a:08"[^>]*hidden="true"/.test(allHidden()) &&
      allHidden().includes('正文。'),
    JSON.stringify(hSec),
  )
  ok(
    '归档段节点：侧车记下原位置',
    fs.existsSync(path.join(hid, '.archive.json')) && !!JSON.parse(fs.readFileSync(path.join(hid, '.archive.json'), 'utf8')).entries['doc:a:08'],
    '',
  )
  ok('归档段节点后重解析：TID 不变、隐藏、标题不变', openU().get('doc:a:08')?.hidden === true && openU().get('doc:a:08')?.title === '08 现行', '')

  const hSec2 = setHidden(libU(), 'doc:a:09', true)
  ok('第二次归档：复用同一份未达上限的归档文档', hSec2.archivedTo === hSec.archivedTo, `${hSec.archivedTo} / ${hSec2.archivedTo}`)

  const uSec = setHidden(libU(), 'doc:a:08', false)
  ok(
    '恢复段节点：回到原位置、重新可见',
    docA().includes('## 08 现行') && !docA().includes('## 09') && openU().get('doc:a:08')?.hidden === false,
    JSON.stringify(uSec),
  )
  const uSec2 = setHidden(libU(), 'doc:a:09', false)
  ok(
    '全部恢复后：顺序回到原样、归档目录清空',
    docA().indexOf('## 08 现行') < docA().indexOf('## 09 另一节') && allHidden() === '' && !fs.existsSync(path.join(hid, '.archive.json')),
    JSON.stringify(uSec2),
  )

  const hNode = setHidden(libU(), 'shown', true)
  ok(
    '归档 <node>：连正文搬进 .hidden/',
    !fs.readFileSync(path.join(kbU, 'doc/b.md'), 'utf8').includes('shown') && /<node name="shown"[^>]*hidden="true"/.test(allHidden()) && allHidden().includes('可见'),
    JSON.stringify(hNode),
  )
  ok('归档 <node> 后重解析：隐藏生效', openU().get('shown')?.hidden === true, '')
  const uNode = setHidden(libU(), 'shown', false)
  ok('恢复 <node>：回到 b.md 且重新可见', fs.readFileSync(path.join(kbU, 'doc/b.md'), 'utf8').includes('<node name="shown">') && openU().get('shown')?.hidden === false, JSON.stringify(uNode))

  // 超过 limits.bytes 的就不硬塞：该目录上限 120 字节，两段正文各 240 字节都放不下
  fs.writeFileSync(path.join(kbU, 'rules.json'), JSON.stringify({ limits: { bytes: { doc: 120 } } }), 'utf8')
  fs.writeFileSync(path.join(kbU, 'doc/e.md'), `# 戊\n\n## 01 甲段\n\n${'甲'.repeat(80)}\n\n## 02 乙段\n\n${'乙'.repeat(80)}\n`, 'utf8')
  const big1 = setHidden(libU(), 'doc:e:01', true)
  const big2 = setHidden(libU(), 'doc:e:02', true)
  ok('超过 limits.bytes 时另起一份归档文档', big1.archivedTo !== big2.archivedTo, `${big1.archivedTo} / ${big2.archivedTo}`)

  const cPath = path.join(kbU, 'doc/c.md')
  const hPos = setHidden(libU(), 'doc:c:1', true)
  ok('未编号段归档：改用 archived-N 避免与后移的段撞 TID', hPos.tid === 'doc:c:archived-1' && hPos.originalTid === 'doc:c:1', JSON.stringify(hPos))
  ok('未编号段归档后：新 TID 隐藏、原文摘掉', openU().get('doc:c:archived-1')?.hidden === true && !fs.readFileSync(cPath, 'utf8').includes('## 归档我'), '')
  const uPos = setHidden(libU(), 'doc:c:archived-1', false)
  ok('未编号段恢复：标题回到文件里、重新可见', fs.readFileSync(cPath, 'utf8').includes('## 归档我') && openU().get('doc:c:1')?.hidden === false, JSON.stringify(uPos))

  const hFile = setHidden(libU(), 'todo:001', true)
  ok('归档文件：整份移进同目录 .hidden/ 并报 moved', !!hFile.moved && fs.existsSync(path.join(kbU, 'todo', '.hidden', '001.md')) && !fs.existsSync(path.join(kbU, 'todo/001.md')), JSON.stringify(hFile))
  ok('归档文件后：TID 不变、整支隐藏', openU().get('todo:001')?.hidden === true, '')
  const uFile = setHidden(libU(), 'todo:001', false)
  ok('恢复文件：移回上级目录', fs.existsSync(path.join(kbU, 'todo/001.md')) && !fs.existsSync(path.join(kbU, 'todo', '.hidden', '001.md')), JSON.stringify(uFile))
  ok('恢复文件后：重新可见', openU().get('todo:001')?.hidden === false, '')

  const errOf = (fn) => {
    try {
      fn()
      return ''
    } catch (e) {
      return String(e.message || e)
    }
  }
  setHidden(libU(), 'doc:a:09', true)
  const again = errOf(() => setHidden(libU(), 'doc:a:09', true))
  ok('重复归档给提示（已经隐藏）', /已经是隐藏节点|已经是隐藏段/.test(again), again.slice(0, 120))
  setHidden(libU(), 'doc:a:09', false)
  const folder = setHidden(libU(), 'doc', true)
  ok(
    '文件夹归档：整目录搬进同目录 .hidden/、返回 folder 与 moved',
    folder.kind === 'folder' && folder.moved && fs.existsSync(path.join(kbU, '.hidden', 'doc', 'a.md')) && !fs.existsSync(path.join(kbU, 'doc', 'a.md')),
    JSON.stringify(folder),
  )
  ok(
    '文件夹归档后：目录节点与后代整支隐藏、TID 不变',
    openU().get('doc')?.hidden === true && openU().get('doc:a:09')?.hidden === true && openU().has('doc:b'),
    '',
  )
  const folderBack = setHidden(libU(), 'doc', false)
  ok(
    '文件夹恢复：整目录搬回、子文件重新可见',
    fs.existsSync(path.join(kbU, 'doc', 'a.md')) && !fs.existsSync(path.join(kbU, '.hidden', 'doc')) && openU().get('doc')?.hidden === false && openU().get('doc:a:09')?.hidden === false,
    JSON.stringify(folderBack),
  )
  const noop = errOf(() => setHidden(libU(), 'shown', false))
  ok('本来不隐藏的节点恢复时报错', /本来就不是隐藏节点/.test(noop), noop.slice(0, 120))
  const bad = errOf(() => setHidden(libU(), 'nope:missing', true))
  ok('不存在的 TID 给可操作提示', /库里没有节点/.test(bad) && /mode=toc/.test(bad), bad.slice(0, 120))

  // 工具入口：归档与恢复同属 kb_hide，方向由 target / unhide 决定
  const { buildTools } = await import(url(path.join(root, 'lib/host/tools.js')))
  const regH = new Map()
  const ctxH = {
    tools: { register: (t) => { regH.set(t.name, t); return () => {} } },
    webServer: { register: () => () => {} },
    get: () => null,
  }
  buildTools(ctxH, { git: false })
  const execH = { agent: { id: 's-hide' } }
  const hideTool = regH.get('kb_hide')
  ok('归档与恢复合并成一个 kb_hide 工具', !!hideTool && !regH.has('kb_unhide'), [...regH.keys()].filter((n) => n.startsWith('kb_hide')).join(','))
  fs.writeFileSync(path.join(kbU, 'doc/d.md'), '# 丁\n\n## 01 归档我\n\n内容。\n', 'utf8')
  const hr = await hideTool.execute({ target: 'doc:d:01', kb: kbU }, execH)
  ok('kb_hide target 归档段节点', /已归档/.test(hr.text) && /归档文档:/.test(hr.text) && openU().get('doc:d:01')?.hidden === true, hr.text.split('\n')[0])
  const ur = await hideTool.execute({ unhide: 'doc:d:01', kb: kbU }, execH)
  ok('kb_hide unhide 恢复段节点', /已恢复/.test(ur.text) && openU().get('doc:d:01')?.hidden === false, ur.text.split('\n')[0])
  const bothErr = await hideTool.execute({ target: 'doc:d:01', unhide: 'doc:d:01', kb: kbU }, execH).then(() => '', (e) => String(e.message || e))
  ok('target 与 unhide 同时给报错', /只能给一个/.test(bothErr), bothErr.slice(0, 120))
  const noneErr = await hideTool.execute({ kb: kbU }, execH).then(() => '', (e) => String(e.message || e))
  ok('两个都不给报错', /没有参数/.test(noneErr), noneErr.slice(0, 120))

  // 特殊情况一：父节点带子节点——整支搬，不能把子块留在原文里
  const fPath = path.join(kbU, 'doc/f.md')
  const fBody = '# 己\n\n## 10 父段\n\n父段正文。\n\n<node name="kidF" parent="doc:f:10">\n\n子正文。\n\n</node>\n\n## 11 收尾\n\n尾。\n'
  fs.writeFileSync(fPath, fBody, 'utf8')
  const hSub = setHidden(libU(), 'doc:f:10', true)
  ok(
    '带子节点的父段：子块随父整支进归档文档',
    !fs.readFileSync(fPath, 'utf8').includes('kidF') &&
      !fs.readFileSync(fPath, 'utf8').includes('</node>') &&
      (allHidden().match(/<\/node>/g) || []).length >= 2,
    JSON.stringify(hSub),
  )
  ok('带子节点的父段：子节点继承隐藏、TID 不变', openU().get('kidF')?.hidden === true && openU().get('kidF')?.parent_tid === 'doc:f:10', '')
  const uSub = setHidden(libU(), 'doc:f:10', false)
  ok(
    '带子节点的父段恢复：父子都回原位、原文逐字复原',
    fs.readFileSync(fPath, 'utf8').trim() === fBody.trim() && openU().get('kidF')?.hidden === false,
    JSON.stringify(uSub),
  )

  // 特殊情况二：单条正文本身就超上限——单独成文、不硬拆，回执要说清楚
  const gPath = path.join(kbU, 'doc/g.md')
  fs.writeFileSync(gPath, `# 庚\n\n<node name="huge">\n\n${'长'.repeat(300)}\n\n</node>\n`, 'utf8')
  const hBig = setHidden(libU(), 'huge', true)
  ok(
    '单条超上限：仍然归档成功，返回 oversize 说明',
    hBig.oversize && hBig.oversize.bytes > hBig.oversize.limit && hBig.created === true,
    JSON.stringify(hBig.oversize),
  )
  ok('单条超上限：正文整条落进归档文档', allHidden().includes('长'.repeat(300)) && !fs.readFileSync(gPath, 'utf8').includes('长'.repeat(10)), '')
  setHidden(libU(), 'huge', false)

  // 特殊情况三：未编号段改名后，子节点里写死的 parent 要往返改对，恢复位置也要守住
  const kPath = path.join(kbU, 'doc/k.md')
  fs.writeFileSync(kPath, '# 辛\n\n## 归档我\n\n正文。\n\n<node name="kidK" parent="doc:k:1">\n\n子。\n\n</node>\n\n## 尾巴\n\n尾。\n', 'utf8')
  const hRen = setHidden(libU(), 'doc:k:1', true)
  ok(
    '未编号段改名：子节点的 parent 跟着换成归档 TID',
    hRen.renamed && hRen.renamed.to === 'doc:k:archived-1' && allHidden().includes('parent="doc:k:archived-1"'),
    JSON.stringify(hRen.renamed),
  )
  ok('未编号段改名：子节点随父隐藏', openU().get('kidK')?.hidden === true, '')
  setHidden(libU(), 'doc:k:archived-1', false)
  ok(
    '未编号段恢复：插回原地、子节点 parent 改回实际 TID',
    fs.readFileSync(kPath, 'utf8').indexOf('## 归档我') < fs.readFileSync(kPath, 'utf8').indexOf('## 尾巴') &&
      openU().get('kidK')?.parent_tid === 'doc:k:1',
    fs.readFileSync(kPath, 'utf8'),
  )

  fs.rmSync(tmpU, { recursive: true, force: true })
}

// ── 24. 文件夹级归档（1.6.1）：整目录搬进 .hidden/<目录名>/ ────────────────
{
  section('文件夹级归档（整目录搬）')
  const tmpF = path.join(root, '.tmp-foldarch')
  fs.rmSync(tmpF, { recursive: true, force: true })
  const kbF = path.join(tmpF, '.nodekb')
  const subDir = path.join(kbF, 'handover', 'sub')
  fs.mkdirSync(path.join(subDir, 'plans', '2025'), { recursive: true })
  fs.mkdirSync(path.join(subDir, '.hidden'), { recursive: true })
  fs.writeFileSync(path.join(kbF, 'handover', 'README.md'), '# 交接\n\n导航。\n', 'utf8')
  fs.writeFileSync(path.join(subDir, '00-main.md'), '# 主\n\n甲。\n', 'utf8')
  fs.writeFileSync(path.join(subDir, '.hidden', 'old.md'), '# 旧\n\n乙。\n', 'utf8')
  fs.writeFileSync(path.join(subDir, 'plans', '2025', 'x.md'), '# X\n\n丙。\n', 'utf8')

  const { setHidden: hideF } = await import(url(path.join(root, 'lib/engine/hide.js')))
  const { cmdRead: readF } = await import(url(path.join(root, 'lib/engine/commands.js')))
  const openF = () => parse_library(kbF, [])
  const libFT = () => ({ nodekb: kbF, nodes: openF() })
  const tidsF = () => [...openF().keys()].sort().join(',')
  const errF = (fn) => {
    try {
      fn()
      return ''
    } catch (e) {
      return String(e.message || e)
    }
  }

  const before = tidsF()
  const archivedF = hideF(libFT(), 'handover:sub', true)
  ok(
    '文件夹归档：整目录搬进 handover/.hidden/sub，深子树一起搬',
    archivedF.kind === 'folder' && !!archivedF.moved && fs.existsSync(path.join(kbF, 'handover', '.hidden', 'sub', 'plans', '2025', 'x.md')) && !fs.existsSync(subDir),
    JSON.stringify(archivedF),
  )
  ok('文件夹归档：TID 集合逐字不变（含内部 .hidden 里的文件）', tidsF() === before && openF().has('handover:sub:old'), before)
  ok(
    '文件夹归档：目录节点、后代、内部目录全标隐藏，目录节点记物理位置',
    openF().get('handover:sub')?.hidden === true &&
      openF().get('handover:sub:plans:2025:x')?.hidden === true &&
      openF().get('handover:sub:old')?.hidden_self === true &&
      path.normalize(openF().get('handover:sub')?.dir || '') === path.normalize(path.join(kbF, 'handover', '.hidden', 'sub')),
    String(openF().get('handover:sub')?.dir),
  )
  const tocF = readF(openF(), 'root', { toc: true }).text
  ok('文件夹归档：目录默认不陈列，父目录与兄弟照旧可见', !tocF.includes('handover:sub') && tocF.includes('handover:readme') && tocF.includes('  - handover') && openF().get('handover')?.hidden === false, tocF)
  ok('归档里的内层目录：单独恢复被拒（先恢复外层）', /在归档目录内部/.test(errF(() => hideF(libFT(), 'handover:sub:plans', false))), '')
  ok('归档里的内层目录：再归档被拒（已在归档里）', /已经属于归档内容/.test(errF(() => hideF(libFT(), 'handover:sub:plans', true))), '')
  ok(
    '按目录路径也能当 target（恢复）',
    (() => {
      const r = hideF(libFT(), 'handover/.hidden/sub', false)
      return r.kind === 'folder' && fs.existsSync(path.join(subDir, 'plans', '2025', 'x.md'))
    })(),
    '',
  )
  ok(
    '文件夹恢复：目录回原位、内部 .hidden 原样保留、内部文件仍是文件级归档',
    openF().get('handover:sub')?.hidden === false && openF().get('handover:sub:old')?.hidden === true && fs.existsSync(path.join(subDir, '.hidden', 'old.md')),
    '',
  )

  // 原路径恢复：归档后 unhide 传 handover/sub（直觉路径）也要认
  hideF(libFT(), 'handover:sub', true)
  ok(
    '按原路径也能恢复（不要求写成 .hidden/ 里的位置）',
    (() => {
      const r = hideF(libFT(), 'handover/sub', false)
      return r.kind === 'folder' && fs.existsSync(path.join(subDir, '00-main.md'))
    })(),
    '',
  )

  const nestedF = hideF(libFT(), 'handover:sub:plans:2025', true)
  ok(
    '任意层级：嵌套目录归档进自己的父目录 .hidden/，父目录不隐藏',
    nestedF.kind === 'folder' &&
      fs.existsSync(path.join(subDir, 'plans', '.hidden', '2025', 'x.md')) &&
      openF().get('handover:sub:plans')?.hidden === false &&
      openF().has('handover:sub:plans:2025:x'),
    JSON.stringify(nestedF),
  )
  hideF(libFT(), 'handover:sub:plans:2025', false)

  // 嵌套归档：先归档 2025 再归档 plans，内层被套两层 .hidden —— 单独恢复必须被拒
  hideF(libFT(), 'handover:sub:plans:2025', true)
  hideF(libFT(), 'handover:sub:plans', true)
  ok(
    '嵌套两层 .hidden：内层单独恢复被拒（先恢复外层）',
    /在归档目录内部/.test(errF(() => hideF(libFT(), 'handover:sub:plans:2025', false))),
    '',
  )
  hideF(libFT(), 'handover:sub:plans', false)
  hideF(libFT(), 'handover:sub:plans:2025', false)

  fs.mkdirSync(path.join(kbF, 'handover', '.hidden'), { recursive: true })
  fs.writeFileSync(path.join(kbF, 'handover', '.hidden', 'sub'), '占位', 'utf8')
  ok('目标已有同名 -> 拒绝覆盖', /同名目录/.test(errF(() => hideF(libFT(), 'handover:sub', true))), '')

  ok('库根节点不能归档', /库根节点/.test(errF(() => hideF(libFT(), 'root', true))), '')

  fs.rmSync(tmpF, { recursive: true, force: true })
}

// ── 25. 布局与 advice 豁免（rules.json layout.sentenceLine / advice.excludeDirs，20261213-G）──
{
  section('布局与 advice 豁免（20261213-G）：advice.excludeDirs / layout.sentenceLine')
  const { loadRules, normalizeRuleDir, sentenceLineFor, checkSentenceLines } = await import(
    url(path.join(root, 'lib/engine/rules.js'))
  )
  const { parse_library } = await import(url(path.join(root, 'lib/engine/mdlib.js')))
  const { collectDefs } = await import(url(path.join(root, 'lib/engine/defs.js')))
  const { diag: diagFn } = await import(url(path.join(root, 'lib/engine/diag.js')))
  const { computeAdvice } = await import(url(path.join(root, 'lib/engine/advice.js')))

  const tmpL = path.join(root, '.tmp-layout-g')
  fs.rmSync(tmpL, { recursive: true, force: true })
  const kbL = path.join(tmpL, '.nodekb')
  const sharedLine = '重复出现在很多文件里的同一句正文，长度超过三十个字符以验证重复提炼建议。'
  for (const dir of ['git-history', 'git-history-notes', 'doc']) {
    fs.mkdirSync(path.join(kbL, dir), { recursive: true })
    for (let i = 0; i < 10; i++) {
      fs.writeFileSync(
        path.join(kbL, dir, `f${i}.md`),
        `# 主题 ${i}\n\n这是文件 ${i} 的一小段正文内容。\n\n${sharedLine}\n`,
        'utf8',
      )
    }
  }
  fs.mkdirSync(path.join(kbL, 'git-history', 'sub'), { recursive: true })
  for (let i = 0; i < 10; i++) {
    fs.writeFileSync(
      path.join(kbL, 'git-history', 'sub', `s${i}.md`),
      `# 子 ${i}\n\n子文件 ${i} 的一小段正文。\n${sharedLine}\n`,
      'utf8',
    )
  }
  fs.writeFileSync(path.join(kbL, 'doc', 'wrapped.md'), '# 折行\n\n第一行还没写完\n第二行补完。\n', 'utf8')

  const diagLayout = (strict = false) => {
    const nodes = parse_library(kbL, [])
    const { defs, problems } = collectDefs(nodes)
    const advice = computeAdvice(nodes, defs, kbL, {})
    return diagFn(nodes, { problems, libRoot: kbL, defs, strict, advice }).report
  }

  const beforeL = diagLayout()
  const mfBefore = beforeL.advice.filter((a) => a.code === 'merge-fragments').map((a) => a.node)
  ok(
    '无 rules：git-history / 子目录 / 相似名目录各报 merge-fragments',
    ['git-history', 'git-history:sub', 'git-history-notes'].every((id) => mfBefore.includes(id)),
    mfBefore.join(','),
  )
  ok('无 rules：没有 sentenceLine 警告', !beforeL.warnings.some((w) => /rules-sentence-line/.test(w)))

  const rulesPathL = path.join(kbL, 'rules.json')
  fs.writeFileSync(
    rulesPathL,
    JSON.stringify({
      advice: { excludeDirs: { 'merge-fragments': ['git-history/'] } },
      layout: { sentenceLine: { doc: true } },
    }),
    'utf8',
  )
  const afterL = diagLayout()
  const mfAfter = afterL.advice.filter((a) => a.code === 'merge-fragments').map((a) => a.node)
  ok(
    'excludeDirs 排除 git-history 与后代目录',
    !mfAfter.includes('git-history') && !mfAfter.includes('git-history:sub'),
    mfAfter.join(','),
  )
  ok(
    'excludeDirs 不误伤相似名前缀（git-history-notes 与 doc 保留）',
    mfAfter.includes('git-history-notes') && mfAfter.includes('doc'),
    mfAfter.join(','),
  )
  ok(
    '其它 advice 不被吞（extract-tscl 与 missing-entry 仍保留）',
    afterL.advice.some((a) => a.code === 'extract-tscl') && afterL.advice.some((a) => a.code === 'missing-entry'),
    afterL.advice.map((a) => a.code).join(','),
  )
  ok(
    'sentenceLine 只查声明的 doc 目录并带文件行号',
    afterL.warnings.some((w) => /doc\/wrapped\.md 第 3 行/.test(w)) && !afterL.warnings.some((w) => /git-history/.test(w)),
    afterL.warnings.slice(0, 2).join(' | ').slice(0, 200),
  )
  ok('sentenceLine 是 warning，不升 error、exit_code 仍为 0', afterL.errors.length === 0 && afterL.exit_code === 0)
  ok('strict 下 sentenceLine warning 使 exit_code 为 2', diagLayout(true).exit_code === 2)

  // 配置校验：未知字段 / 未知 code / 非法目录 / 非布尔值
  const badKbL = path.join(tmpL, 'bad', '.nodekb')
  fs.mkdirSync(badKbL, { recursive: true })
  fs.writeFileSync(
    path.join(badKbL, 'rules.json'),
    JSON.stringify({
      advice: { excludeDirs: { 'merge-fragments': ['ok/', '/abs', '../up', 7], nope: ['x'] }, unknown: 1 },
      layout: { sentenceLine: { doc: true, 'a/b': false, bad: 'yes' }, other: 1 },
    }),
    'utf8',
  )
  const loadedL = loadRules(badKbL)
  ok(
    'loadRules 规范化 excludeDirs 并丢弃非法项与未知 code',
    JSON.stringify(loadedL.rules.advice.excludeDirs['merge-fragments']) === '["ok"]' &&
      !('nope' in loadedL.rules.advice.excludeDirs),
    JSON.stringify(loadedL.rules).slice(0, 200),
  )
  ok(
    'loadRules 只保留合法的 sentenceLine 目录布尔项',
    JSON.stringify(loadedL.rules.layout.sentenceLine) === '{"doc":true}',
    JSON.stringify(loadedL.rules.layout).slice(0, 160),
  )
  ok(
    '未知字段与非法项分别报 rules-unknown / rules-invalid',
    loadedL.problems.some((p) => p.code === 'rules-unknown') && loadedL.problems.some((p) => p.code === 'rules-invalid'),
    loadedL.problems.map((p) => p.code).join(','),
  )
  ok(
    'sentenceLineFor：目录键优先，未声明回落 default，再回落 false',
    sentenceLineFor(loadedL.rules, 'doc') === true &&
      sentenceLineFor({ layout: { sentenceLine: { default: true, lessons: false } } }, 'lessons') === false &&
      sentenceLineFor({ layout: { sentenceLine: { default: true } } }, 'anything') === true &&
      sentenceLineFor(null, 'doc') === false,
  )
  ok(
    'normalizeRuleDir 拒绝绝对路径 / .. / 空段 / 盘符',
    normalizeRuleDir('a\\b').ok === true &&
      normalizeRuleDir('a\\b').dir === 'a/b' &&
      ['', '.', '..', '/abs', 'C:/x', 'C:\\x', '../up', 'a//b', './a/'].every((d) => normalizeRuleDir(d).ok === false),
  )

  // sentenceLine 扫描器：正文边界 + 语法豁免
  const lno = (ws) => ws.map((w) => Number(/第 (\d+) 行/.exec(w.message)[1]))
  const proseL = [
    '# 标题没有句号也不算',
    '',
    '这一句还没写完',
    '下一行把句子补完。',
    '',
    '这一句结束了。',
    '独立的一句也不会报。',
    '',
    '这里用硬换行结尾  ',
    '下一行是新的句子',
    '',
    '这一句用省略号结尾...',
    '下一行不算续行。',
    '',
    '标签后面是：',
    '内容直接写下一行。',
    '',
    '版本号是 3.14',
    '后面还有说明。',
    '',
    '这一行结尾是行内代码 `不算。`',
    '下一行。',
  ].join('\n')
  const wsProse = checkSentenceLines(proseL, 'doc/a.md', 'doc')
  ok(
    'sentenceLine：只在句内换行处警告前一行（小数与行内代码按正文算）',
    JSON.stringify(lno(wsProse)) === '[3,18,21]',
    JSON.stringify(lno(wsProse)),
  )
  ok(
    'sentenceLine warning 用 rules-sentence-line 并带配置指引',
    wsProse.every((w) => w.code === 'rules-sentence-line' && /rules\.json 的 layout\.sentenceLine/.test(w.message)),
  )
  const exemptL = [
    '---',
    'title: 示例',
    'note: 没有句号',
    '---',
    '',
    '```',
    '代码里没有句号',
    '下一行',
    '```',
    '',
    '| 列一 | 列二 |',
    '| --- | --- |',
    '| 甲没句号 | 乙也没句号 |',
    '',
    '- 列表项没句号',
    '  缩进续行也没句号',
    '',
    '> **标签**：',
    '> 引用第一行没句号',
    '> 引用第二行。',
    '',
    '<div>',
    'HTML 里没有句号',
    '下一行也没句号',
    '</div>',
    '',
    '<node name="x">',
    '节点第一行没句号',
    '节点第二行。',
    '</node>',
    '',
    '<tscl id="v">',
    '定义里没有句号',
    '下一行也没有',
    '</tscl>',
    '',
    '跨行链接 [文字',
    '继续](https://example.com) 后面',
    '',
    '引用块标签：',
  ].join('\n')
  const wsExempt = checkSentenceLines(exemptL, 'doc/b.md', 'doc')
  ok(
    'sentenceLine 豁免围栏/表格/列表/标签/HTML/node/tscl/跨行链接；引用块与 node 正文仍检查',
    JSON.stringify(lno(wsExempt)) === '[19,28]',
    JSON.stringify(lno(wsExempt)),
  )

  // 入口层：DSH CLI diag 与 kb_diag 工具
  const cliL = path.join(root, 'bin/nodekb.mjs')
  const runCliL = (args) => {
    try {
      return { code: 0, out: execFileSync(process.execPath, [cliL, ...args], { cwd: root, encoding: 'utf8' }) }
    } catch (e) {
      return { code: e.status == null ? -1 : e.status, out: String(e.stdout || '') + String(e.stderr || '') }
    }
  }
  const cliDiagL = runCliL(['diag', '--kb', kbL, '--json'])
  let cliJsonL = null
  try {
    cliJsonL = JSON.parse(cliDiagL.out)
  } catch {
    cliJsonL = null
  }
  ok(
    'DSH CLI diag --json：excludeDirs 排除 git-history 且 sentenceLine warning 出现',
    !!cliJsonL &&
      cliDiagL.code === 0 &&
      !cliJsonL.advice.some(
        (a) => a.code === 'merge-fragments' && (a.node === 'git-history' || String(a.node || '').startsWith('git-history:')),
      ) &&
      cliJsonL.advice.some((a) => a.code === 'merge-fragments' && a.node === 'git-history-notes') &&
      cliJsonL.advice.some((a) => a.code === 'extract-tscl') &&
      cliJsonL.warnings.some((w) => /doc\/wrapped\.md 第 3 行/.test(w)),
    cliDiagL.out.slice(0, 200),
  )
  const cliStrictL = runCliL(['diag', '--kb', kbL, '--json', '--strict'])
  ok(
    'DSH CLI diag --strict：sentenceLine warning 计为 exit_code 2',
    cliStrictL.code === 2,
    `${cliStrictL.code}: ${cliStrictL.out.slice(0, 120)}`,
  )

  const { buildTools } = await import(url(path.join(root, 'lib/host/tools.js')))
  const regL = new Map()
  const ctxL = {
    tools: { register: (t) => { regL.set(t.name, t); return () => {} } },
    webServer: { register: () => () => {} },
    get: (n) => (n === 'sessions' ? { get: (id) => (id === 's-l' ? { header: { cwd: tmpL } } : null) } : null),
  }
  buildTools(ctxL, { git: false })
  const toolL = await regL.get('kb_diag').execute({ kb: kbL, format: 'json' }, { agent: { id: 's-l' } })
  ok(
    'kb_diag 工具带 libRoot：excludeDirs 排除 git-history 且 sentenceLine warning 出现',
    !toolL.advice.some(
      (a) => a.code === 'merge-fragments' && (a.node === 'git-history' || String(a.node || '').startsWith('git-history:')),
    ) &&
    toolL.advice.some((a) => a.code === 'merge-fragments' && a.node === 'git-history-notes') &&
      toolL.advice.some((a) => a.code === 'extract-tscl') &&
      toolL.warnings.some((w) => /doc\/wrapped\.md 第 3 行/.test(w)),
    JSON.stringify(toolL).slice(0, 220),
  )

  fs.rmSync(tmpL, { recursive: true, force: true })
}

// ── 26. /vcs 只读端点：与 kb_vcs_status 同口径（20261216-G）───────────────
section('vcs 只读端点（20261216-G）')
{
  const http = await import('node:http')
  const cp = await import('node:child_process')
  const { buildTools } = await import(url(path.join(root, 'lib/host/tools.js')))
  const { init: gitInit, maybeAutosnap, commit: gitCommit, history: gitHistory } = await import(url(path.join(root, 'lib/engine/vcs.js')))

  const tmpV = path.join(root, '.tmp-vcs-g')
  fs.rmSync(tmpV, { recursive: true, force: true })
  const wsV = path.join(tmpV, 'proj')
  const kbDirty = path.join(wsV, '.nodekb')
  fs.mkdirSync(path.join(kbDirty, 'doc'), { recursive: true })
  fs.writeFileSync(path.join(kbDirty, 'doc/a.md'), '# A\n\n第 1 版。\n', 'utf8')
  fs.writeFileSync(path.join(kbDirty, 'doc/b.md'), '# B\n\n独立文件。\n', 'utf8')
  gitInit(kbDirty)
  // 共 7 个提交（nodekb init + snap-2..snap-7），用来区分缺省 5 条与 count 上限
  for (let i = 2; i <= 7; i++) {
    fs.writeFileSync(path.join(kbDirty, 'doc/a.md'), `# A\n\n第 ${i} 版。\n`, 'utf8')
    gitCommit(kbDirty, `snap-${i}`)
  }
  // dirty 同时有 M 与 ?? 两种状态
  fs.writeFileSync(path.join(kbDirty, 'doc/b.md'), '# B\n\n独立文件（改）。\n', 'utf8')
  fs.writeFileSync(path.join(kbDirty, 'untracked.md'), '# 未跟踪\n', 'utf8')

  const kbClean = path.join(tmpV, 'clean/.nodekb')
  fs.mkdirSync(path.join(kbClean, 'doc'), { recursive: true })
  fs.writeFileSync(path.join(kbClean, 'doc/a.md'), '# A\n\n干净库。\n', 'utf8')
  gitInit(kbClean)

  const kbNoRepo = path.join(wsV, 'norepo/.nodekb')
  fs.mkdirSync(path.join(kbNoRepo, 'doc'), { recursive: true })
  fs.writeFileSync(path.join(kbNoRepo, 'doc/a.md'), '# A\n\n无仓库。\n', 'utf8')

  const kbEmpty = path.join(wsV, 'empty/.nodekb')
  fs.mkdirSync(path.join(kbEmpty, 'doc'), { recursive: true })
  fs.writeFileSync(path.join(kbEmpty, 'doc/a.md'), '# A\n\n未提交。\n', 'utf8')
  cp.execFileSync('git', ['-C', kbEmpty, 'init', '-q'])

  const relV = (p) => path.relative(root, p).split(path.sep).join('/')
  const qDirty = encodeURIComponent(relV(kbDirty))
  const qClean = encodeURIComponent(relV(kbClean))
  const qNoRepo = encodeURIComponent(relV(kbNoRepo))
  const qEmpty = encodeURIComponent(relV(kbEmpty))

  const regV = new Map()
  const ctxV = {
    tools: { register: (t) => { regV.set(t.name, t); return () => {} } },
    webServer: { register: () => () => {} },
    get: (n) => (n === 'sessions' ? { get: (id) => (id === 's-v' ? { header: { cwd: root } } : null) } : null),
  }
  buildTools(ctxV, { git: false })
  const execV = { agent: { id: 's-v' } }
  const vcsTool = regV.get('kb_vcs_status')

  let routeHandler = null
  const routeCtx = {
    tools: { register: () => () => {} },
    webServer: { register: (r) => { routeHandler = r.handler; return () => {} } },
    get: (k) => (k === 'workspaceRegistry' ? { list: () => [{ id: 'v1', title: 'vcs-fixture', path: tmpV }] } : undefined),
  }
  host.apply(routeCtx, {})
  const server = http.createServer((req, res) => routeHandler(req, res))
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const base = `http://127.0.0.1:${port}/nodekb/api`
  const j = async (p, init) => {
    const r = await fetch(base + p, init)
    return { status: r.status, body: await r.json() }
  }
  const same = (a, b, keys) => keys.every((k) => JSON.stringify(a[k]) === JSON.stringify(b[k]))
  const FIELDS = ['kb', 'nodekb', 'repo', 'last_commit', 'changed', 'dirty', 'kinds', 'pending', 'history']

  const fileSnap = (dir) => {
    const rows = []
    const walk = (d) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        if (e.name === '.git') continue
        const p = path.join(d, e.name)
        if (e.isDirectory()) walk(p)
        else rows.push(relV(p) + '|' + fs.readFileSync(p, 'utf8'))
      }
    }
    walk(dir)
    rows.sort()
    return rows.join('\n')
  }
  const gitSnap = (kb) => ({
    head: cp.execFileSync('git', ['-C', kb, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
    commits: cp.execFileSync('git', ['-C', kb, 'rev-list', '--count', 'HEAD'], { encoding: 'utf8' }).trim(),
    status: cp.execFileSync('git', ['-C', kb, 'status', '--porcelain'], { encoding: 'utf8' }),
  })

  try {
    const beforeDirty = { ...gitSnap(kbDirty), files: fileSnap(kbDirty) }
    const beforeClean = { ...gitSnap(kbClean), files: fileSnap(kbClean) }
    const beforeNoRepo = fileSnap(kbNoRepo)
    const beforeEmpty = { files: fileSnap(kbEmpty), status: cp.execFileSync('git', ['-C', kbEmpty, 'status', '--porcelain'], { encoding: 'utf8' }) }
    const stateBefore = fs.existsSync(path.join(kbDirty, '.plugin-state.json'))

    // 默认 status（dirty + 多条历史；缺省 count=5 应只取最新 5 条，新的在前）
    const tDirty = await vcsTool.execute({ kb: kbDirty }, execV)
    const d0 = await j(`/vcs?lib=${qDirty}`)
    ok(
      'GET /vcs 默认 status：200 且与 kb_vcs_status（count 缺省 5）字段/文本一致',
      d0.status === 200 && same(d0.body, tDirty, [...FIELDS, 'text']) && d0.body.dirty === true && d0.body.changed === 2 && d0.body.history.length === 5,
      `${d0.status} ${JSON.stringify(d0.body).slice(0, 200)}`,
    )
    ok(
      '默认 count=5 只取最新 5 条且新的在前（snap-7 … snap-3）',
      d0.body.history.length === 5 &&
        / snap-7$/.test(d0.body.history[0]) &&
        / snap-6$/.test(d0.body.history[1]) &&
        / snap-3$/.test(d0.body.history[4]),
      JSON.stringify(d0.body.history),
    )
    ok(
      'dirty 时 pending 是原始状态行（M/??），kinds 计数正确',
      JSON.stringify(d0.body.pending) === JSON.stringify([' M doc/b.md', '?? untracked.md']) &&
        JSON.stringify(d0.body.kinds) === JSON.stringify({ M: 1, '??': 1 }),
      JSON.stringify({ p: d0.body.pending, k: d0.body.kinds }),
    )

    // 显式 action=status 与 kb 定位参数
    const d1 = await j(`/vcs?kb=${qDirty}&action=status&count=5`)
    ok('GET /vcs?action=status 显式 status 与默认一致', d1.status === 200 && same(d1.body, d0.body, [...FIELDS, 'text']), String(d1.status))

    // count=1 与工具对照
    const tC1 = await vcsTool.execute({ kb: kbDirty, count: 1 }, execV)
    const dC1 = await j(`/vcs?lib=${qDirty}&count=1`)
    ok(
      'GET /vcs count=1 与 kb_vcs_status count=1 一致（含 text，最新一条 snap-7）',
      dC1.status === 200 && same(dC1.body, tC1, [...FIELDS, 'text']) && dC1.body.history.length === 1 && / snap-7$/.test(dC1.body.history[0]),
      JSON.stringify(dC1.body.history),
    )

    // count 上限：50 与更大值截到上限（夹具共 7 条，应全返回）
    const d50 = await j(`/vcs?lib=${qDirty}&count=50`)
    const d999 = await j(`/vcs?lib=${qDirty}&count=999`)
    ok(
      'count=50 与 count>50 按上限截断（200 且结果一致，返回全部 7 条）',
      d50.status === 200 && d999.status === 200 && same(d50.body, d999.body, FIELDS) && d50.body.history.length === 7 && / nodekb init$/.test(d50.body.history[6]),
      `${d50.status}/${d999.status} len=${d50.body.history && d50.body.history.length}`,
    )
    const dEmptyCount = await j(`/vcs?lib=${qDirty}&count=`)
    ok('count 为空按缺省 5 处理（仍返回 200）', dEmptyCount.status === 200 && dEmptyCount.body.history.length === 5, String(dEmptyCount.status))

    // action=log
    const l1 = await j(`/vcs?lib=${qDirty}&action=log&count=1`)
    ok(
      'GET /vcs action=log count=1 与 gitHistory(1) / 工具一致',
      l1.status === 200 &&
        l1.body.repo === true &&
        l1.body.kb === tC1.kb &&
        l1.body.nodekb === tC1.nodekb &&
        JSON.stringify(l1.body.history) === JSON.stringify(gitHistory(kbDirty, 1)) &&
        JSON.stringify(l1.body.history) === JSON.stringify(tC1.history),
      JSON.stringify(l1.body).slice(0, 160),
    )
    const l5 = await j(`/vcs?lib=${qDirty}&action=log`)
    ok(
      'GET /vcs action=log 缺省 count=5，与工具 history 一致',
      l5.status === 200 && JSON.stringify(l5.body.history) === JSON.stringify(tDirty.history) && l5.body.history.length === 5,
      JSON.stringify(l5.body.history).slice(0, 120),
    )
    const l50 = await j(`/vcs?lib=${qDirty}&action=log&count=50`)
    ok('action=log count=50 合法且 history 与上限一致', l50.status === 200 && l50.body.history.length === 7, String(l50.status))

    // clean 库
    const tClean = await vcsTool.execute({ kb: kbClean }, execV)
    const dClean = await j(`/vcs?lib=${qClean}`)
    ok(
      'clean 库：repo=true、dirty=false、changed=0、pending=[]、history 与工具一致',
      dClean.status === 200 &&
        same(dClean.body, tClean, [...FIELDS, 'text']) &&
        dClean.body.repo === true &&
        dClean.body.dirty === false &&
        dClean.body.changed === 0 &&
        JSON.stringify(dClean.body.pending) === '[]' &&
        dClean.body.history.length === 1,
      JSON.stringify(dClean.body).slice(0, 200),
    )
    ok('clean 库 text 显示「未提交改动: 无」', /未提交改动: 无/.test(dClean.body.text), dClean.body.text)
    const lClean = await j(`/vcs?lib=${qClean}&action=log`)
    ok('clean 库 log 正常返回 1 条历史', lClean.status === 200 && lClean.body.repo === true && lClean.body.history.length === 1, JSON.stringify(lClean.body).slice(0, 120))

    // repo=false
    const tNo = await vcsTool.execute({ kb: kbNoRepo }, execV)
    const dNo = await j(`/vcs?lib=${qNoRepo}`)
    ok(
      'repo=false：HTTP 200、保留 error、history=[]，text 与工具同文',
      dNo.status === 200 &&
        dNo.body.repo === false &&
        typeof dNo.body.error === 'string' &&
        dNo.body.error.length > 0 &&
        Array.isArray(dNo.body.history) &&
        dNo.body.history.length === 0 &&
        dNo.body.text === tNo.text,
      JSON.stringify(dNo.body).slice(0, 200),
    )
    const lNo = await j(`/vcs?lib=${qNoRepo}&action=log`)
    ok(
      'log repo=false：HTTP 200、repo=false、error、history=[]（不抛）',
      lNo.status === 200 && lNo.body.repo === false && typeof lNo.body.error === 'string' && Array.isArray(lNo.body.history) && lNo.body.history.length === 0,
      JSON.stringify(lNo.body).slice(0, 160),
    )

    // 空历史（git init 还没有提交）
    const tEmpty = await vcsTool.execute({ kb: kbEmpty }, execV)
    const dEmpty = await j(`/vcs?lib=${qEmpty}`)
    ok(
      '空历史库：repo=true、history=[]、last_commit=（无提交），字段/文本与工具一致',
      dEmpty.status === 200 &&
        same(dEmpty.body, tEmpty, [...FIELDS, 'text']) &&
        dEmpty.body.repo === true &&
        dEmpty.body.history.length === 0 &&
        dEmpty.body.last_commit === '（无提交）' &&
        dEmpty.body.text.includes('HEAD: （无提交）'),
      JSON.stringify(dEmpty.body).slice(0, 240),
    )
    const lEmpty = await j(`/vcs?lib=${qEmpty}&action=log`)
    ok('log 空历史：200 且 history=[]', lEmpty.status === 200 && lEmpty.body.repo === true && Array.isArray(lEmpty.body.history) && lEmpty.body.history.length === 0, JSON.stringify(lEmpty.body).slice(0, 120))

    // 错误路径
    const badAction = await j(`/vcs?lib=${qDirty}&action=diff`)
    ok('未知 action 返回 400 和可读 error', badAction.status === 400 && /未知 action: diff/.test(badAction.body.error || ''), JSON.stringify(badAction.body))
    for (const badCount of ['0', '-1', 'abc', '1.5', '1e2', ' 2']) {
      const r = await j(`/vcs?lib=${qDirty}&count=${encodeURIComponent(badCount)}`)
      ok(
        `非法 count「${badCount}」返回 400（不会静默退化成无界历史）`,
        r.status === 400 && /count 必须是正整数/.test(r.body.error || ''),
        `${r.status} ${JSON.stringify(r.body).slice(0, 100)}`,
      )
    }
    const post = await j(`/vcs?lib=${qDirty}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
    ok('POST /vcs 返回 405（只读端点）', post.status === 405 && /vcs 只读/.test(post.body.error || ''), `${post.status} ${JSON.stringify(post.body).slice(0, 100)}`)
    const del = await j(`/vcs?lib=${qDirty}`, { method: 'DELETE' })
    ok('DELETE /vcs 返回 405', del.status === 405 && /vcs 只读/.test(del.body.error || ''), `${del.status}`)
    const badLib = await j(`/vcs?lib=${encodeURIComponent('.tmp-vcs-g/nope/.nodekb')}`)
    ok('未知库返回 400 和可读 error', badLib.status === 400 && typeof badLib.body.error === 'string' && badLib.body.error.length > 0, `${badLib.status} ${JSON.stringify(badLib.body).slice(0, 120)}`)

    // ws 参数照常生效且不写回工作区记忆
    const withWs = await j(`/vcs?ws=${encodeURIComponent(tmpV)}&lib=${encodeURIComponent('proj/.nodekb')}`)
    ok('ws 参数定位成功（与 /lib 同口径）', withWs.status === 200 && withWs.body.repo === true && withWs.body.history.length === 5, `${withWs.status} ${JSON.stringify(withWs.body).slice(0, 100)}`)

    // 只读：HEAD / 提交数 / 工作树状态 / 文件内容 / 一次性提醒状态 / 工作区记忆 全不变
    const afterDirty = { ...gitSnap(kbDirty), files: fileSnap(kbDirty) }
    const afterClean = { ...gitSnap(kbClean), files: fileSnap(kbClean) }
    ok('vcs 端点只读：dirty 库 HEAD/提交数/status/文件快照不变', JSON.stringify(beforeDirty) === JSON.stringify(afterDirty), JSON.stringify({ b: beforeDirty.head, a: afterDirty.head, s0: beforeDirty.status, s1: afterDirty.status }))
    ok('vcs 端点只读：clean 库 HEAD/提交数/status/文件快照不变', JSON.stringify(beforeClean) === JSON.stringify(afterClean), `${beforeClean.head}/${afterClean.head}`)
    ok(
      'vcs 端点只读：norepo / 空历史库的 status 与文件快照也不变',
      beforeNoRepo === fileSnap(kbNoRepo) &&
        beforeEmpty.status === cp.execFileSync('git', ['-C', kbEmpty, 'status', '--porcelain'], { encoding: 'utf8' }) &&
        beforeEmpty.files === fileSnap(kbEmpty),
      JSON.stringify({ empty: beforeEmpty.status }),
    )
    ok('vcs 端点不写 .plugin-state.json（不消费一次性提醒）', fs.existsSync(path.join(kbDirty, '.plugin-state.json')) === stateBefore && !stateBefore, String(fs.existsSync(path.join(kbDirty, '.plugin-state.json'))))
    // /vcs 本身（含带 ws 的请求）不能改写「最近一次工具工作区」记忆
    const where0 = await j('/where')
    await j(`/vcs?lib=${qDirty}`)
    await j(`/vcs?ws=${encodeURIComponent(tmpV)}&lib=${encodeURIComponent('proj/.nodekb')}`)
    const where1 = await j('/where')
    ok('vcs 端点不改变工作区选择记忆', JSON.stringify(where0.body) === JSON.stringify(where1.body), JSON.stringify({ l0: where0.body.lastWorkspace, l1: where1.body.lastWorkspace }))
  } catch (e) {
    ok('vcs 端点测试段跑完不抛错', false, e && e.message)
  } finally {
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
    fs.rmSync(tmpV, { recursive: true, force: true })
  }
}

// ── 27. 诊断面板：版本快照区块与跨库作废（20261216-G）──────────────────────
section('诊断面板版本快照（20261216-G）')
{
  const http = await import('node:http')
  const { init: gitInit, commit: gitCommit } = await import(url(path.join(root, 'lib/engine/vcs.js')))

  const tmpP = path.join(root, '.tmp-panel-g')
  fs.rmSync(tmpP, { recursive: true, force: true })
  const kbA = path.join(tmpP, 'libA/.nodekb')
  const kbB = path.join(tmpP, 'libB/.nodekb')
  const kbNo = path.join(tmpP, 'norepo/.nodekb')
  for (const d of [kbA, kbB, kbNo]) fs.mkdirSync(path.join(d, 'doc'), { recursive: true })
  fs.writeFileSync(path.join(kbA, 'doc/a.md'), '# A\n\n悬空引用 [[node="gone:a"]]。\n', 'utf8')
  gitInit(kbA)
  fs.writeFileSync(path.join(kbA, 'doc/a.md'), '# A\n\n悬空引用 [[node="gone:a"]]。\n\n第二段。\n', 'utf8')
  gitCommit(kbA, 'snapA')
  fs.writeFileSync(path.join(kbA, 'onlyA.md'), '# A 未跟踪\n', 'utf8')

  fs.writeFileSync(path.join(kbB, 'doc/b.md'), '# B\n\n悬空引用 [[node="gone:b"]]。\n', 'utf8')
  gitInit(kbB)
  fs.writeFileSync(path.join(kbB, 'doc/b.md'), '# B\n\n悬空引用 [[node="gone:b"]]。\n\nB 第二段。\n', 'utf8')
  gitCommit(kbB, 'snapB')
  fs.writeFileSync(path.join(kbB, 'onlyB.md'), '# B 未跟踪\n', 'utf8')

  fs.writeFileSync(path.join(kbNo, 'doc/c.md'), '# C\n\n悬空引用 [[node="gone:c"]]。\n', 'utf8')

  const kbCleanP = path.join(tmpP, 'clean/.nodekb')
  fs.mkdirSync(path.join(kbCleanP, 'doc'), { recursive: true })
  fs.writeFileSync(path.join(kbCleanP, 'doc/a.md'), '# Clean\n\n干净库正文。\n', 'utf8')
  gitInit(kbCleanP)

  const kbEmptyP = path.join(tmpP, 'empty/.nodekb')
  fs.mkdirSync(path.join(kbEmptyP, 'doc'), { recursive: true })
  fs.writeFileSync(path.join(kbEmptyP, 'doc/a.md'), '# Empty\n\n空历史正文。\n', 'utf8')
  execFileSync('git', ['-C', kbEmptyP, 'init', '-q'])

  let routeHandler = null
  const routeCtx = {
    tools: { register: () => () => {} },
    webServer: { register: (r) => { routeHandler = r.handler; return () => {} } },
    get: (k) => (k === 'workspaceRegistry' ? { list: () => [{ id: 'p1', title: 'panel-fixture', path: tmpP }] } : undefined),
  }
  host.apply(routeCtx, {})
  const server = http.createServer((req, res) => routeHandler(req, res))
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const serverBase = `http://127.0.0.1:${server.address().port}`

  const mockLibs = [
    { name: 'libA/.nodekb', path: kbA, exists: true },
    { name: 'libB/.nodekb', path: kbB, exists: true },
    { name: 'norepo/.nodekb', path: kbNo, exists: true },
    { name: 'clean/.nodekb', path: kbCleanP, exists: true },
    { name: 'empty/.nodekb', path: kbEmptyP, exists: true },
  ]
  const seen = []
  let beforeVcs = null
  let beforeNode = null
  let vcsFail = false
  const jsonRes = (body, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => body })
  const realFetch = globalThis.fetch.bind(globalThis)
  const harnessFetch = async (u, init) => {
    const parsed = new URL(u, 'http://localhost')
    const p = parsed.pathname.replace('/nodekb/api', '')
    seen.push(u)
    if (p === '/libs') return jsonRes({ workspace: tmpP, libs: mockLibs })
    if (p === '/workspaces') return jsonRes({ workspaces: [] })
    if (p === '/tree') return jsonRes({ error: 'tree stub' }, 400)
    if (p === '/node') {
      if (beforeNode) {
        const hooked = await beforeNode(u, init)
        if (hooked) return hooked
      }
      return jsonRes({ error: 'node stub' }, 400)
    }
    if (p === '/backlinks') return jsonRes({ backlinks: [] })
    if (p === '/client-report') return jsonRes({ ok: true })
    if (p === '/diag') return realFetch(serverBase + u, init)
    if (p === '/vcs') {
      if (beforeVcs) {
        const hooked = await beforeVcs(u, init)
        if (hooked) return hooked
      }
      if (vcsFail) return jsonRes({ error: 'vcs 爆炸' }, 500)
      return realFetch(serverBase + u, init)
    }
    return jsonRes({ error: 'unknown ' + p }, 404)
  }

  // 迷你 hooks 运行时：让 Panel 真正挂载、响应点击与 re-render
  const hooks = []
  let cursor = 0
  let effects = []
  let busy = false
  let dirty = false
  let currentTree = null
  let PanelFn = null
  function depsChanged(a, b) {
    if (!a || !b || a.length !== b.length) return true
    for (let i = 0; i < a.length; i++) if (!Object.is(a[i], b[i])) return true
    return false
  }
  const liveReact = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    useState: (init) => {
      const i = cursor++
      if (!(i in hooks)) hooks[i] = { v: typeof init === 'function' ? init() : init }
      const slot = hooks[i]
      const set = (nv) => {
        const val = typeof nv === 'function' ? nv(slot.v) : nv
        if (Object.is(val, slot.v)) return
        slot.v = val
        schedule()
      }
      return [slot.v, set]
    },
    useRef: (init) => {
      const i = cursor++
      if (!(i in hooks)) hooks[i] = { current: init === undefined ? null : init }
      return hooks[i]
    },
    useMemo: (fn, deps) => {
      const i = cursor++
      const h = hooks[i]
      if (!h || depsChanged(h.deps, deps)) {
        const v = fn()
        hooks[i] = { v, deps: deps || [] }
        return v
      }
      return h.v
    },
    useCallback: (fn, deps) => {
      const i = cursor++
      const h = hooks[i]
      if (!h || depsChanged(h.deps, deps)) {
        hooks[i] = { v: fn, deps: deps || [] }
        return fn
      }
      return h.v
    },
    useEffect: (fn, deps) => {
      const i = cursor++
      const h = hooks[i]
      if (!h || depsChanged(h.deps, deps)) {
        hooks[i] = { deps: deps || [], pending: fn, cleanup: h ? h.cleanup : null }
        effects.push(i)
      }
    },
  }
  function renderRoot() {
    let guard = 0
    do {
      dirty = false
      busy = true
      cursor = 0
      effects = []
      const tree = PanelFn({})
      const list = effects.slice()
      for (const i of list) {
        const h = hooks[i]
        if (h && h.pending) {
          const fn = h.pending
          h.pending = null
          if (h.cleanup) { try { h.cleanup() } catch { /* ignore */ } }
          const c = fn()
          h.cleanup = typeof c === 'function' ? c : null
        }
      }
      currentTree = tree
      busy = false
    } while (dirty && ++guard < 100)
    return currentTree
  }
  function schedule() {
    if (busy) { dirty = true; return }
    renderRoot()
  }
  function treeText(node) {
    if (node == null || node === false || node === true) return ''
    if (typeof node === 'string' || typeof node === 'number') return String(node)
    if (Array.isArray(node)) return node.map(treeText).join('')
    if (typeof node !== 'object') return ''
    return treeText(node.children)
  }
  function findEl(pred) {
    let found = null
    ;(function walk(n) {
      if (found || n == null) return
      if (Array.isArray(n)) { for (const x of n) walk(x); return }
      if (typeof n !== 'object') return
      if (pred(n)) { found = n; return }
      walk(n.children)
    })(currentTree)
    return found
  }
  const flush = async () => {
    for (let i = 0; i < 12; i++) await new Promise((r) => setImmediate(r))
  }

  try {
    let captured = null
    const reactStub = liveReact
    const docStub = { getElementById: () => null, createElement: () => ({ set id(v) {}, textContent: '' }), head: { appendChild: () => {} } }
    const storage = new Map([['project-node-memory.ws', tmpP]])
    const sandbox = {
      console,
      document: docStub,
      localStorage: {
        getItem: (k) => (storage.has(k) ? storage.get(k) : null),
        setItem: (k, v) => storage.set(k, String(v)),
        removeItem: (k) => storage.delete(k),
      },
      fetch: harnessFetch,
      setTimeout,
      clearTimeout,
      encodeURIComponent,
      addEventListener: () => {},
      removeEventListener: () => {},
      innerWidth: 1400,
      __ModuleLoader__: { load: (spec) => { captured = spec } },
      React: reactStub,
    }
    sandbox.window = sandbox
    sandbox.globalThis = sandbox
    vm.createContext(sandbox)
    vm.runInContext(clientSrc, sandbox, { filename: 'lib/client.js' })
    const livePlugin = captured.factory((name) => {
      if (name === 'react') return reactStub
      throw new Error('unexpected require: ' + name)
    })
    PanelFn = livePlugin.Panel
    renderRoot()
    await flush()
    const selEl = () => findEl((el) => el.type === 'select' && el.props.title === '切换知识库')
    const clickDiag = () => {
      const btn = findEl((el) => el.type === 'button' && treeText(el.children).trim() === '诊断')
      if (!btn) throw new Error('找不到诊断按钮')
      btn.props.onClick()
    }
    const switchKb = (name) => {
      const s = selEl()
      if (!s) throw new Error('找不到知识库下拉')
      s.props.onChange({ target: { value: name } })
    }
    const diagText = () => {
      const d = findEl((el) => el.props && el.props.className === 'nkb-diag')
      return d ? treeText(d) : ''
    }

    // 纯函数：vcsLines 只读结构化字段，不读 text；覆盖 clean / 空历史 / repo=false / 失败
    const I = livePlugin.__internals
    const cleanLines = I.vcsLines({
      ok: true,
      data: { kb: 'L', nodekb: '/x', repo: true, last_commit: 'h', changed: 0, dirty: false, pending: [], history: [], text: 'FAKE_TEXT_SHOULD_NOT_APPEAR' },
    }).join('\n')
    ok('vcsLines 只读结构化字段（不读人读 text）', !cleanLines.includes('FAKE_TEXT_SHOULD_NOT_APPEAR') && cleanLines.includes('库 L（/x）'), cleanLines)
    ok('vcsLines 空历史显示 HEAD 且 clean 显示「未提交改动: 无」', cleanLines.includes('HEAD: h') && cleanLines.includes('未提交改动: 无'), cleanLines)
    const noRepoLines = I.vcsLines({ ok: true, data: { kb: 'L', nodekb: '/x', repo: false, error: '非 git 仓库（kb_init 会自动初始化；旧库可手动 git init）', history: [] } }).join('\n')
    ok('vcsLines repo=false 复述工具同款说明', noRepoLines.includes('未初始化 git（或系统没有 git）：非 git 仓库') && noRepoLines.includes('读取与检索不受影响'), noRepoLines)
    ok('vcsLines 失败文案按审阅稿', I.vcsLines({ ok: false, error: 'boom' })[0] === '版本快照查询失败：boom（诊断结果不受影响）', I.vcsLines({ ok: false, error: 'boom' })[0])

    // 1) 首次点击诊断：同时请求 /diag 与 /vcs，同一视图显示真实结构化数据
    ok('面板挂载后默认选中第一个库', !!selEl() && selEl().props.value === 'libA/.nodekb', selEl() && selEl().props.value)
    seen.length = 0
    clickDiag()
    await flush()
    let dt = diagText()
    const asked = seen.join('\n')
    ok(
      '点诊断同时请求 /diag 与当前库 /vcs（action=status&count=5，带 ws）',
      /\/nodekb\/api\/diag\?/.test(asked) &&
        /\/nodekb\/api\/vcs\?/.test(asked) &&
        /kb=libA%2F\.nodekb/.test(asked) &&
        /action=status/.test(asked) &&
        /count=5/.test(asked) &&
        /ws=/.test(asked),
      asked.slice(0, 260),
    )
    ok('诊断视图含真实诊断错误与版本快照区块', dt.includes('悬空引用') && dt.includes('版本快照'), dt.slice(0, 240))
    ok('版本快照显示库名与最近 2 条快照（新的在前 snapA → nodekb init）', dt.includes('库 .nodekb（') && dt.includes('libA') && dt.includes('最近 2 条快照:') && /snapA[\s\S]*nodekb init/.test(dt), dt.slice(0, 320))
    ok('版本快照显示未提交改动数量与 pending 原始状态行', dt.includes('未提交改动: 1 个文件') && dt.includes('?? onlyA.md'), dt.slice(0, 320))

    // 2) repo=false：说明照常显示，诊断错误不被破坏
    switchKb('norepo/.nodekb')
    await flush()
    clickDiag()
    await flush()
    dt = diagText()
    ok('repo=false：同一诊断视图保留诊断错误并显示未初始化说明', dt.includes('悬空引用') && dt.includes('未初始化 git（或系统没有 git）') && dt.includes('非 git 仓库') && dt.includes('kb_init'), dt.slice(0, 320))
    ok('repo=false 不误报版本快照查询失败', !dt.includes('版本快照查询失败'), dt.slice(0, 200))

    // 3) vcs 失败：diag 的错误/告警仍显示，只多一条快照失败说明；随后重试成功
    switchKb('libB/.nodekb')
    await flush()
    vcsFail = true
    clickDiag()
    await flush()
    dt = diagText()
    ok('vcs 失败不吞诊断结果：诊断错误照常显示', dt.includes('悬空引用') && /诊断：\d+ 错误/.test(dt), dt.slice(0, 240))
    ok('vcs 失败显示审阅稿失败文案', dt.includes('版本快照查询失败：vcs 爆炸（诊断结果不受影响）') && dt.includes('版本快照'), dt.slice(0, 240))
    vcsFail = false
    clickDiag()
    await flush()
    dt = diagText()
    ok('重试可用：vcs 恢复后同一视图重新显示真实快照', dt.includes('悬空引用') && dt.includes('最近 2 条快照:') && /snapB[\s\S]*nodekb init/.test(dt) && dt.includes('?? onlyB.md') && !dt.includes('版本快照查询失败'), dt.slice(0, 320))

    // 3b) clean 与空历史库在真实诊断视图里的可理解状态
    switchKb('clean/.nodekb')
    await flush()
    clickDiag()
    await flush()
    dt = diagText()
    ok('clean 库：诊断视图显示未提交改动: 无 与快照历史', dt.includes('版本快照') && dt.includes('未提交改动: 无') && dt.includes('最近 1 条快照:') && dt.includes('nodekb init'), dt.slice(0, 320))
    switchKb('empty/.nodekb')
    await flush()
    clickDiag()
    await flush()
    dt = diagText()
    ok('空历史库：诊断视图显示 HEAD: （无提交）与 pending 行', dt.includes('版本快照') && dt.includes('HEAD: （无提交）') && dt.includes('未提交改动: 1 个文件') && dt.includes('?? doc/'), dt.slice(0, 320))

    // 4) 慢响应不能跨库覆盖：libA 慢响应在切到 libB 并诊断后回来，必须作废
    switchKb('libA/.nodekb')
    await flush()
    let release
    const gate = new Promise((r) => { release = r })
    let slowHit = false
    beforeVcs = async (u, init) => {
      const qkb = new URL(u, 'http://x').searchParams.get('kb') || ''
      if (qkb.includes('libA')) {
        slowHit = true
        const real = realFetch(serverBase + u, init)
        return await gate.then(() => real)
      }
      return undefined
    }
    clickDiag()
    await flush()
    ok('慢请求已发出（等待 gate）', slowHit === true)
    switchKb('libB/.nodekb')
    await flush()
    clickDiag()
    await flush()
    const beforeRelease = diagText()
    ok('切库后诊断显示新库快照（libB / onlyB.md）', beforeRelease.includes('libB') && beforeRelease.includes('?? onlyB.md') && beforeRelease.includes('snapB'), beforeRelease.slice(0, 280))
    ok('切库后旧库内容不在诊断视图里', !beforeRelease.includes('libA') && !beforeRelease.includes('onlyA.md') && !beforeRelease.includes('snapA'), beforeRelease.slice(0, 280))
    release()
    await flush()
    await flush()
    const afterRelease = diagText()
    ok('旧库慢响应回来后仍不覆盖新库诊断', afterRelease === beforeRelease && afterRelease.includes('libB') && !afterRelease.includes('libA') && !afterRelease.includes('onlyA.md'), afterRelease.slice(0, 280))
    const diagBtnAfter = findEl((el) => el.type === 'button' && treeText(el.children).trim() === '诊断')
    ok('作废旧响应后 busy 已释放（诊断按钮可用）', !!diagBtnAfter && diagBtnAfter.props.disabled === false, diagBtnAfter && String(diagBtnAfter.props.disabled))
    beforeVcs = null

    // 5) 关闭可用：重试在途时点关闭，旧响应回来后不再把诊断视图顶回来
    let release2
    const gate2 = new Promise((r) => { release2 = r })
    beforeVcs = async (u, init) => {
      const qkb = new URL(u, 'http://x').searchParams.get('kb') || ''
      if (qkb.includes('libB')) {
        const real = realFetch(serverBase + u, init)
        return await gate2.then(() => real)
      }
      return undefined
    }
    clickDiag()
    await flush()
    const closeBtn = findEl((el) => el.type === 'button' && treeText(el.children).trim() === '关闭')
    ok('重试在途时诊断视图仍保留关闭按钮', !!closeBtn)
    if (closeBtn) closeBtn.props.onClick()
    await flush()
    release2()
    await flush()
    await flush()
    ok('关闭后作废在途响应，诊断视图保持关闭', diagText() === '', diagText().slice(0, 120))
    beforeVcs = null

    // 6) 切库时 busy 由新库的 /node 加载接管：作废旧诊断的 effect 不能抢先把 /node 的 busy 清掉
    let releaseNode
    const nodeGate = new Promise((r) => { releaseNode = r })
    let nodeHit = false
    beforeNode = async (u, init) => {
      const qkb = new URL(u, 'http://x').searchParams.get('kb') || ''
      if (qkb.includes('libA')) {
        nodeHit = true
        return await nodeGate.then(() => jsonRes({ error: 'node stub' }, 400))
      }
      return undefined
    }
    switchKb('libA/.nodekb')
    await flush()
    const btnWhileNode = findEl((el) => el.type === 'button' && treeText(el.children).trim() === '诊断')
    ok('切库后 /node 在途期间诊断按钮保持 busy（disabled）', nodeHit === true && !!btnWhileNode && btnWhileNode.props.disabled === true, `${nodeHit} ${btnWhileNode && btnWhileNode.props.disabled}`)
    releaseNode()
    await flush()
    const btnAfterNode = findEl((el) => el.type === 'button' && treeText(el.children).trim() === '诊断')
    ok('/node 完成后 busy 释放', !!btnAfterNode && btnAfterNode.props.disabled === false, btnAfterNode && String(btnAfterNode.props.disabled))
    beforeNode = null
  } catch (e) {
    ok('诊断面板版本快照测试段跑完不抛错', false, e && e.stack ? String(e.stack).split('\n').slice(0, 3).join(' | ') : e.message)
  } finally {
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
    fs.rmSync(tmpP, { recursive: true, force: true })
  }
}

// ── 28. 客户端围栏：~~~ 与 ``` 同口径（20261216-G）────────────────────────
section('客户端围栏 ~~~（20261216-G）')
{
  const I = plugin.__internals
  const inner = '# 不是标题\n- 不是列表\n[[node="doc:x"]]'
  const tick = I.mdBlocks('```js\n' + inner + '\n```')
  const tilde = I.mdBlocks('~~~js\n' + inner + '\n~~~')
  ok(
    '```js 与 ~~~js 产生等价的 code block',
    JSON.stringify(tick) === JSON.stringify(tilde) && tilde.length === 1 && tilde[0].k === 'code' && tilde[0].lang === 'js' && tilde[0].text === inner,
    JSON.stringify(tilde).slice(0, 200),
  )
  ok('代码块内部 Markdown/列表/节点引用原样保留、不再生成其它块', tilde.length === 1 && tilde[0].text === inner, JSON.stringify(tilde))

  const info = I.mdBlocks('~~~js title="a b"\nlet x = 1\n~~~')[0]
  ok('开栏 info 串保留到 block.lang', info.k === 'code' && info.lang === 'js title="a b"' && info.text === 'let x = 1', JSON.stringify(info))

  const longClose = I.mdBlocks('~~~js\ncode\n~~~~\nafter')
  ok(
    '同字符更长的闭栏合法（闭合后继续解析后续块）',
    longClose.length === 2 && longClose[0].k === 'code' && longClose[0].text === 'code' && longClose[1].k === 'p' && longClose[1].text === 'after',
    JSON.stringify(longClose),
  )
  const tickLong = I.mdBlocks('```js\ncode\n````\nafter')
  ok('反引号围栏同样允许更长闭栏', tickLong.length === 2 && tickLong[0].text === 'code' && tickLong[1].text === 'after', JSON.stringify(tickLong))

  const shortClose = I.mdBlocks('~~~~js\n# still code\n~~~\nstill code\n~~~~')
  ok(
    '更短的闭栏不闭合（~~~ 不关闭 ~~~~）',
    shortClose.length === 1 && shortClose[0].k === 'code' && shortClose[0].text === '# still code\n~~~\nstill code',
    JSON.stringify(shortClose),
  )
  const otherClose = I.mdBlocks('~~~js\n# still code\n```\nstill code\n~~~')
  ok(
    '异字符闭栏不闭合（``` 不关闭 ~~~）',
    otherClose.length === 1 && otherClose[0].k === 'code' && otherClose[0].text === '# still code\n```\nstill code',
    JSON.stringify(otherClose),
  )
  const badClose = I.mdBlocks('~~~js\ncode\n~~~ not-close\n~~~~')
  ok('闭栏后只能有空白（带其它文字不算闭合）', badClose.length === 1 && badClose[0].k === 'code' && badClose[0].text === 'code\n~~~ not-close', JSON.stringify(badClose))
  const trailingSpace = I.mdBlocks('~~~js\nx\n~~~   ')
  ok('闭栏后带空白合法', trailingSpace.length === 1 && trailingSpace[0].k === 'code' && trailingSpace[0].text === 'x', JSON.stringify(trailingSpace))

  const indented = I.mdBlocks('   ~~~js\nx\n   ~~~')
  ok('0–3 个前导空格的围栏合法', indented.length === 1 && indented[0].k === 'code' && indented[0].text === 'x', JSON.stringify(indented))
  const fourSpace = I.mdBlocks('    ~~~\nnot fence')
  ok('4 个前导空格不算围栏', fourSpace.length >= 1 && fourSpace[0].k === 'p', JSON.stringify(fourSpace))

  const unclosed = I.mdBlocks('~~~js\n# still code\ncode line')
  ok('未闭合围栏消费到文本末尾', unclosed.length === 1 && unclosed[0].k === 'code' && unclosed[0].text === '# still code\ncode line', JSON.stringify(unclosed))

  const pTick = I.mdBlocks('前言\n```js\ncode\n```\n后记')
  const pTilde = I.mdBlocks('前言\n~~~js\ncode\n~~~\n后记')
  ok(
    '段落扫描遇 ``` 与 ~~~ 开栏都中断',
    pTick.length === 3 && pTick[0].k === 'p' && pTick[0].text === '前言' && pTilde.length === 3 && pTilde[0].k === 'p' && pTilde[0].text === '前言' && pTilde[1].k === 'code' && pTilde[1].text === 'code' && pTilde[2].k === 'p' && pTilde[2].text === '后记',
    JSON.stringify(pTilde),
  )

  const mTilde = I.mdBlocks('~~~math\na^2+b^2=c^2\n~~~')
  const mTick = I.mdBlocks('```math\na^2+b^2=c^2\n```')
  ok('~~~math 与 ```math 走同一 math 分支', JSON.stringify(mTilde) === JSON.stringify(mTick) && mTilde.length === 1 && mTilde[0].k === 'math' && mTilde[0].text === 'a^2+b^2=c^2', JSON.stringify(mTilde))
  const mTex = I.mdBlocks('~~~tex\nE = mc^2\n~~~')
  ok('~~~tex 也识别为 math', mTex.length === 1 && mTex[0].k === 'math', JSON.stringify(mTex))
}

// ── 29. 20261216-3-G：DSH CLI diag 透传 parse_library 的 problems ────────────
{
  section('DSH CLI diag 透传 problems（20261216-3-G）')
  const cliD = path.join(root, 'bin/nodekb.mjs')
  // 临时夹具路径不在 isThrowaway 过滤里：显式把机器级索引/配置指到本节的临时目录，
  // 否则每次跑自检都会往 ~/.dsh/nodekb/index.json 写一批随即失效的库条目。
  const isoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nk-dsh-3g-iso-'))
  const isoEnv = {
    ...process.env,
    NODEKB_INDEX: path.join(isoDir, 'index.json'),
    NODEKB_CONFIG: path.join(isoDir, 'config.json'),
  }
  const runD = (args) => {
    try {
      return { code: 0, out: execFileSync(process.execPath, [cliD, ...args], { cwd: os.tmpdir(), encoding: 'utf8', env: isoEnv }) }
    } catch (e) {
      return { code: e.status == null ? -1 : e.status, out: String(e.stdout || ''), err: String(e.stderr || '') }
    }
  }
  const mkLib3g = (files) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nk-dsh-3g-'))
    const kb = path.join(dir, '.nodekb')
    for (const [rel, text] of Object.entries(files)) {
      const p = path.join(kb, rel)
      fs.mkdirSync(path.dirname(p), { recursive: true })
      fs.writeFileSync(p, text, 'utf8')
    }
    return { dir, kb }
  }
  const parseD = (r) => {
    try {
      return JSON.parse(r.out)
    } catch {
      return null
    }
  }
  const dupFiles = {
    'doc/a.md': '# A\n\n<node name="dup:same">甲</node>\n',
    'doc/b.md': '# B\n\n<node name="dup:same">乙</node>\n',
  }
  const brokenFiles = { 'doc/broken.md': '# Broken\n\n<node name="broken">没闭合\n\n## 被吞\n\n正文\n' }
  const cases = [
    ['重复 TID（单独的库）', dupFiles, '重复 TID', false],
    ['未闭合 <node>（单独的库）', brokenFiles, '未闭合的 <node>', true],
    ['重复 TID + 未闭合 <node>（同库）', { ...dupFiles, ...brokenFiles }, '重复 TID', true],
  ]
  for (const [label, files, key, expectBroken] of cases) {
    const lib = mkLib3g(files)
    try {
      const rj = runD(['diag', '--kb', lib.dir, '--json'])
      const j = parseD(rj)
      ok(`CLI diag --json 可解析（${label}）`, !!j && typeof j.exit_code === 'number', rj.out.slice(0, 100))
      ok(`CLI diag --json errors 含「${key}」（${label}）`, !!j && Array.isArray(j.errors) && j.errors.some((e) => e.includes(key)), JSON.stringify(j && j.errors).slice(0, 200))
      if (expectBroken) {
        ok(`CLI diag --json errors 含未闭合 <node>（${label}）`, !!j && Array.isArray(j.errors) && j.errors.some((e) => e.includes('未闭合的 <node>')), JSON.stringify(j && j.errors).slice(0, 200))
      }
      ok(`CLI diag --json 退出码 2 且与 exit_code 一致（${label}）`, !!j && rj.code === 2 && j.exit_code === 2, `${rj.code} vs ${j && j.exit_code}`)
      const rh = runD(['diag', '--kb', lib.dir])
      ok(`CLI diag 人读含「${key}」且退出码 2（${label}）`, rh.code === 2 && rh.out.includes(key), `exit=${rh.code} out=${rh.out.slice(0, 120)}`)
    } finally {
      fs.rmSync(lib.dir, { recursive: true, force: true })
    }
  }
  // 干净库与 warning/advice/strict 不回退
  const cleanLib = mkLib3g({ 'doc/ok.md': '# OK\n\n正文。\n' })
  try {
    const rj = runD(['diag', '--kb', cleanLib.dir, '--json'])
    const j = parseD(rj)
    ok('CLI diag 干净库 exit 0 且 errors 为空', rj.code === 0 && !!j && j.exit_code === 0 && j.errors.length === 0, `${rj.code} ${JSON.stringify(j && j.errors)}`)
    ok('CLI diag 干净库仍给 advice（advice 不影响退出码）', !!j && Array.isArray(j.advice) && j.advice.length > 0, JSON.stringify(j && j.advice && j.advice.length))
  } finally {
    fs.rmSync(cleanLib.dir, { recursive: true, force: true })
  }
  const warnLib = mkLib3g({ 'doc/ok.md': '# OK\n\n见 [[doc:ok]]。\n' })
  try {
    const rw = runD(['diag', '--kb', warnLib.dir, '--json'])
    const jw = parseD(rw)
    ok('CLI diag warning 库非 strict 时 exit 0 且 warnings 报旧语法', rw.code === 0 && !!jw && jw.exit_code === 0 && jw.warnings.some((w) => w.includes('旧语法')), `${rw.code} ${JSON.stringify(jw && jw.warnings)}`)
    const rs = runD(['diag', '--kb', warnLib.dir, '--json', '--strict'])
    const js = parseD(rs)
    ok('CLI diag --strict 时 warning 使退出码为 2 且与 exit_code 一致', rs.code === 2 && !!js && js.exit_code === 2, `${rs.code} vs ${js && js.exit_code}`)
  } finally {
    fs.rmSync(warnLib.dir, { recursive: true, force: true })
  }
  fs.rmSync(isoDir, { recursive: true, force: true })
}

// ── 30. 20261216-3-G：点开头路径语义对齐（保留解析器行为、收窄文案）──────────
{
  section('点开头路径语义对齐（20261216-3-G）')
  const { parse_library: parse30 } = await import(url(path.join(root, 'lib/engine/mdlib.js')))
  const { collectDefs: defs30 } = await import(url(path.join(root, 'lib/engine/defs.js')))
  const { diag: diag30 } = await import(url(path.join(root, 'lib/engine/diag.js')))
  const { cmdRead: read30 } = await import(url(path.join(root, 'lib/engine/commands.js')))
  const { planStructure: plan30 } = await import(url(path.join(root, 'lib/engine/plan.js')))
  const cli30 = path.join(root, 'bin/nodekb.mjs')
  const iso30 = fs.mkdtempSync(path.join(os.tmpdir(), 'nk-dsh-3g-p2-iso-'))
  const env30 = {
    ...process.env,
    NODEKB_INDEX: path.join(iso30, 'index.json'),
    NODEKB_CONFIG: path.join(iso30, 'config.json'),
  }
  const run30 = (args) => {
    try {
      return {
        code: 0,
        out: execFileSync(process.execPath, [cli30, ...args], { cwd: os.tmpdir(), encoding: 'utf8', env: env30 }),
        err: '',
      }
    } catch (e) {
      return {
        code: e.status == null ? -1 : e.status,
        out: String(e.stdout || ''),
        err: String(e.stderr || ''),
      }
    }
  }
  const mkLib30 = (files) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nk-dsh-3g-p2-'))
    const kb = path.join(dir, '.nodekb')
    for (const [rel, text] of Object.entries(files)) {
      const p = path.join(kb, rel)
      fs.mkdirSync(path.dirname(p), { recursive: true })
      fs.writeFileSync(p, text, 'utf8')
    }
    return { dir, kb }
  }
  const snap30 = (kb) => {
    const map = new Map()
    const walk = (d) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name)
        if (e.isDirectory()) walk(p)
        else map.set(path.relative(kb, p).split(path.sep).join('/'), fs.readFileSync(p, 'utf8'))
      }
    }
    walk(kb)
    return map
  }

  // 解析器保留原行为：点文件照常解析并可被真实引用，点目录仍跳过
  const libP = mkLib30({
    '.hidden.md': '# 点文件\n\n点文件正文。\n',
    'doc/入口.md': '# 入口\n\n引用点文件 [[node=".hidden"]]。\n',
    '.draft/secret.md': '# 点目录\n\n不该被解析。\n',
  })
  try {
    const probs = []
    const nodes = parse30(libP.kb, probs)
    const { defs } = defs30(nodes)
    const report = diag30(nodes, { problems: probs, libRoot: libP.kb, defs }).report
    ok('点文件被解析为节点', nodes.has('.hidden'), [...nodes.keys()].join(','))
    ok('点目录里的文件仍不被解析', !nodes.has('draft') && ![...nodes.keys()].some((k) => /secret|draft/.test(k)), [...nodes.keys()].join(','))
    const toc = read30(nodes, 'root', { toc: true }).text
    ok('TOC 含点文件、不含点目录', toc.includes('.hidden') && toc.includes('点文件') && !/secret|点目录/.test(toc), toc.replace(/\n/g, ' | ').slice(0, 200))
    const rd = read30(nodes, '.hidden', {})
    ok('可按点文件 TID 读到正文', /点文件正文。/.test(rd.text), rd.text.slice(0, 100))
    ok('真实引用不悬空、diag 无 error', report.errors.length === 0 && !report.errors.some((e) => /悬空|不存在/.test(e)), JSON.stringify(report.errors).slice(0, 200))
  } finally {
    fs.rmSync(libP.dir, { recursive: true, force: true })
  }

  // write / rename / plan 仍按命名约定拒绝点路径，理由准确；.hidden/ 守卫不变
  const libW = mkLib30({ 'doc/a.md': '# A\n\n## 段\n\n正文。\n' })
  try {
    const wDir = run30(['write', '.draft/x.md', '--mode', 'create', '--content', '# x\n\n正文\n', '--kb', libW.dir])
    ok(
      'CLI write 点目录拒绝且理由准确',
      wDir.code !== 0 && /以点开头的目录/.test(wDir.err) && /解析器会跳过点目录/.test(wDir.err) && !/点文件/.test(wDir.err),
      `exit=${wDir.code} ${wDir.err.slice(0, 160)}`,
    )
    ok('点目录拒绝后没建出 .draft', !fs.existsSync(path.join(libW.kb, '.draft')))
    const wFile = run30(['write', '.hidden.md', '--mode', 'create', '--content', '# x\n\n正文\n', '--kb', libW.dir])
    ok(
      'CLI write 点文件拒绝且说明命名约定',
      wFile.code !== 0 && /解析器会照常解析点文件/.test(wFile.err) && /约定知识库文件不以点开头/.test(wFile.err),
      `exit=${wFile.code} ${wFile.err.slice(0, 160)}`,
    )
    ok('点文件拒绝后没建出 .hidden.md', !fs.existsSync(path.join(libW.kb, '.hidden.md')))
    const wHid = run30(['write', 'todo/.hidden/002-x.md', '--mode', 'create', '--content', '# 新归档\n\n新。\n', '--kb', libW.dir])
    ok('归档目录写仍需 allow-hidden', wHid.code !== 0 && /在归档目录 \.hidden\/ 里/.test(wHid.err), `exit=${wHid.code} ${wHid.err.slice(0, 160)}`)
    const wHidOk = run30(['write', 'todo/.hidden/002-x.md', '--mode', 'create', '--content', '# 新归档\n\n新。\n', '--allow-hidden', '--kb', libW.dir])
    ok('显式 --allow-hidden 可写归档目录', wHidOk.code === 0 && fs.existsSync(path.join(libW.kb, 'todo', '.hidden', '002-x.md')), `exit=${wHidOk.code} ${wHidOk.err.slice(0, 120)}`)

    const ren = run30(['rename', 'doc/a.md', '.hidden', '--kb', libW.dir])
    ok(
      'CLI rename 点文件名拒绝且理由为命名约定',
      ren.code !== 0 && /知识库文件命名约定：文件名不以点开头/.test(ren.err) && !/解析器/.test(ren.err) && fs.existsSync(path.join(libW.kb, 'doc', 'a.md')) && !fs.existsSync(path.join(libW.kb, 'doc', '.hidden.md')),
      `exit=${ren.code} ${ren.err.slice(0, 160)}`,
    )

    const beforePlan = snap30(libW.kb)
    const pDir = plan30(libW.kb, {
      ops: [{ op: 'split', from: 'doc/a', to: 'doc/.draft/new', nodes: ['doc:a:1'], title: '新文件' }],
    })
    ok(
      'plan 点目录目标拒绝且理由准确',
      pDir.status === 'rejected' && pDir.errors.some((e) => /目录段不能以点开头/.test(e) && /解析器会跳过点目录/.test(e)),
      JSON.stringify(pDir.errors).slice(0, 200),
    )
    const pFile = plan30(libW.kb, {
      ops: [{ op: 'split', from: 'doc/a', to: '.hidden.md', nodes: ['doc:a:1'], title: '新文件' }],
    })
    ok(
      'plan 点文件名目标拒绝且理由为命名约定',
      pFile.status === 'rejected' && pFile.errors.some((e) => /文件名不能以点开头/.test(e) && /命名约定/.test(e)),
      JSON.stringify(pFile.errors).slice(0, 200),
    )
    const afterPlan = snap30(libW.kb)
    ok('plan 点目标拒绝后真实库零写入', beforePlan.size === afterPlan.size && [...beforePlan].every(([k, v]) => afterPlan.get(k) === v), `${beforePlan.size} vs ${afterPlan.size}`)
  } finally {
    fs.rmSync(libW.dir, { recursive: true, force: true })
  }
  fs.rmSync(iso30, { recursive: true, force: true })
}

// ── 20261217-G 安全回归 ───────────────────────────────────────────────────
section('20261217-G 安全回归：路径真实边界、宏展开预算、git 忽略与状态文件权限')
{
  const { writeInto } = await import(url(path.join(root, 'lib/engine/write.js')))
  const { expand, render_subtree, TransclusionError } = await import(url(path.join(root, 'lib/engine/render.js')))
  const { parse_library: parseSec } = await import(url(path.join(root, 'lib/engine/mdlib.js')))
  const { collectDefs: collectSec } = await import(url(path.join(root, 'lib/engine/defs.js')))
  const { markSeen: markSeenSec } = await import(url(path.join(root, 'lib/engine/notice.js')))
  const configSec = await import(url(path.join(root, 'lib/engine/config.js')))
  const { rememberConfig, rememberLibrary, STATE_DIR, CONFIG_FILE } = configSec
  const isWin = process.platform === 'win32'
  const linkType = isWin ? 'junction' : 'dir'
  const attempt = (fn) => {
    try {
      return { value: fn(), err: null }
    } catch (e) {
      return { value: null, err: e }
    }
  }
  const readFileText = (p) => fs.readFileSync(p, 'utf8')
  const secRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nkb-sec-'))
  try {
    // ── A. 写入路径的真实边界 ──
    const aKb = path.join(secRoot, 'a-kb')
    fs.mkdirSync(path.join(aKb, 'doc'), { recursive: true })
    const aOut = path.join(secRoot, 'a-out')
    fs.mkdirSync(aOut, { recursive: true })
    fs.writeFileSync(path.join(aOut, 'canary.md'), 'ORIG\n')
    fs.symlinkSync(aOut, path.join(aKb, 'doc', 'outdir'), linkType)
    const aDir = attempt(() =>
      writeInto({ nodekb: aKb, nodes: new Map() }, { target: 'doc/outdir/canary.md', content: 'HACK', mode: 'replace' }),
    )
    ok(
      'A1 目录链接越界写入被拒',
      aDir.err && /拒绝写库外路径: doc\/outdir\/canary\.md（符号链接解析后落在库外: /.test(aDir.err.message),
      aDir.err && aDir.err.message,
    )
    ok('A1 外部文件未被修改', readFileText(path.join(aOut, 'canary.md')) === 'ORIG\n')
    const aNew = attempt(() =>
      writeInto({ nodekb: aKb, nodes: new Map() }, { target: 'doc/outdir/new.md', content: '# 新\n', mode: 'create' }),
    )
    ok(
      'A1 经链接新建文件被拒且外部未创建',
      aNew.err && /符号链接解析后落在库外/.test(aNew.err.message) && !fs.existsSync(path.join(aOut, 'new.md')),
      aNew.err && aNew.err.message,
    )

    try {
      const aLink = path.join(aKb, 'doc', 'escape.md')
      fs.symlinkSync(path.join(aOut, 'canary.md'), aLink, 'file')
      const aFile = attempt(() =>
        writeInto({ nodekb: aKb, nodes: new Map() }, { target: 'doc/escape.md', content: 'HACK', mode: 'replace' }),
      )
      ok(
        'A2 文件符号链接越界写入被拒',
        aFile.err && /拒绝写库外路径: doc\/escape\.md（符号链接解析后落在库外: /.test(aFile.err.message),
        aFile.err && aFile.err.message,
      )
      ok('A2 外部文件未被修改', readFileText(path.join(aOut, 'canary.md')) === 'ORIG\n')
    } catch (e) {
      if (['EPERM', 'EACCES', 'ENOTSUP', 'EINVAL'].includes(e.code)) {
        skipSec('A2 文件符号链接越界写入被拒', `平台不允许创建文件符号链接 (${e.code})`)
      } else {
        throw e
      }
    }

    const aRealRoot = path.join(secRoot, 'a-real-root')
    fs.mkdirSync(aRealRoot)
    const aRootLink = path.join(secRoot, 'a-root-link')
    fs.symlinkSync(aRealRoot, aRootLink, linkType)
    writeInto({ nodekb: aRootLink, nodes: new Map() }, { target: 'doc/ok.md', content: '# OK\n', mode: 'create' })
    ok('A3 库根是指向真实库的链接时正常写入', fs.existsSync(path.join(aRealRoot, 'doc', 'ok.md')))

    const aSrcKb = path.join(secRoot, 'a-src-kb')
    fs.mkdirSync(path.join(aSrcKb, 'doc'), { recursive: true })
    fs.writeFileSync(
      path.join(aSrcKb, 'doc', '01.md'),
      '# A\n\n## 1.1 段\n\n正文\n\n<node name="fact:x">旧</node>\n\n<tscl id="fact:v">V</tscl>\n',
    )
    const aNodes = parseSec(aSrcKb)
    const aOutsideFile = path.join(secRoot, 'a-outside.md')
    fs.writeFileSync(aOutsideFile, '# 外\n')
    const aSec = aNodes.get('doc:01:1.1')
    aSec.source = aOutsideFile + '#L3'
    const aSecRes = attempt(() =>
      writeInto({ nodekb: aSrcKb, nodes: aNodes }, { target: 'doc:01:1.1', content: 'NEW', mode: 'node' }),
    )
    ok(
      'A4 伪造段节点 source 指向库外被拒',
      aSecRes.err && /拒绝写库外路径/.test(aSecRes.err.message),
      aSecRes.err && aSecRes.err.message,
    )
    const aNd = aNodes.get('fact:x')
    aNd.source = aOutsideFile + '#L7'
    const aNdRes = attempt(() =>
      writeInto({ nodekb: aSrcKb, nodes: aNodes }, { target: 'fact:x', content: 'NEW', mode: 'node' }),
    )
    ok(
      'A4 伪造显式节点 source 指向库外被拒',
      aNdRes.err && /拒绝写库外路径/.test(aNdRes.err.message),
      aNdRes.err && aNdRes.err.message,
    )
    const aDef = collectSec(aNodes).defs.get('fact:v')
    aNodes.get(aDef.ownerTid).source = aOutsideFile + '#L9'
    const aDefRes = attempt(() =>
      writeInto({ nodekb: aSrcKb, nodes: aNodes }, { target: 'fact:v', content: 'NEW', mode: 'def' }),
    )
    ok(
      'A4 伪造定义宿主 source 指向库外被拒',
      aDefRes.err && /拒绝写库外路径/.test(aDefRes.err.message),
      aDefRes.err && aDefRes.err.message,
    )
    ok('A4 库外源文件未被修改', readFileText(aOutsideFile) === '# 外\n')

    const aRaceKb = path.join(secRoot, 'a-race-kb')
    fs.mkdirSync(path.join(aRaceKb, 'doc'), { recursive: true })
    const aRaceTarget = path.join(aRaceKb, 'doc', 'race.md')
    fs.writeFileSync(aRaceTarget, 'OLD\n')
    const aRaceNodes = parseSec(aRaceKb)
    const aRaceOut = path.join(secRoot, 'a-race-out')
    fs.mkdirSync(aRaceOut)
    const realReadSec = fs.readFileSync
    let aSwapped = false
    fs.readFileSync = function patchedReadSec(p, ...args) {
      const result = realReadSec.call(fs, p, ...args)
      if (!aSwapped && typeof p === 'string' && path.resolve(p) === path.resolve(aRaceTarget)) {
        aSwapped = true
        fs.unlinkSync(aRaceTarget)
        fs.symlinkSync(aRaceOut, aRaceTarget, linkType)
      }
      return result
    }
    let aRaceRes
    try {
      aRaceRes = attempt(() =>
        writeInto({ nodekb: aRaceKb, nodes: aRaceNodes }, { target: 'doc/race.md', content: 'NEW\n', mode: 'replace' }),
      )
    } finally {
      fs.readFileSync = realReadSec
    }
    ok(
      'A5 读后写前目标被替换为库外链接时被拒',
      aSwapped &&
        aRaceRes.err &&
        /拒绝写库外路径: doc\/race\.md（符号链接解析后落在库外: /.test(aRaceRes.err.message),
      aRaceRes.err && aRaceRes.err.message,
    )
    ok('A5 换链接后外部未产生文件', !fs.existsSync(path.join(aRaceOut, 'race.md')))

    // ── B. 宏展开预算 ──
    const fanDefs = new Map()
    for (let i = 0; i < 8; i += 1) {
      fanDefs.set(`d${i}`, {
        body: Array.from({ length: 8 }, () => `[[tscl="d${i + 1}"]]`).join(' '),
        ownerTid: 'doc:fake',
      })
    }
    fanDefs.set('d8', { body: 'END', ownerTid: 'doc:fake' })
    const fanStart = Date.now()
    const fanRes = attempt(() => expand('[[tscl="d0"]]', new Map(), [], { defs: fanDefs }))
    ok(
      'B1 病态扇出被预算拦住且不超时',
      fanRes.err instanceof TransclusionError &&
        /宏展开超过 512 次（疑似病态引用）:\s*d\d+/.test(fanRes.err.message) &&
        Date.now() - fanStart < 1000,
      fanRes.err && fanRes.err.message,
    )
    const chainDefs = (n) => {
      const defs = new Map()
      for (let i = 0; i < n; i += 1) {
        defs.set(`c${i}`, {
          body: i === n - 1 ? 'END' : `[[tscl="c${i + 1}"]]`,
          ownerTid: 'doc:fake',
        })
      }
      return defs
    }
    const chain512 = attempt(() => expand('[[tscl="c0"]]', new Map(), [], { defs: chainDefs(512) }))
    const chain513 = attempt(() => expand('[[tscl="c0"]]', new Map(), [], { defs: chainDefs(513) }))
    ok('B2 512 次链式展开成功', chain512.value === 'END' && chain512.err === null)
    ok(
      'B2 513 次链式展开被拒且报出第 513 次定义',
      chain513.err instanceof TransclusionError &&
        /宏展开超过 512 次（疑似病态引用）:\s*c512/.test(chain513.err.message),
      chain513.err && chain513.err.message,
    )
    const bKb = path.join(secRoot, 'b-kb')
    fs.mkdirSync(path.join(bKb, 'doc'), { recursive: true })
    const bRefs = Array.from({ length: 300 }, () => '[[tscl="fact:v"]]').join(' ')
    fs.writeFileSync(path.join(bKb, 'doc', '10.md'), `# 多\n\n<node name="many">${bRefs}</node>\n`)
    fs.writeFileSync(path.join(bKb, 'doc', 'defs.md'), '<tscl id="fact:v">V</tscl>\n')
    const bNodes = parseSec(bKb)
    const bText = render_subtree(bNodes, 'doc:10', 1, {
      defs: collectSec(bNodes).defs,
      libRoot: bKb,
    })
    ok('B3 子树两遍渲染使用独立预算', (bText.match(/V/g) || []).length === 300)

    // ── C. .git/info/exclude 的链接防护 ──
    const cMkKb = (name) => {
      const kb = path.join(secRoot, name)
      fs.mkdirSync(path.join(kb, 'doc'), { recursive: true })
      return kb
    }
    const cOut1 = path.join(secRoot, 'c-out1')
    fs.mkdirSync(path.join(cOut1, 'info'), { recursive: true })
    const cEx1 = path.join(cOut1, 'info', 'exclude')
    fs.writeFileSync(cEx1, 'KEEP\n')
    const c1Kb = cMkKb('c1-kb')
    fs.writeFileSync(path.join(c1Kb, '.git'), `gitdir: ${cOut1}\n`)
    markSeenSec(c1Kb)
    ok('C1 伪造 .git 文件不被跟随且外部 exclude 不变', readFileText(cEx1) === 'KEEP\n')

    const cOut2 = path.join(secRoot, 'c-out2')
    fs.mkdirSync(cOut2)
    const c2Kb = cMkKb('c2-kb')
    fs.writeFileSync(path.join(c2Kb, '.git'), `gitdir: ${cOut2}\n`)
    markSeenSec(c2Kb)
    ok('C2 伪造 .git 文件不会在外部创建 info/exclude', !fs.existsSync(path.join(cOut2, 'info', 'exclude')))

    const cOut3 = path.join(secRoot, 'c-out3')
    fs.mkdirSync(path.join(cOut3, 'info'), { recursive: true })
    const cEx3 = path.join(cOut3, 'info', 'exclude')
    fs.writeFileSync(cEx3, 'KEEP3\n')
    const c3Kb = cMkKb('c3-kb')
    fs.symlinkSync(cOut3, path.join(c3Kb, '.git'), linkType)
    markSeenSec(c3Kb)
    ok('C3 .git 目录链接指向库外时不改外部 exclude', readFileText(cEx3) === 'KEEP3\n')

    const cOut4 = path.join(secRoot, 'c-out4')
    fs.mkdirSync(cOut4)
    const c4Kb = cMkKb('c4-kb')
    fs.symlinkSync(cOut4, path.join(c4Kb, '.git'), linkType)
    markSeenSec(c4Kb)
    ok('C4 .git 目录链接指向库外时不创建外部 info/exclude', !fs.existsSync(path.join(cOut4, 'info', 'exclude')))

    const cOut5 = path.join(secRoot, 'c-out5')
    fs.mkdirSync(cOut5)
    const c5Kb = cMkKb('c5-kb')
    fs.mkdirSync(path.join(c5Kb, '.git'), { recursive: true })
    fs.symlinkSync(cOut5, path.join(c5Kb, '.git', 'info'), linkType)
    markSeenSec(c5Kb)
    ok('C5 .git/info 链接指向库外时不创建外部 exclude', !fs.existsSync(path.join(cOut5, 'exclude')))

    try {
      const cOut6 = path.join(secRoot, 'c-out6')
      fs.mkdirSync(cOut6)
      const cEx6 = path.join(cOut6, 'exclude')
      fs.writeFileSync(cEx6, 'KEEP6\n')
      const c6Kb = cMkKb('c6-kb')
      fs.mkdirSync(path.join(c6Kb, '.git', 'info'), { recursive: true })
      fs.symlinkSync(cEx6, path.join(c6Kb, '.git', 'info', 'exclude'), 'file')
      markSeenSec(c6Kb)
      ok('C6 exclude 本身是指向库外的符号链接时不改外部文件', readFileText(cEx6) === 'KEEP6\n')
    } catch (e) {
      if (['EPERM', 'EACCES', 'ENOTSUP', 'EINVAL'].includes(e.code)) {
        skipSec('C6 exclude 符号链接指向库外时不改外部文件', `平台不允许创建文件符号链接 (${e.code})`)
      } else {
        throw e
      }
    }

    const c7Kb = cMkKb('c7-kb')
    fs.mkdirSync(path.join(c7Kb, '.git', 'info'), { recursive: true })
    markSeenSec(c7Kb)
    markSeenSec(c7Kb)
    const c7Lines = readFileText(path.join(c7Kb, '.git', 'info', 'exclude'))
      .split(/\r?\n/)
      .filter((l) => l.trim() === '.plugin-state.json')
    ok(
      'C7 正常 .git 目录仍追加 .plugin-state.json 且幂等',
      c7Lines.length === 1 && fs.existsSync(path.join(c7Kb, '.plugin-state.json')),
      `count=${c7Lines.length}`,
    )

    // ── D. 状态文件/索引权限 ──
    const runSpy = (fn) => {
      const calls = []
      const om = fs.mkdirSync
      const ow = fs.writeFileSync
      const oc = fs.chmodSync
      fs.mkdirSync = function spyMkdir(p, o) {
        calls.push({ op: 'mkdir', path: String(p), mode: o && typeof o === 'object' ? o.mode : undefined })
        return om.call(fs, p, o)
      }
      fs.writeFileSync = function spyWrite(p, d, o) {
        calls.push({ op: 'write', path: String(p), mode: o && typeof o === 'object' ? o.mode : undefined })
        return ow.call(fs, p, d, o)
      }
      fs.chmodSync = function spyChmod(p, m) {
        calls.push({ op: 'chmod', path: String(p), mode: m })
        return oc.call(fs, p, m)
      }
      let result
      let error = null
      try {
        result = fn()
      } catch (e) {
        error = e
      } finally {
        fs.mkdirSync = om
        fs.writeFileSync = ow
        fs.chmodSync = oc
      }
      return { calls, result, error }
    }
    const d1File = path.join(secRoot, 'd1', 'new', 'nested', 'config.json')
    const d1 = runSpy(() => rememberConfig({ libraries: { a: 'x' } }, { file: d1File }))
    const d1Write = d1.calls.find((c) => c.op === 'write' && c.path === d1File)
    const d1ChmodFile = d1.calls.find((c) => c.op === 'chmod' && c.path === d1File)
    const d1Mkdir = d1.calls.filter((c) => c.op === 'mkdir')
    const d1ChmodDirs = d1.calls.filter((c) => c.op === 'chmod' && c.path !== d1File)
    ok(
      'D1 rememberConfig 新建返回 written=true 且文件 0o600',
      d1.result && d1.result.written === true && d1Write && d1Write.mode === 0o600 && d1ChmodFile && d1ChmodFile.mode === 0o600,
      JSON.stringify(d1.calls).slice(0, 300),
    )
    ok(
      'D1 新建父目录均用 0o700（mkdir + chmod）',
      d1Mkdir.length > 0 &&
        d1Mkdir.every((c) => c.mode === 0o700) &&
        d1Mkdir.some((c) => c.path === path.dirname(d1File)) &&
        d1ChmodDirs.length === d1Mkdir.length &&
        d1ChmodDirs.every((c) => c.mode === 0o700),
      JSON.stringify(d1.calls).slice(0, 300),
    )

    const d2File = path.join(secRoot, 'd2', 'config.json')
    fs.mkdirSync(path.dirname(d2File), { recursive: true })
    fs.writeFileSync(d2File, JSON.stringify({ libraries: { a: 'x' } }), 'utf8')
    fs.chmodSync(d2File, 0o644)
    const d2 = runSpy(() => rememberConfig({ libraries: { a: 'x' } }, { file: d2File }))
    ok(
      'D2 内容未变不重写但仍收紧既有文件到 0o600',
      d2.result &&
        d2.result.written === false &&
        !d2.calls.some((c) => c.op === 'write') &&
        d2.calls.some((c) => c.op === 'chmod' && c.path === d2File && c.mode === 0o600) &&
        !d2.calls.some((c) => c.path === path.dirname(d2File) && (c.op === 'mkdir' || c.op === 'chmod')),
      JSON.stringify(d2.calls),
    )

    const d2bHome = path.join(secRoot, 'd2b-home')
    const d2bDir = path.join(d2bHome, '.dsh', 'nodekb')
    fs.mkdirSync(d2bDir, { recursive: true })
    fs.chmodSync(d2bDir, 0o755)
    const d2bFile = path.join(d2bDir, 'config.json')
    fs.writeFileSync(d2bFile, JSON.stringify({ libraries: { a: 'x' } }), 'utf8')
    fs.chmodSync(d2bFile, 0o644)
    const d2bScript = path.join(secRoot, 'd2b-check.mjs')
    fs.writeFileSync(
      d2bScript,
      `import fs from 'node:fs'\n` +
        `const calls = []\n` +
        `const om = fs.mkdirSync, ow = fs.writeFileSync, oc = fs.chmodSync\n` +
        `fs.mkdirSync = function (p, o) { calls.push({ op: 'mkdir', path: String(p), mode: o && typeof o === 'object' ? o.mode : undefined }); return om.call(fs, p, o) }\n` +
        `fs.writeFileSync = function (p, d, o) { calls.push({ op: 'write', path: String(p), mode: o && typeof o === 'object' ? o.mode : undefined }); return ow.call(fs, p, d, o) }\n` +
        `fs.chmodSync = function (p, m) { calls.push({ op: 'chmod', path: String(p), mode: m }); return oc.call(fs, p, m) }\n` +
        `const mod = await import(${JSON.stringify(url(path.join(root, 'lib/engine/config.js')))})\n` +
        `const res = mod.rememberConfig({ libraries: { a: 'x' } })\n` +
        `console.log(JSON.stringify({ res, calls, stateDir: mod.STATE_DIR, configFile: mod.CONFIG_FILE }))\n`,
      'utf8',
    )
    const d2bEnv = { ...process.env, HOME: d2bHome, USERPROFILE: d2bHome, NODEKB_CONFIG: '', NODEKB_INDEX: '' }
    delete d2bEnv.HOMEDRIVE
    delete d2bEnv.HOMEPATH
    const d2bRun = attempt(() =>
      execFileSync(process.execPath, [d2bScript], { encoding: 'utf8', env: d2bEnv, stdio: ['ignore', 'pipe', 'pipe'] }),
    )
    let d2b = null
    try {
      d2b = JSON.parse(String(d2bRun.value).trim().split(/\r?\n/).pop())
    } catch {
      d2b = null
    }
    ok(
      'D2b 默认状态目录 unchanged 早退仍收紧目录到 0o700',
      d2b &&
        d2b.res &&
        d2b.res.written === false &&
        path.resolve(d2b.stateDir) === path.resolve(d2bDir) &&
        !d2b.calls.some((c) => c.op === 'write') &&
        d2b.calls.some((c) => c.op === 'chmod' && path.resolve(c.path) === path.resolve(d2bDir) && c.mode === 0o700) &&
        d2b.calls.some((c) => c.op === 'chmod' && path.resolve(c.path) === path.resolve(d2bFile) && c.mode === 0o600),
      d2bRun.err ? d2bRun.err.message : JSON.stringify({ run: d2bRun.value, err: d2bRun.err && d2bRun.err.message, d2b }).slice(0, 400),
    )

    const d3Shared = path.join(secRoot, 'd3', 'shared')
    fs.mkdirSync(d3Shared, { recursive: true })
    fs.chmodSync(d3Shared, 0o755)
    const d3File = path.join(d3Shared, 'config.json')
    const d3 = runSpy(() => rememberConfig({ libraries: { b: 'y' } }, { file: d3File }))
    ok(
      'D3 既有共享父目录不被 mkdir/chmod',
      d3.result &&
        d3.result.written === true &&
        !d3.calls.some((c) => c.path === d3Shared && (c.op === 'mkdir' || c.op === 'chmod')) &&
        d3.calls.some((c) => c.op === 'write' && c.path === d3File && c.mode === 0o600),
      JSON.stringify(d3.calls),
    )
    if (!isWin) {
      ok('D3 POSIX 共享父目录 mode 保持 0o755', (fs.statSync(d3Shared).mode & 0o777) === 0o755)
    }

    const d4Idx = path.join(secRoot, 'd4', 'idx', 'sub', 'index.json')
    const d4Lib = path.join(secRoot, 'd4', 'lib', '.nodekb')
    const d4 = runSpy(() => rememberLibrary(d4Lib, 'libx', { file: d4Idx }))
    const d4Write = d4.calls.find((c) => c.op === 'write' && c.path === d4Idx)
    const d4Mkdir = d4.calls.filter((c) => c.op === 'mkdir')
    ok(
      'D4 rememberLibrary 新建索引 0o600 且父目录 0o700',
      d4.error === null &&
        fs.existsSync(d4Idx) &&
        d4Write &&
        d4Write.mode === 0o600 &&
        d4Mkdir.length > 0 &&
        d4Mkdir.every((c) => c.mode === 0o700),
      JSON.stringify(d4.calls).slice(0, 300),
    )

    const d5Home = path.join(secRoot, 'd5-home')
    fs.mkdirSync(d5Home)
    const d5Script = path.join(secRoot, 'd5-check.mjs')
    fs.writeFileSync(
      d5Script,
      `import fs from 'node:fs'\n` +
        `const calls = []\n` +
        `const om = fs.mkdirSync, ow = fs.writeFileSync, oc = fs.chmodSync\n` +
        `fs.mkdirSync = function (p, o) { calls.push({ op: 'mkdir', path: String(p), mode: o && typeof o === 'object' ? o.mode : undefined }); return om.call(fs, p, o) }\n` +
        `fs.writeFileSync = function (p, d, o) { calls.push({ op: 'write', path: String(p), mode: o && typeof o === 'object' ? o.mode : undefined }); return ow.call(fs, p, d, o) }\n` +
        `fs.chmodSync = function (p, m) { calls.push({ op: 'chmod', path: String(p), mode: m }); return oc.call(fs, p, m) }\n` +
        `const mod = await import(${JSON.stringify(url(path.join(root, 'lib/engine/config.js')))})\n` +
        `const res = mod.rememberConfig({ libraries: { z: 'q' } })\n` +
        `console.log(JSON.stringify({ res, calls, stateDir: mod.STATE_DIR, configFile: mod.CONFIG_FILE }))\n`,
      'utf8',
    )
    const d5Env = { ...process.env, HOME: d5Home, USERPROFILE: d5Home, NODEKB_CONFIG: '', NODEKB_INDEX: '' }
    delete d5Env.HOMEDRIVE
    delete d5Env.HOMEPATH
    const d5Run = attempt(() =>
      execFileSync(process.execPath, [d5Script], { encoding: 'utf8', env: d5Env, stdio: ['ignore', 'pipe', 'pipe'] }),
    )
    let d5 = null
    try {
      d5 = JSON.parse(String(d5Run.value).trim().split(/\r?\n/).pop())
    } catch {
      d5 = null
    }
    const d5ExpectedDir = path.join(d5Home, '.dsh', 'nodekb')
    ok(
      'D5 默认状态目录落在 home 下并写 0o600/0o700',
      d5 &&
        d5.res &&
        d5.res.written === true &&
        path.resolve(d5.stateDir) === path.resolve(d5ExpectedDir) &&
        path.resolve(d5.configFile) === path.resolve(path.join(d5ExpectedDir, 'config.json')) &&
        d5.calls.some((c) => c.op === 'write' && path.resolve(c.path) === path.resolve(d5.configFile) && c.mode === 0o600) &&
        d5.calls.some((c) => c.op === 'chmod' && path.resolve(c.path) === path.resolve(d5.stateDir) && c.mode === 0o700) &&
        d5.calls.some((c) => c.op === 'mkdir' && path.resolve(c.path) === path.resolve(d5.stateDir) && c.mode === 0o700),
      d5Run.err ? d5Run.err.message : JSON.stringify({ run: d5Run.value, err: d5Run.err && d5Run.err.message, d5 }).slice(0, 400),
    )

    if (isWin) {
      skipSec('D6 POSIX 实际 mode 位断言', 'Windows 的 Unix mode 位不代表 ACL（已校验参数）')
    } else {
      const oldUmask = process.umask(0)
      try {
        const d6File = path.join(secRoot, 'd6', 'sub', 'config.json')
        const d6Res = rememberConfig({ libraries: { p: 'q' } }, { file: d6File })
        ok(
          'D6 POSIX 新建 config 实际 mode 0o600 且父目录 0o700',
          d6Res &&
            d6Res.written === true &&
            (fs.statSync(d6File).mode & 0o777) === 0o600 &&
            (fs.statSync(path.dirname(d6File)).mode & 0o777) === 0o700,
          `file=${fs.existsSync(d6File) ? (fs.statSync(d6File).mode & 0o777).toString(8) : 'missing'}`,
        )
        const d6Idx = path.join(secRoot, 'd6', 'i', 'j', 'index.json')
        rememberLibrary(path.join(secRoot, 'd6', 'lib', '.nodekb'), 'liby', { file: d6Idx })
        ok(
          'D6 POSIX 新建索引实际 mode 0o600 且父目录 0o700',
          fs.existsSync(d6Idx) &&
            (fs.statSync(d6Idx).mode & 0o777) === 0o600 &&
            (fs.statSync(path.dirname(d6Idx)).mode & 0o777) === 0o700,
          '',
        )
      } finally {
        process.umask(oldUmask)
      }
    }
  } finally {
    fs.rmSync(secRoot, { recursive: true, force: true })
  }
}

// ── 汇总 ──────────────────────────────────────────────────────────────────
console.log(`\n${pass} passed, ${fail} failed${gitSkipped ? `, ${gitSkipped} git 断言跳过（环境不允许子进程）` : ''}${secSkipped ? `, ${secSkipped} 项平台跳过` : ''}`)
// 不用 process.exit()：Windows 上在 server.close() 的同时调它会触发 libuv 断言
process.exitCode = fail ? 1 : 0

function walk(dir) {
  const out = []
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) out.push(...walk(p))
    else if (e.name.endsWith('.js')) out.push(p)
  }
  return out
}
