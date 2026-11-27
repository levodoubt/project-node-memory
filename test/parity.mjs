/**
 * parity —— 对拍：JS 移植 vs Python 原实现（同一夹具、同一参数、逐字段比 JSON）。
 *
 * 只在开发期跑（CI 不需要 Python）：`node test/parity.mjs`
 * 夹具库在 test/fixtures/sample/.nodekb（干净库），**跑之前整份复制到系统临时目录**。
 *
 * 为什么要复制：Python 参考实现在「每次解析库后」都尝试自动快照（read/search/diag 都算），
 * 而它没有 JS 这边「库目录必须自己就是仓库根」的护栏——夹具放在仓库里时，它会
 * `git add -A` 把**整个源码仓库**的改动提交成 `autosnap: N 处变更`。踩过两次
 * （1.5.8、1.5.9 期间各有一次），所以把夹具挪出仓库，让它的 git 碰不到源码。
 */

import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parse_library } from '../lib/engine/mdlib.js'
import { cmdRead, cmdSearch, cmdDiag } from '../lib/engine/commands.js'
import { setHidden } from '../lib/engine/hide.js'

const PY = process.env.NODEKB_PYTHON || 'python'
const PY_SRC = process.env.NODEKB_PY_SRC || path.join(import.meta.dirname, '..', '..', 'nodekb')
const FIXTURE = path.join(import.meta.dirname, 'fixtures', 'sample')

// 对拍要本机的 python + nodekb 源码；缺任一就跳过（CI 上没有它们，不该报红）。
if (!fs.existsSync(path.join(PY_SRC, 'kb', '__main__.py'))) {
  console.log(`skip: 找不到 nodekb 源码（NODEKB_PY_SRC=${PY_SRC}）。设好环境变量再跑。`)
  process.exit(0)
}

// 夹具复制到系统临时目录：Python 侧的自动快照就只会动那份拷贝
const WORK = fs.mkdtempSync(path.join(os.tmpdir(), 'nodekb-parity-'))
const FIX = path.join(WORK, 'sample')
fs.cpSync(FIXTURE, FIX, { recursive: true })
const cleanup = () => fs.rmSync(WORK, { recursive: true, force: true })
process.on('exit', cleanup)

// 注意：沙箱里不能开管道捕获子进程输出（spawn 的默认 stdio:'pipe' 会 EPERM），
// 所以把 python 的 stdout 直接写到文件描述符上，再读文件。
const TMP = path.join(WORK, '.parity-out.txt')

function py(args, lib = FIX) {
  const fd = fs.openSync(TMP, 'w')
  try {
    spawnSync(PY, ['-m', 'kb', ...args, '--lib', lib], {
      env: { ...process.env, PYTHONPATH: PY_SRC, PYTHONIOENCODING: 'utf-8' },
      stdio: ['ignore', fd, 'inherit'],
    })
  } finally {
    fs.closeSync(fd)
  }
  return fs.readFileSync(TMP, 'utf8').replace(/\r\n/g, '\n') // python 文本模式把 \n 写成 \r\n
}

function pyJson(args, lib = FIX) {
  return JSON.parse(py([...args, '--json'], lib))
}

const problems = []
const nodes = parse_library(path.join(FIX, '.nodekb'), problems)

let pass = 0
const fails = []

function check(name, a, b) {
  const sa = JSON.stringify(a)
  const sb = JSON.stringify(b)
  if (sa === sb) {
    pass += 1
    return
  }
  fails.push({ name, a: sa, b: sb })
}

function readCase(name, target, opts = {}, pyArgs) {
  const got = cmdRead(nodes, target, opts)
  const expect = pyJson([...pyArgs])
  check(name, expect.text, got.text)
}

// 1.1 起渲染语义与 Python 版分叉：[[node="x"]] 只出链接、[[tscl="x"]] 才展开。
// 所以对拍只保留**结构层**（raw/toc/未命中/maxlen/检索索引/diag 的 error 列表）——
// 这些是「同一份 md 解析出同一棵树」的证据；渲染差异属于有意变更，由 scripts/check.mjs 覆盖。
// raw 模式 Python 不套 {"tid","text"} 外壳，直接比对象
{
  const got = cmdRead(nodes, 'doc:index', { raw: true }).text
  check('read doc:index raw obj', pyJson(['read', 'doc:index', '--raw']), JSON.parse(got))
}

// toc 不套 --json 外壳，直接比文本（去掉 CLI print 的尾部换行）
// 1.5.8 起缺省 parent 由**结构**决定：平铺写的 `<node>` 是并列兄弟（都挂在文件节点下）。
// 2026-11 Python 追平后两侧同构，直接全字段比（含「整支 N 字符」）。
{
  const pyToc = py(['read', 'doc:index', '--toc']).replace(/\s+$/, '')
  const jsToc = cmdRead(nodes, 'doc:index', { toc: true }).text
  check('read doc:index toc', pyToc, jsToc)
  check('toc 头部用「整支」报下沉量（两侧）',
    true, /- doc:index · .*整支 \d+ 字符/.test(pyToc) && /- doc:index · .*整支 \d+ 字符/.test(jsToc))
}

// node 模式：Python 侧含「本节点含 N 个子节」提示且会展开引用 → 只比前言的纯文本前缀
{
  const got = cmdRead(nodes, 'doc:index', { node: true }).text.split('\n\n（本节点含')[0]
  check('node 模式可比前缀', true, got.startsWith('这是 doc 首页的前言'))
}

// 未命中 → 候选列表 + code 2
// 注意：1.4.2 起 JS 侧接受前缀兜底（doc:inde → doc:index），Python 仍严格匹配，
// 这是**有意的分叉**；这里用一个必然不存在的名字测「未命中」语义本身。
{
  const got = cmdRead(nodes, 'doc:nosuch', {})
  const expect = py(['read', 'doc:nosuch']).trim()
  check('read 未命中', expect, got.text)
  check('read 未命中 code', 2, got.code)
}

// 前缀兜底（1.4.2）：两侧都接受前缀唯一命中文件节点（Python 追平后行为一致）
{
  const got = cmdRead(nodes, 'doc:inde', {})
  check('前缀兜底：JS 命中文件节点', true, got.code === 0 && got.text.startsWith('# 工程索引'))
  const pyGot = py(['read', 'doc:inde']).trim()
  check('前缀兜底：Python 命中文件节点（追平）', true, pyGot.startsWith('# 工程索引'))
}

// 整支超上限：1.5.9 起 JS 侧改成「截断 + 续读坐标」，Python 参考实现仍报错。
// 这是有意分叉（这一项不再对拍），只断言 JS 的新契约；细节由 check.mjs 第 18 组覆盖。
{
  const got = cmdRead(nodes, 'root', { maxlen: 10 })
  check('read maxlen 截断 code', 0, got.code)
  check('read maxlen 截断带续读坐标', true, /继续用 offset=\d+/.test(got.text))
}

// search：多词加权 / 中文 2-gram / 兜底
for (const [name, q] of [
  ['search 双语词', 'ABI 结构体'],
  ['search 中文句子', '编译契约怎么保证'],
  ['search 单字词', '坑'],
  ['search 无命中', '不存在zzz'],
  ['search TID 前缀', 'fact'],
]) {
  const expect = pyJson(['search', q, '--limit', '10'])
  const got = cmdSearch(nodes, q, { limit: 10 })
  // 只比索引结果（命中集合与计数）；snippet 是渲染文本，1.1 起必然不同
  check(
    name,
    { total: expect.total, count: expect.count, offset: expect.offset, tids: expect.hits.map((h) => h.tid) },
    { total: got.result.total, count: got.result.count, offset: got.result.offset, tids: got.result.hits.map((h) => h.tid) },
  )
}

// diag：errors 全等；位置型引用两侧都是 warning（Python 追平后一致）
{
  const expect = JSON.parse(py(['diag']))
  const got = cmdDiag(nodes, { problems }).report
  check('diag errors', expect.errors, got.errors)
  check(
    'diag 位置型两侧均为 warning',
    true,
    expect.warnings.some((w) => /位置型/.test(w)) === got.warnings.some((w) => /位置型/.test(w)),
  )
}

// 隐藏节点（1.6.0）：三种载体（`.hidden/`、`{hidden}`、`hidden="true"`）在同一份夹具里，
// 两侧解析出的目录 / 检索 / 直读 / diag 必须同构。夹具复制到 WORK 下另一份，不动 sample。
{
  const HID = path.join(WORK, 'hidden-lib')
  fs.cpSync(FIXTURE, HID, { recursive: true })
  const kbH = path.join(HID, '.nodekb')
  fs.mkdirSync(path.join(kbH, 'todo', '.hidden'), { recursive: true })
  fs.writeFileSync(path.join(kbH, 'todo', '.hidden', '001-old.md'), '# 旧待办\n\n已归档的待办。\n', 'utf8')
  fs.writeFileSync(
    path.join(kbH, 'doc', 'hid.md'),
    '# 隐藏\n\n## 归档段 {hidden}\n\n旧段。\n\n## 现行段\n\n新段。\n\n<node name="facts2" hidden="true">\n\n隐值\n\n</node>\n',
    'utf8',
  )
  const problemsH = []
  const nodesH = parse_library(kbH, problemsH)

  const tocPy = py(['read', 'root', '--toc'], HID).replace(/\s+$/, '')
  check('隐藏：toc 默认两侧同构', tocPy, cmdRead(nodesH, 'root', { toc: true }).text)
  const tocPyH = py(['read', 'root', '--toc', '--hidden'], HID).replace(/\s+$/, '')
  check('隐藏：toc --hidden 两侧同构', tocPyH, cmdRead(nodesH, 'root', { toc: true, includeHidden: true }).text)
  check('隐藏：按 TID 直读两侧同文', py(['read', 'todo:001-old'], HID).trim(), cmdRead(nodesH, 'todo:001-old', {}).text.trim())

  const sPy = pyJson(['search', '已归档的待办', '--limit', '10'], HID)
  const sJs = cmdSearch(nodesH, '已归档的待办', { limit: 10 })
  check('隐藏：检索默认两侧都不命中', sPy.count, sJs.result.count)
  const sPyH = pyJson(['search', '已归档的待办', '--limit', '10', '--hidden'], HID)
  const sJsH = cmdSearch(nodesH, '已归档的待办', { limit: 10, includeHidden: true })
  check('隐藏：检索 --hidden 两侧命中集合一致', sPyH.hits.map((h) => h.tid), sJsH.result.hits.map((h) => h.tid))

  const dPy = JSON.parse(py(['diag'], HID))
  const dJs = cmdDiag(nodesH, { problems: problemsH }).report
  check('隐藏：diag hidden_count 一致', dPy.hidden_count, dJs.hidden_count)
  check('隐藏：diag errors 一致', dPy.errors, dJs.errors)
}

// 目录级归档（1.6.1）：整目录搬进 `.hidden/<目录名>/`。两侧必须看到同一套 TID、
// 同一份目录；并且 JS 归的档 Python 要认，Python 归的档 JS 也要认（落盘格式互通用）。
{
  const mkFold = (name) => {
    const dir = path.join(WORK, name)
    fs.cpSync(FIXTURE, dir, { recursive: true })
    const kb = path.join(dir, '.nodekb')
    const sub = path.join(kb, 'handover', 'sub')
    fs.mkdirSync(path.join(sub, '.hidden'), { recursive: true })
    fs.mkdirSync(path.join(sub, 'plans', '2025'), { recursive: true })
    fs.writeFileSync(path.join(kb, 'handover', 'README.md'), '# 交接\n\n导航。\n', 'utf8')
    fs.writeFileSync(path.join(sub, '00-main.md'), '# 主\n\n甲。\n', 'utf8')
    fs.writeFileSync(path.join(sub, '.hidden', 'old.md'), '# 旧\n\n乙。\n', 'utf8')
    fs.writeFileSync(path.join(sub, 'plans', '2025', 'x.md'), '# X\n\n丙。\n', 'utf8')
    return { dir, kb }
  }
  // 用 Python API 跑一段操作（沙箱里不能用管道抓子进程输出，所以脚本只看退出码）
  const pyOp = (code, args) => {
    const f = path.join(WORK, '_op.py')
    fs.writeFileSync(f, code, 'utf8')
    const r = spawnSync(PY, [f, ...args], {
      env: { ...process.env, PYTHONPATH: PY_SRC, PYTHONIOENCODING: 'utf-8' },
      stdio: ['ignore', 'inherit', 'inherit'],
    })
    if (r.status !== 0) throw new Error(`python 操作失败（退出码 ${r.status}）:\n${code}`)
  }
  const OP = `
import sys
from kb import mdlib, hide
kb = sys.argv[1]
kind = sys.argv[2]
target = sys.argv[3] if len(sys.argv) > 3 else 'handover:sub'
res = hide.set_hidden(kb, mdlib.parse_library(kb), target, kind == 'hide')
assert res['kind'] == 'folder', res
`

  const A = mkFold('folder-lib')
  const nodesA = parse_library(A.kb, [])
  check('目录归档：归档前 toc 两侧同构', py(['read', 'root', '--toc'], A.dir).replace(/\s+$/, ''),
    cmdRead(nodesA, 'root', { toc: true }).text)

  // JS 归的档，Python 读出来必须同构
  const resA = setHidden({ nodekb: A.kb, nodes: nodesA }, 'handover:sub', true)
  check('目录归档：JS 侧返回 folder', 'folder', resA.kind)
  const nodesA2 = parse_library(A.kb, [])
  check('目录归档：JS 归档后 toc 两侧同构', py(['read', 'root', '--toc'], A.dir).replace(/\s+$/, ''),
    cmdRead(nodesA2, 'root', { toc: true }).text)
  check('目录归档：JS 归档后 toc --hidden 两侧同构', py(['read', 'root', '--toc', '--hidden'], A.dir).replace(/\s+$/, ''),
    cmdRead(nodesA2, 'root', { toc: true, includeHidden: true }).text)
  check('目录归档：归档里的文件级归档按 TID 直读同文', py(['read', 'handover:sub:old'], A.dir).trim(),
    cmdRead(nodesA2, 'handover:sub:old', {}).text.trim())
  const dPyA = JSON.parse(py(['diag'], A.dir))
  check('目录归档：JS 归档后 diag hidden_count 一致', dPyA.hidden_count, cmdDiag(nodesA2, {}).report.hidden_count)
  check('目录归档：JS 归档后 diag errors 一致', dPyA.errors, cmdDiag(nodesA2, {}).report.errors)

  // Python 归的档，JS 读出来必须同构；再让 Python 恢复，JS 也要跟上
  const B = mkFold('folder-lib-py')
  pyOp(OP, [B.kb, 'hide'])
  const nodesB = parse_library(B.kb, [])
  check('目录归档：Python 归档后 toc 两侧同构（--hidden）', py(['read', 'root', '--toc', '--hidden'], B.dir).replace(/\s+$/, ''),
    cmdRead(nodesB, 'root', { toc: true, includeHidden: true }).text)
  pyOp(OP, [B.kb, 'show'])
  const nodesB2 = parse_library(B.kb, [])
  check('目录归档：Python 恢复后 toc 两侧同构', py(['read', 'root', '--toc'], B.dir).replace(/\s+$/, ''),
    cmdRead(nodesB2, 'root', { toc: true }).text)
  check('目录归档：Python 恢复后嵌套 .hidden 仍在', true,
    fs.existsSync(path.join(B.kb, 'handover', 'sub', '.hidden', 'old.md')))

  // 原路径恢复 + 嵌套两层 .hidden 的拒绝对两侧都成立
  const C = mkFold('folder-lib-origin')
  setHidden({ nodekb: C.kb, nodes: parse_library(C.kb, []) }, 'handover:sub', true)
  pyOp(OP, [C.kb, 'show', 'handover/sub'])  // 原路径（不是 .hidden/ 里的位置）
  check('目录归档：按原路径恢复后 toc 两侧同构', py(['read', 'root', '--toc'], C.dir).replace(/\s+$/, ''),
    cmdRead(parse_library(C.kb, []), 'root', { toc: true }).text)
  pyOp(OP, [C.kb, 'hide', 'handover:sub:plans:2025'])
  pyOp(OP, [C.kb, 'hide', 'handover:sub:plans'])
  let jsRejected = false
  try {
    setHidden({ nodekb: C.kb, nodes: parse_library(C.kb, []) }, 'handover:sub:plans:2025', false)
  } catch (e) {
    jsRejected = /在归档目录内部/.test(String(e.message))
  }
  let pyRejected = false
  try {
    pyOp(OP, [C.kb, 'show', 'handover:sub:plans:2025'])
  } catch {
    pyRejected = true
  }
  check('目录归档：嵌套两层 .hidden 内层恢复两侧都拒', true, jsRejected && pyRejected)
}

if (fails.length === 0) {
  fs.writeFileSync(path.join(import.meta.dirname, '.parity-fails.txt'), 'ALL OK\n')
  console.log(`parity OK: ${pass}/${pass}`)
} else {
  const lines = [`parity FAIL: ${pass} ok, ${fails.length} bad`]
  for (const f of fails) lines.push(`\n--- ${f.name}\npy: ${f.a}\njs: ${f.b}`)
  fs.writeFileSync(path.join(import.meta.dirname, '.parity-fails.txt'), lines.join('\n'))
  console.log(`parity FAIL: ${pass} ok, ${fails.length} bad (see test/.parity-fails.txt)`)
  process.exitCode = 1
}
