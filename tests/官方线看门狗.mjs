// 官方线连接看门狗冒烟测试 —— 假 WebSocket 造「error 了但 close 不来」的僵尸，看门狗得把重连补上。
// 跑法： node tests/官方线看门狗.mjs

import { 开官方线 } from '../lib/official.js'

let 挂了 = 0
const 报 = (标签, 过, 详情) => { if (!过) 挂了++; console.log(`${过 ? 'PASS' : 'FAIL'}  ${标签}${详情 ? '  :: ' + 详情 : ''}`) }

const 睡 = (ms) => new Promise((r) => setTimeout(r, ms))

// 假 fetch：只够 token 那一步（网关在配置里写死，连() 不会去拉 /gateway）
globalThis.fetch = async (url) => {
  if (String(url).includes('getAppAccessToken')) {
    return { ok: true, status: 200, text: async () => JSON.stringify({ access_token: 't', expires_in: 7200 }) }
  }
  return { ok: true, status: 200, text: async () => '{}' }
}

// 假 WebSocket：close() 什么都不做（模拟 close 事件永远不来）
const 实例 = []
class 假WS {
  constructor(址) {
    this.址 = 址
    this.readyState = 1
    this.听 = new Map()
    实例.push(this)
  }
  addEventListener(类型, 回) {
    if (!this.听.has(类型)) this.听.set(类型, [])
    this.听.get(类型).push(回)
  }
  派(类型, 事) {
    for (const 回 of this.听.get(类型) || []) 回(事 || {})
  }
  send() {}
  close() { /* 故意的：不发 close 事件 */ }
}
globalThis.WebSocket = 假WS

const 日志 = []
const 线 = 开官方线({
  读配置: () => ({ 官方AppID: '1', 官方密钥: 'k', 官方网关: 'wss://假网关/ws' }),
  收一条: async () => {},
  记账: (m) => 日志.push(m),
})

线.启动()
报('启动就建了第一个 WS', 实例.length === 1, `实例=${实例.length}`)

// 模拟：error 来了，close 永远不来（2026-12-14 / 12-21 / 2027-01-01 三次都是这个姿势）
实例[0].派('error')

const 起 = Date.now()
let 等到了 = false
while (Date.now() - 起 < 25000) {
  await 睡(200)
  if (实例.length >= 2) { 等到了 = true; break }
}
报('error 后看门狗补上了重连（25 秒内建出第二个 WS）', 等到了, `实例=${实例.length}`)
报('看门狗有日志', 日志.some((l) => l.includes('看门狗')), 日志.join(' | '))

线.停()
console.log(挂了 ? `\n${挂了} 条红` : '\n全绿')
process.exit(挂了 ? 1 : 0)
