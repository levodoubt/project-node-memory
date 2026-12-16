/**
 * vcs —— DSH 宿主侧的只读 VCS 视图。
 *
 * `kb_vcs_status` 工具与 `/nodekb/api/vcs` 端点共用这里：
 * 组合字段、截断 count、人读 text 只有一份口径，不再各自拼。
 * 真正的 git 读取仍然全部走共享引擎 `lib/engine/vcs.js`（status / history）。
 */

import { status as gitStatus, history as gitHistory } from '../engine/vcs.js'

export const VCS_DEFAULT_COUNT = 5
export const VCS_MAX_COUNT = 50

/**
 * 工具与 HTTP 共用的条数口径：沿用旧 `kb_vcs_status` 的表达式（缺省/非正数回落 5），
 * 正整数原样交给 `gitHistory()` 截到最多 50；HTTP 层已另行校验非法 count 并截到上限。
 */
export function normalizeCount(n) {
  const v = Number(n)
  return v > 0 ? v : VCS_DEFAULT_COUNT
}

/**
 * 结构化 status + 人读 text。
 * 返回字段与旧 `kb_vcs_status` 完全一致：kb/nodekb/repo/error?/last_commit/changed/dirty/kinds/pending/history/text。
 */
export function vcsStatusPayload(lib, count) {
  const n = normalizeCount(count)
  const st = gitStatus(lib.nodekb)
  const out = { kb: lib.name, nodekb: lib.nodekb, ...st, history: [] }
  if (!st.repo) {
    out.text = `库 ${lib.name} 未初始化 git（或系统没有 git）：${st.error}。读取与检索不受影响；要历史快照请 kb_init 重建骨架，或手动 git init ${lib.nodekb}。`
    return out
  }
  out.history = gitHistory(lib.nodekb, n)
  const lines = [`库 ${lib.name}（${lib.nodekb}）`]
  if (out.history.length) {
    lines.push(`最近 ${out.history.length} 条快照:`, ...out.history.map((l) => '  ' + l))
  } else {
    lines.push(`HEAD: ${st.last_commit}`)
  }
  if (st.dirty) lines.push(`未提交改动: ${st.changed} 个文件`, ...(st.pending || []).map((l) => '  ' + l))
  else lines.push('未提交改动: 无')
  out.text = lines.join('\n')
  return out
}

/**
 * 只读历史：同库定位信息 + 与 `gitHistory()` 同源的 history（新的在前）。
 * 非仓库时保留 repo=false 与 error、history 为空（不抛）。
 */
export function vcsLogPayload(lib, count) {
  const n = normalizeCount(count)
  const st = gitStatus(lib.nodekb)
  if (!st.repo) return { kb: lib.name, nodekb: lib.nodekb, repo: false, error: st.error, history: [] }
  return { kb: lib.name, nodekb: lib.nodekb, repo: true, history: gitHistory(lib.nodekb, n) }
}
