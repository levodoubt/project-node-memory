/**
 * hide —— 把节点「归档」（标成隐藏）或取消归档。
 *
 * 三种节点各用各的载体（与解析器同一套语法）：
 *   - `## 标题` 段节点   → 标题末尾加 / 去 ` {hidden}`
 *   - `<node …>` 显式节点 → 开标签加 / 去 `hidden="true"`
 *   - 文件节点           → 整份 md 移进 / 移出同目录的 `.hidden/`（TID 不变）
 *
 * 只改标记，不搬家、不改 TID：归档的意义就是「它还在、引用不悬空，只是不再陈列」。
 * 父节点隐藏导致的不可见不在这里处理——那要改父节点，工具层会给出提示。
 */

import fs from 'node:fs'
import path from 'node:path'
import { HIDDEN_SUFFIX, hiddenAttr } from './mdlib.js'

function fail(msg) {
  throw new Error(msg)
}

function splitAll(raw) {
  return raw.split(/\r\n|\n|\r/)
}

function eolOf(raw) {
  return raw.includes('\r\n') ? '\r\n' : '\n'
}

/** 节点 source 里存的是「绝对路径#L1-L22」 */
function fileOf(node) {
  return String(node.source || '').split('#')[0]
}

function relOf(lib, abs) {
  return path.relative(lib.nodekb, abs).split(path.sep).join('/')
}

function lineOf(node) {
  const m = /#L(\d+)/.exec(node.source || '')
  return m ? Number(m[1]) : 0
}

/** 段节点：在标题行末尾加 / 去 `{hidden}` */
function toggleSection(lib, node, hidden) {
  const abs = fileOf(node)
  const raw = fs.readFileSync(abs, 'utf8')
  const eol = eolOf(raw)
  const lines = splitAll(raw)
  const at = lineOf(node) - 1
  if (at < 0 || at >= lines.length || !/^\s{0,3}#{2}\s/.test(lines[at])) {
    fail(`无法定位段标题（${relOf(lib, abs)} 第 ${at + 1} 行）；文件可能已被改动，先 kb_read 重看`)
  }
  const line = lines[at]
  const has = HIDDEN_SUFFIX.test(line)
  if (hidden) {
    if (has) fail(`「${node.tid}」已经是隐藏段（标题里就带 {hidden}）`)
    lines[at] = line.replace(/\s+$/, '') + ' {hidden}'
  } else {
    if (!has) fail(`「${node.tid}」的标题里没有 {hidden}；它若不可见是被父节点带隐藏的，先取消父节点`)
    lines[at] = line.replace(HIDDEN_SUFFIX, '')
  }
  fs.writeFileSync(abs, lines.join(eol), 'utf8')
  return { rel: relOf(lib, abs), abs, tid: node.tid, kind: 'section', hidden }
}

/** 显式节点：在 `<node …>` 开标签上加 / 去 `hidden="true"` */
function toggleNode(lib, node, hidden) {
  const abs = fileOf(node)
  const raw = fs.readFileSync(abs, 'utf8')
  const eol = eolOf(raw)
  const lines = splitAll(raw)
  const at = lineOf(node) - 1
  if (at < 0 || at >= lines.length || !/^\s*<node\b/.test(lines[at])) {
    fail(`无法定位 <node> 开标签（${relOf(lib, abs)} 第 ${at + 1} 行）；文件可能已被改动，先 kb_read 重看`)
  }
  const line = lines[at]
  const gt = line.indexOf('>')
  if (gt < 0) fail(`第 ${at + 1} 行的 <node> 开标签不完整，先手动修好`)
  const head = line.slice(0, gt)
  const tail = line.slice(gt)
  const attrRe = /\s+hidden\s*=\s*("[^"]*"|'[^']*')/
  if (hidden) {
    if (hiddenAttr((/\bhidden\s*=\s*("([^"]*)"|'([^']*)')/.exec(line) || [])[2] ?? '')) {
      fail(`「${node.tid}」已经是隐藏节点（开标签里就带 hidden="true"）`)
    }
    if (attrRe.test(head)) {
      lines[at] = head.replace(attrRe, ' hidden="true"') + tail
    } else {
      lines[at] = head + ' hidden="true"' + tail
    }
  } else {
    if (!attrRe.test(head)) {
      fail(`「${node.tid}」的开标签里没有 hidden 属性；它若不可见是被父节点带隐藏的，先取消父节点`)
    }
    lines[at] = head.replace(attrRe, '') + tail
  }
  fs.writeFileSync(abs, lines.join(eol), 'utf8')
  return { rel: relOf(lib, abs), abs, tid: node.tid, kind: 'node', hidden }
}

/** 文件节点：整份文件移进 / 移出同目录的 `.hidden/` */
function toggleFile(lib, node, hidden) {
  if (!fileOf(node)) fail(`「${node.tid}」没有文件路径信息，无法做文件级归档`)
  const abs = path.normalize(fileOf(node))
  if (!fs.existsSync(abs)) fail(`文件不存在: ${relOf(lib, abs)}`)
  const dir = path.dirname(abs)
  const name = path.basename(abs)
  const inArchive = path.basename(dir) === '.hidden'
  if (hidden) {
    if (inArchive) fail(`「${node.tid}」已经是归档文件（就在 .hidden/ 里）`)
    const hd = path.join(dir, '.hidden')
    const dest = path.join(hd, name)
    if (fs.existsSync(dest)) fail(`归档目录里已有同名文件: ${relOf(lib, dest)}（先手动处理，避免覆盖）`)
    fs.mkdirSync(hd, { recursive: true })
    fs.renameSync(abs, dest)
    return { rel: relOf(lib, dest), abs: dest, tid: node.tid, kind: 'file', hidden: true, moved: `${relOf(lib, abs)} → ${relOf(lib, dest)}` }
  }
  if (!inArchive) fail(`「${node.tid}」不在 .hidden/ 里；它若不可见是被父节点带隐藏的，先取消父节点`)
  const dest = path.join(path.dirname(dir), name)
  if (fs.existsSync(dest)) fail(`上级目录已有同名文件: ${relOf(lib, dest)}（先手动处理，避免覆盖）`)
  fs.renameSync(abs, dest)
  return { rel: relOf(lib, dest), abs: dest, tid: node.tid, kind: 'file', hidden: false, moved: `${relOf(lib, abs)} → ${relOf(lib, dest)}` }
}

/**
 * @param {{nodekb:string, nodes:Map}} lib 已打开的库
 * @param {string} target 节点 TID（文件 / 段 / `<node>` 均可），或库内相对路径
 * @param {boolean} hidden true = 归档，false = 取消归档
 * @returns {{rel:string, abs:string, tid:string, kind:string, hidden:boolean, moved?:string}}
 */
export function setHidden(lib, target, hidden) {
  const t = String(target || '').trim()
  if (!t) fail('target 必填：节点 TID（文件、`##` 段、`<node>` 都可以），或库内相对路径（.md）')
  let node = lib.nodes.get(t)
  if (!node) {
    const looksPath = /\.md$/i.test(t) || t.includes('/') || t.includes('\\')
    if (!looksPath) fail(`库里没有节点「${t}」。kb_read mode=toc 可查 TID。`)
    const abs = path.resolve(lib.nodekb, t)
    node = [...lib.nodes.values()].find((n) => n.kind === 'file' && path.normalize(fileOf(n)) === abs)
    if (!node) fail(`库里没有这个文件节点: ${relOf(lib, abs)}`)
  }
  if (node.kind === 'folder' || node.kind === 'root') {
    fail(`「${node.tid}」是${node.kind === 'root' ? '库根' : '文件夹'}节点，不能单独归档；归档里面的文件（搬进 .hidden/）或段/<node> 即可`)
  }
  if (hidden) {
    if (node.hidden_self) fail(`「${node.tid}」已经是隐藏节点`)
    if (node.hidden) fail(`「${node.tid}」因为父节点隐藏而不可见；要把它单独归档，先取消父节点的隐藏`)
  } else {
    if (node.hidden_self === false && node.hidden) {
      fail(`「${node.tid}」因为父节点隐藏而不可见；要恢复它得先取消父节点的隐藏`)
    }
    if (!node.hidden) fail(`「${node.tid}」本来就不是隐藏节点`)
  }
  if (node.kind === 'section') return toggleSection(lib, node, hidden)
  if (node.kind === 'file') return toggleFile(lib, node, hidden)
  if (node.kind === 'node') return toggleNode(lib, node, hidden)
  fail(`不认识的节点类型: ${node.kind}`)
}
