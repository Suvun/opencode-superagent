/**
 * 每个工作区一个端口。
 *
 * 为什么不是固定 7419：插件是全局装的，宿主会为**每个打开的目录**各跑一份 setup。
 * 固定端口下只有第一个目录能绑上，其余目录的面板会读到别人的数据（或者干脆没有）。
 * 所以端口由工作区目录派生：同一台机器上不同目录互不相撞，重启后也还是同一个端口。
 *
 * 服务端和面板必须算出同一个数——面板那边直接 import 这个文件，不另外抄一份。
 */

/** 端口区间起点。 */
export const PORT_BASE = 7_419

/** 区间宽度。不同目录落到同一个端口的概率是 1/1000，撞了会有日志提示换端口。 */
export const PORT_SPAN = 1_000

/** 32 位 FNV-1a：只用来把目录稳定地映射到区间内的一个点。 */
export function portForDirectory(directory: string): number {
  let hash = 0x811c9dc5
  for (let i = 0; i < directory.length; i += 1) {
    hash ^= directory.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return PORT_BASE + (hash % PORT_SPAN)
}
