/**
 * QQ 官方机器人（qq-official）协议层 —— 自家 fork 的第一个「自己完善」增量。
 *
 * 为什么单独一个文件：OneBot 线是「HTTP 轮询 + QQ 号」，官方线是「WS 推送 + openid」，
 * 两边的形状差得远。把官方线关在这里，host.js 只认两个口子：
 *   收 —— 收一条(条, 行)      （跟轮询泵里那条一模一样的形状，下游过滤/投递全复用）
 *   发 —— 发(行, 文字, 图们)  （返回 [{action, ok, 数据}]，跟 OneBot 的 发一个 同形）
 *
 * 协议依据（两份都是 MIT，我只抄「协议形状」，代码自己写）：
 *   · arrow1031-dev/dsh-qq-bot 的 lib/transport/adapters/qq-official.mjs（0.12.7，在我们这台机器上真跑通过）
 *   · dsh-bot-gateway 的 lib/adapters/qqofficial.js（456 行，紧凑版）
 *
 * 与 OneBot 线的硬差别（以后自己别忘）：
 *   1. 下行只有 msg_type 0(文本)/2(markdown)/6(输入中)/7(富媒体)，**没有 at 段**；
 *   2. 图片必须先 POST /v2/{users|groups}/{id}/files 换 file_info，再 msg_type=7 带 media.file_info；
 *      直传 file_data 按官方软限走 20MB（base64 也算在里面；超了官方会降级成文件卡）；
 *   3. 被动回复窗：收到一条消息起 5 分钟 / 同一 msg_id 最多 5 条（msg_id + 递增 msg_seq）；
 *      窗外官方**可能**不收（要「主动消息」权限），发不出去时我们把 API 的原话带回来，不装死；
 *   4. ID 全是 openid 字符串（user_openid / group_openid / member_openid），**不是 QQ 号、也反查不了**。
 */

import { readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const 默认网关 = 'wss://api.sgroup.qq.com/websocket'
const 默认主动图 = 'https://api.bot.qq.com'
const 沙箱图 = 'https://sandbox.api.sgroup.qq.com'

// 群 @ 消息(1<<25) + 单聊消息(1<<26) —— 官方线里这两档才收得到人说的话
const 默认intents = (1 << 25) | (1 << 26)

const 文字每块 = 500          // 官方 content 上限 500 字
const 被动条数 = 5            // 一个 msg_id 最多回 5 条
const 被动分钟 = 5            // 被动回复窗 5 分钟
// ⭐ 2026-11-18（主人报「>5MB 传不到」）：原来保守设 5MB。查官方文档「富媒体消息概述」——
//    图片（file_type=1，png/jpg）**软限 20MB、硬限 200MB**，「超过软限制会降级为文件类型上传，
//    超过硬限制会报错」。我们走 file_data 整传（base64），POST 体会膨胀约 1.33 倍，
//    所以上限取官方软限 20MB（body ≈ 27MB，传图那条已给 60 秒），超 20MB 交给官方降级成文件卡。
const 图上限 = 20 * 1024 * 1024

const 字 = (v) => (v == null ? '' : String(v))
const 短号 = (id) => (字(id).length > 10 ? 字(id).slice(-8) : 字(id))

// ⭐ 2026-11-01（主人报「@用户 与引用消息都只剩一个 @」）：官方把 @ 写进正文时只留一个 ID 占位
//    （全量模式 `<@成员member_openid>`，@全体 = `<@all>`），**昵称在 mentions 字段**；
//    引用消息（message_type=103）正文是空的，被引用的人与内容全在 msg_elements。这两处以前整根没读。
const 名表路径 = () => join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'qq-bridge-names.json')
const 原始路径 = () => join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'qq-bridge-raw.jsonl')

function 读名表() {
  try {
    const 表 = JSON.parse(readFileSync(名表路径(), 'utf8'))
    return 表 && typeof 表 === 'object' && !Array.isArray(表) ? 表 : {}
  } catch { return {} }
}

function 存名表(表) {
  try {
    const 条 = Object.entries(表 || {}).slice(-800)
    writeFileSync(名表路径(), JSON.stringify(Object.fromEntries(条)) + String.fromCharCode(10))
  } catch { /* 写不进去就算了，不影响收消息 */ }
}

/** 把 User 形状（mentions 里的、element.author 里的、说话人自己）折进称呼表 */
export function 收称呼(用户们, 称呼表 = {}) {
  const 列 = Array.isArray(用户们) ? 用户们 : [用户们]
  for (const u of 列) {
    if (!u || typeof u !== 'object') continue
    const 名 = 字(u.username).trim()
    if (!名) continue
    for (const k of ['member_openid', 'user_openid', 'id', 'union_openid']) {
      const v = 字(u[k]).trim()
      if (v) 称呼表[v] = 名
    }
  }
  return 称呼表
}

/** 结构化卡片（ark_data）→ 一句人话 */
function 卡片一句(卡) {
  if (!卡 || typeof 卡 !== 'object') return ''
  const 域 = 卡.fields && typeof 卡.fields === 'object' ? 卡.fields : {}
  const 题 = 字(域.title || 域.desc || 域.prompt || 卡.prompt).trim()
  const 类 = 字(卡.ark_name || 域.tag || 域.source).trim()
  return '〔卡片' + (类 ? '：' + 类 : '') + (题 ? ' ' + 题 : '') + '〕'
}

/** 元素里带的附件（引用 / 聊天记录里的图）—— 平铺出来，跟本条附件一起取 */
function 元素附件(元素们, 出 = []) {
  for (const e of Array.isArray(元素们) ? 元素们 : []) {
    if (!e || typeof e !== 'object') continue
    if (Array.isArray(e.attachments)) for (const a of e.attachments) 出.push(a)
    if (Array.isArray(e.msg_elements)) 元素附件(e.msg_elements, 出)
  }
  return 出
}

/** msg_elements[]（引用 103 / 聊天记录 102 / 卡片 3）→ 若干行「↩ 引用〔谁〕：内容」 */
function 元素行(元素们, 称呼表, 层 = 0) {
  const 出 = []
  for (const e of Array.isArray(元素们) ? 元素们 : []) {
    if (!e || typeof e !== 'object') continue
    const 型 = Number(e.message_type)
    const 作者 = e.author || {}
    const 号 = 字(作者.member_openid || 作者.user_openid || 作者.id)
    // ⭐ 2026-11-01：元素里的人没带昵称（引用机器人自己的消息时常见）就查称呼表
    const 名 = 字(作者.username).trim() || 字(称呼表[号]).trim() || (号 ? '某人' + 短号(号) : '某人')
    const 标 = 型 === 102 ? '聊天记录' : 型 === 3 ? '卡片' : '引用'
    const 身 = 剥提及(e.content, 称呼表) || 卡片一句(e.ark_data)
    const 图数 = Array.isArray(e.attachments)
      ? e.attachments.filter((a) => 字(a && a.content_type).toLowerCase().startsWith('image')).length
      : 0
    if (身 || 图数) {
      出.push('　'.repeat(层) + '↩ ' + 标 + '〔' + 名 + '〕' + (身 ? '：' + 身 : '')
        + (图数 ? '（还带了 ' + 图数 + ' 张图）' : ''))
    }
    if (Array.isArray(e.msg_elements) && e.msg_elements.length) 出.push(...元素行(e.msg_elements, 称呼表, 层 + 1))
  }
  return 出
}

/** 正文里把 <@openid> / <@!openid> / <@all> 换成人看得懂的写法（官方把「@机器人」本身剥掉了） */
export function 剥提及(正文, 称呼表 = {}) {
  return 字(正文)
    .replace(/<@!?([^>\s]+)>/g, (_全, id) => {
      if (id === 'all') return '@全体成员'
      const 名 = 称呼表[id]
      return 名 ? '@' + 名 : '@某人'
    })
    .replace(/^\s+/, '')
    .trim()
}

/**
 * ⭐ 2026-11-26（主人报「套娃只有标题没有内容」「图文都有的也不正确」）：
 *   官方把「合并转发的聊天记录」（message_type=102）整份**渲染成一段纯文本**塞在 content 里，
 *   **不给 attachments、不给 msg_elements、不给 ark_data**。实测一条 102 事件的顶层字段只有
 *   author / content / group_id / group_openid / id / message_scene / message_type / timestamp。
 *   形状长这样（[xxx的聊天记录] 的标题不固定，有的是「群聊的聊天记录」，有的是「某人的聊天记录」）：
 *
 *     [群聊的聊天记录]
 *     === 消息 1 ===
 *     [消息内容] [文件]蓝色星元反虚化v1.0.1.1.rar
 *     [发送者] 紫幽
 *
 *     === 消息 2 ===
 *     [发送者] 紫幽
 *     [附件1] 类型:图片 文件名:B1439418… 尺寸:722x180 大小:12.2KB URL:https://multimedia.nt.qq.com.cn/download?…
 *
 *   以前这段整根没读（本文件只把 content 当纯文本），所以落到正文里就剩一个标题 —— 正文和
 *   图片全丢。这里把它掰回结构；图 URL（带时效 rkey）交给下游 取图字节 正常下载。
 *   解析不出来就返回 null，调用方照旧当纯文本用 —— 不会比现在更糟。
 */
export function 解析聊天记录(文字) {
  const 原 = 字(文字)
  if (!原) return null
  const 行们 = 原.split('\n')
  const 首 = (行们[0] || '').trim()
  // 必须有「[标题]」开头 + 至少一个「=== 消息 N ===」，否则不算聊天记录
  if (!/^\[[^\]]+\]$/.test(首) || !/^===\s*消息\s*\d+\s*===$/m.test(原)) return null
  const 条们 = []
  let 当前 = null
  for (const 行 of 行们.slice(1)) {
    const t = 行.trim()
    const 序 = t.match(/^===\s*消息\s*(\d+)\s*===$/)
    if (序) {
      if (当前) 条们.push(当前)
      当前 = { 序: Number(序[1]), 内容: '', 发送者: '', 类型: '', 附件们: [] }
      continue
    }
    if (!当前) continue
    const 内容 = t.match(/^\[消息内容\]\s?([\s\S]*)$/)
    if (内容) { 当前.内容 = 内容[1].trim(); continue }
    const 谁 = t.match(/^\[发送者\]\s*(.*)$/)
    if (谁) { 当前.发送者 = 谁[1].trim(); continue }
    const 型 = t.match(/^\[消息类型\]\s*(.*)$/)
    if (型) { 当前.类型 = 型[1].trim(); continue }
    const 附 = t.match(/^\[附件\s*(\d+)\]\s*(.*)$/)
    if (附) { 当前.附件们.push(拆附件(附[2])); continue }
    // 「摘要: [聊天记录]」这种（卡片套卡片）当正文用
    if (/^摘要\s*:/.test(t) && !当前.内容) { 当前.内容 = t.replace(/^摘要\s*:\s*/, '').trim(); continue }
    // 认不出的**普通文字行**并进正文 —— 官方若把某条的多行正文原样留着，别当空行丢掉。
    // 但 `[标签]` 形状的行不管（那多半是 `[图片]`/`[卡片消息]` 这类占位标签，不是正文）。
    if (t && !/^\[[^\]]*\]$/.test(t) && !/^-{2,}$/.test(t)) {
      当前.内容 = 当前.内容 ? 当前.内容 + String.fromCharCode(10) + t : t
      continue
    }
  }
  if (当前) 条们.push(当前)
  if (!条们.length) return null
  return { 标题: 首.slice(1, -1).trim(), 条们 }
}

/** 拆一行「类型:图片 文件名:xxx 尺寸:1092x669 大小:140.6KB URL:https://…」（文件名里可能有空格，所以按键位切） */
function 拆附件(文) {
  const 出 = { 类型: '', 文件名: '', 尺寸: '', 大小: '', 网址: '' }
  const 键们 = ['类型', '文件名', '尺寸', '大小', 'URL']
  const 位们 = []
  for (const 键 of 键们) {
    // URL 是大写，其余中文；统一不区分大小写找「键:」
    const m = new RegExp('(?:^|\\s)' + 键 + ':', 'i').exec(文)
    // 头 = 这个键位（含前面那个空格）的起处，用来当「上一段值的终点」；起 = 值本身开始处
    if (m) 位们.push({ 键: 键 === 'URL' ? '网址' : 键, 头: m.index, 起: m.index + m[0].length })
  }
  位们.sort((a, b) => a.头 - b.头)
  for (let i = 0; i < 位们.length; i += 1) {
    const 止 = i + 1 < 位们.length ? 位们[i + 1].头 : undefined
    出[位们[i].键] = 文.slice(位们[i].起, 止).trim()
  }
  return 出
}

/** 官方事件 → 段（text/image/record/file），跟 OneBot 那条的段形状对齐，好让下游 条转片段 直接吃 */
export function 官方事件转段(内容, 附件们, 称呼表 = {}, 提及们 = null, 元素们 = null, 卡 = null) {
  const 称呼 = 收称呼(提及们, { ...(称呼表 || {}) })
  const 段们 = []
  const 文 = 剥提及(内容, 称呼)
  // ⭐ 2026-11-26：合并转发的聊天记录（102）掰回结构 —— 文字一行一句，图变成真图段
  const 记 = 解析聊天记录(文)
  if (记) {
    const 行们 = [...元素行(元素们, 称呼), '[' + 记.标题 + ' · 共 ' + 记.条们.length + ' 条]']
    const 图段们 = []
    for (const b of 记.条们) {
      const 谁 = b.发送者 || '某人'
      const 附注 = []
      let 有图的 = 0
      for (const a of b.附件们) {
        const 息 = [a.文件名, a.尺寸, a.大小].filter(Boolean).join(' ')
        const 类 = a.类型 || '附件'
        if (类 === '图片') {
          if (/^https?:/i.test(a.网址)) { 图段们.push({ type: 'image', data: { url: a.网址, file: a.网址 } }); 有图的 += 1 }
          else 附注.push('〔图片' + (息 ? '：' + 息 : '') + '（没给取图地址）〕')
          continue
        }
        // 视频/语音/文件：只报个名字与大小，不真去取（与 OneBot 那条的口径一致）
        附注.push('〔' + 类 + (息 ? '：' + 息 : '') + '〕')
      }
      const 身 = [b.内容, ...附注].filter(Boolean).join(' ')
      const 图说 = 有图的 ? '（+' + 有图的 + ' 张图）' : ''
      行们.push(谁 + '：' + (身 ? 身 + 图说 : (图说 || '（空消息）')))
    }
    段们.push({ type: 'text', data: { text: 行们.join(String.fromCharCode(10)) } })
    for (const 图 of 图段们) 段们.push(图)
  } else {
    const 正 = [文, 文 ? '' : 卡片一句(卡)].filter(Boolean).join(' ')
    const 头 = [...元素行(元素们, 称呼), 正].filter(Boolean).join(String.fromCharCode(10))
    if (头) 段们.push({ type: 'text', data: { text: 头 } })
  }
  for (const 附件 of Array.isArray(附件们) ? 附件们 : []) {
    const 型 = 字(附件 && 附件.content_type).toLowerCase()
    const 址 = 字(附件 && 附件.url)
    if (型.startsWith('image')) {
      if (址) 段们.push({ type: 'image', data: { url: 址, file: 址 } })
      continue
    }
    if (型 === 'voice') {
      const 音址 = 字(附件.voice_wav_url) || 址
      if (音址) 段们.push({ type: 'record', data: { url: 音址, text: 字(附件.asr_refer_text) } })
      continue
    }
    if (型.startsWith('video')) { if (址) 段们.push({ type: 'video', data: { url: 址 } }); continue }
    if (址) 段们.push({ type: 'file', data: { name: 字(附件.filename), url: 址 } })
  }
  return 段们
}

function 切块(文字, 每块) {
  const 行们 = 字(文字).split('\n')
  const 出 = []
  let 当前 = ''
  for (const 行 of 行们) {
    if (当前 && 当前.length + 行.length + 1 > 每块) { 出.push(当前); 当前 = '' }
    if (行.length > 每块) {
      // 单行超长：硬切
      let 剩 = 行
      while (剩.length > 每块) { 出.push(剩.slice(0, 每块)); 剩 = 剩.slice(每块) }
      当前 = 剩
      continue
    }
    当前 = 当前 ? 当前 + '\n' + 行 : 行
  }
  if (当前) 出.push(当前)
  return 出.filter((x) => x !== '')
}

/**
 * 开一条官方线。
 * @param {object} 参数
 * @param {() => object} 参数.读配置   每次要用配置时现读（主人改配置不用重启）
 * @param {(条, 行) => Promise<void>} 参数.收一条  入站回调：条=OneBot 形状、行=命中的绑定行
 * @param {(msg: string) => void} 参数.记账
 * @returns {{ 启动: Function, 停: Function, 状态: Function, 发: Function, 窗: Function }}
 */
export function 开官方线({ 读配置, 收一条, 记账 = () => {} }) {
  const 日志 = (m) => 记账('[官方线] ' + m)

  let 网 = null                 // WebSocket
  let 心跳 = null
  let 序列 = null               // 最近一个 s
  let 停着 = false
  let 重连毫秒 = 1000
  let 重连计时 = null
  let 态 = 'starting'
  let 态说 = '初始化中'
  let token = ''
  let token到 = 0
  let 认身计时 = null           // ⭐ 2026-10-30：IDENTIFY 之后等 READY 的看门狗
  let 认过身 = false
  let 名表 = {}                 // ⭐ 2026-11-01：openid → 昵称（学来的，落在 qq-bridge-names.json）
  let 名表计时 = null
  let 自己的id = ''             // ⭐ 2026-11-01：READY 里那个 self —— 群里 @ 我时正文里就是它
  let 自己名 = '汐'
  let 心跳间隔 = 30000
  let 最近收包 = 0              // ⭐ 2027-01-01：最近收到一帧的时间（看门狗判活）
  let 看门计时 = null           // ⭐ 2027-01-01：连接看门狗（态不对/心跳断就补排重连）
  let 连中 = false              // ⭐ 2027-01-01：一次 连() 正在跑（拿网关/建 WS），看门狗别插一脚

  /** 名表存盘：攒 3 秒写一次，别每来一条消息都写盘 */
  function 排存名表() {
    if (名表计时) return
    名表计时 = setTimeout(() => { 名表计时 = null; 存名表(名表) }, 3000)
    if (名表计时.unref) 名表计时.unref()
  }

  let 原始档 = []                 // ⭐ 2026-11-01：最近 50 条原始事件（@/引用 出岔子时，看官方到底推了什么）
  function 记原始(事件名, 体) {
    try {
      原始档.push(JSON.stringify({ 时间: new Date().toISOString(), 事件: 事件名, 体 }).slice(0, 20000))
      if (原始档.length > 50) 原始档 = 原始档.slice(-50)
      writeFileSync(原始路径(), 原始档.join(String.fromCharCode(10)) + String.fromCharCode(10))
    } catch { /* 记不下就算了，不影响收消息 */ }
  }

  const 窗 = new Map()          // chatId -> { msgId, 到, 已用 }
  const 收过 = new Set()        // 事件去重（event id）

  function 换态(s, 说) {
    if (态 !== s || 态说 !== 说) 日志(`状态 ${s}：${说}`)
    态 = s
    态说 = 说
  }

  function 图们() {
    const 配置 = 读配置() || {}
    const 沙箱 = 配置.官方沙箱 === true
    return {
      配置,
      沙箱,
      接口: 沙箱 ? 沙箱图 : (字(配置.官方接口) || 默认主动图),
      网关: 字(配置.官方网关),
      appid: 字(配置.官方AppID),
      密钥: 字(配置.官方密钥),
      intents: Number.isFinite(Number(配置.官方intents)) && Number(配置.官方intents) > 0 ? Number(配置.官方intents) : 默认intents,
    }
  }

  async function 取token(强制 = false) {
    const { appid, 密钥, 接口, 沙箱 } = 图们()
    if (!appid || !密钥) throw new Error('官方线还没配 AppID / 密钥')
    if (!强制 && token && Date.now() < token到) return token
    const 址 = (沙箱 ? 沙箱图 : 接口) + '/app/getAppAccessToken'
    // ⭐ 2026-10-30（实测，两次对照）：appId 发成 JSON **数字**会一直吃
    //    HTTP 400 {"code":100002,"message":"internal err"}；发成**字符串**才拿得到 token。
    //    （旧注释「官方要数字型」是我猜的，错了 —— 这个错让我们卡了半小时。）
    //    重试 3 次是给网络抖动留的余地，隔 0.8s / 1.6s。
    let 最后错 = null
    for (let 试 = 0; 试 < 3; 试 += 1) {
      try {
        const 回 = await fetch(址, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ appId: 字(appid), clientSecret: 字(密钥) }),
          signal: AbortSignal.timeout(10000),
        })
        const 文 = await 回.text()
        if (!回.ok) throw new Error(`取 access_token 失败 HTTP ${回.status}：${文.slice(0, 200)}`)
        let 数据 = null
        try { 数据 = JSON.parse(文) } catch { 数据 = null }
        if (!数据 || !字(数据.access_token)) throw new Error('取 access_token 返回异常：' + 文.slice(0, 200))
        token = 字(数据.access_token)
        const 秒 = Number(数据.expires_in) || 7200
        token到 = Date.now() + Math.max(0, 秒 * 1000 - 120000)
        日志('access_token 拿到手（' + 秒 + ' 秒有效）')
        return token
      } catch (错) {
        最后错 = 错
        if (试 < 2) await new Promise((歇) => setTimeout(歇, 800 * (试 + 1)))
      }
    }
    throw 最后错 || new Error('取 access_token 失败')
  }

  // （原先这里有个 jj()：把 appId 转成数字，以为「官方要数字型」—— 猜错了，见上面的实测注释。
  //   appId / clientSecret 一律按字符串原样发。2026-10-30 删。）

  /** 带 token 的官方请求。`超时` 按调用分开给（见下）——
   *  ⭐ 2026-11-15（抄上游 1.5.0 · P3）：以前所有带 token 的请求共用同一个 15 秒闸。
   *  发文字够用，**传图不够**：官方 `/files` 直传是把 base64 塞进 POST 体（图上限 20MB ⇒
   *  POST 体约 27MB），慢机器/慢出口十几秒是常态。而超时一断，这个请求当场抛错、
   *  **不会重试** —— 那条图就静悄悄地没了。上游专门为这条加了 60 秒，我们跟着分。 */
  async function 带token(方法, 路径, 体, 超时 = 15000) {
    const { 接口, 沙箱, appid } = 图们()
    const 基 = 沙箱 ? 沙箱图 : 接口
    const 一 = async () => {
      const t = await 取token()
      return fetch(基 + 路径, {
        method: 方法,
        headers: {
          'content-type': 'application/json',
          authorization: 'QQBot ' + t,
          'x-union-appid': 字(appid),
        },
        body: 体 === undefined ? undefined : JSON.stringify(体),
        signal: AbortSignal.timeout(超时),
      })
    }
    let 回 = await 一()
    if (回.status === 401) { await 取token(true); 回 = await 一() }
    if (回.status === 429) {
      let 等 = 1
      try { const j = await 回.json(); 等 = Number(j.retry_after || (j.d && j.d.retry_after)) || 1 } catch { 等 = 1 }
      日志(`被官方限速 429，等 ${等} 秒再试一次`)
      await new Promise((r) => setTimeout(r, Math.min(10, 等) * 1000))
      回 = await 一()
    }
    return 回
  }

  // ── 出站 ────────────────────────────────────────────────────────────────

  function 记窗(chatId, msgId) {
    const 今 = Date.now()
    for (const [键, 值] of 窗.entries()) if (今 >= 值.到) 窗.delete(键)
    if (msgId) 窗.set(chatId, { msgId, 到: 今 + 被动分钟 * 60000, 已用: 0 })
  }

  async function 传图(是群, 号码, 源) {
    const 基 = (源 && 源.url) || ''
    const 体 = { file_type: 1, srv_send_msg: false }
    if (基) 体.url = 基
    else if (源 && (源.数据 || 源.data)) {
      // DSH 发出来的图常常是 base64（没有本地文件），官方 API 直接收 file_data
      const b64 = String(源.数据 || 源.data).replace(/^data:[^,]*,/, '')
      if (b64.length * 0.75 > 图上限) return { ok: false, 说: '图超过 ' + Math.round(图上限 / 1048576) + 'MB，官方 /files 直传不支持' }
      体.file_data = b64
    } else {
      const 路 = (源 && (源.file || 源.path)) || ''
      let 字节 = null
      try { 字节 = await (await import('node:fs/promises')).readFile(路) } catch (错) { return { ok: false, 说: '图读不到：' + String(错 && 错.message || 错) } }
      if (字节.length > 图上限) return { ok: false, 说: '图超过 ' + Math.round(图上限 / 1048576) + 'MB，官方 /files 直传不支持（' + Math.round(字节.length / 1048576 * 10) / 10 + 'MB）' }
      体.file_data = 字节.toString('base64')
    }
    const 路径 = (是群 ? '/v2/groups/' : '/v2/users/') + 号码 + '/files'
    try {
      // ⭐ 11-15：传图这条给足 60 秒（base64 大包；超时一断那条图就没了，不重试）
      const 回 = await 带token('POST', 路径, 体, 60000)
      const 文 = await 回.text()
      if (!回.ok) return { ok: false, 说: `传图失败 HTTP ${回.status}：${文.slice(0, 160)}` }
      let 数据 = null
      try { 数据 = JSON.parse(文) } catch { 数据 = null }
      const fi = 字(数据 && 数据.file_info)
      if (!fi) return { ok: false, 说: '传图没拿到 file_info：' + 文.slice(0, 160) }
      return { ok: true, file_info: fi }
    } catch (错) {
      return { ok: false, 说: '传图抛错：' + String(错 && 错.message || 错) }
    }
  }

  async function 发一段(是群, 号码, 体, 窗信息) {
    const 路径 = (是群 ? '/v2/groups/' : '/v2/users/') + 号码 + '/messages'
    const 全 = { ...体 }
    if (窗信息 && 窗信息.msgId) {
      窗信息.已用 += 1
      if (窗信息.已用 > 被动条数) return { ok: false, 说: `一个消息 id 最多回 ${被动条数} 条，这条超了` }
      全.msg_id = 窗信息.msgId
      全.msg_seq = 窗信息.已用
    }
    try {
      const 回 = await 带token('POST', 路径, 全)
      const 文 = await 回.text()
      if (!回.ok) {
        // 窗外发主动消息被拒、权限不足、频率限制 —— 原话带回去，别装死
        if (窗信息 && 窗信息.msgId) 窗信息.已用 -= 1   // 失败不占额度
        return { ok: false, 说: `HTTP ${回.status}：${文.slice(0, 200)}` }
      }
      return { ok: true, 说: '' }
    } catch (错) {
      if (窗信息 && 窗信息.msgId) 窗信息.已用 -= 1
      return { ok: false, 说: '发送抛错：' + String(错 && 错.message || 错) }
    }
  }

  /**
   * 发一条（文字 + 若干图），形状跟 host.js 的 发一个 对齐。
   * @returns {Promise<Array<{action:string, ok:boolean, 数据:object}>>}
   */
  async function 发(行, 文字, 图们 = []) {
    const 是群 = 字(行 && 行.类型) === '群'
    const 号码 = 字(行 && 行.号码)
    const 名 = 是群 ? 'send_group_msg' : 'send_private_msg'
    const 出 = []
    if (!号码) return [{ action: 名, ok: false, 数据: { 说: '这一行没有 openid（官方线的号码要填 openid）' } }]

    const 窗信息 = 窗.get(号码) || null
    if (!窗信息) 日志(`「${号码}」没有被动窗口了（上次消息超过 ${被动分钟} 分钟），按主动消息试一把`)

    const 正文块 = 切块(文字, 文字每块)
    // 被动窗里最多 5 条：文字块比剩余额度多时，把多的并到最后一块
    let 块们 = 正文块
    if (窗信息) {
      const 剩 = 被动条数 - 窗信息.已用 - 图们.length
      if (剩 > 0 && 正文块.length > 剩) 块们 = [...正文块.slice(0, 剩 - 1), 正文块.slice(剩 - 1).join('\n')]
    }
    for (const 块 of 块们) {
      const r = await 发一段(是群, 号码, { msg_type: 0, content: 块 }, 窗信息)
      出.push({ action: 名, ok: r.ok, 数据: r.ok ? {} : { 说: r.说 } })
      if (!r.ok) break
    }
    for (const 图 of 图们) {
      const 源 = typeof 图 === 'string' ? (/^https?:\/\//i.test(图) ? { url: 图 } : { file: 图 }) : (图 || {})
      const 传 = await 传图(是群, 号码, 源)
      if (!传.ok) { 出.push({ action: 'upload_media', ok: false, 数据: { 说: 传.说 } }); continue }
      const r = await 发一段(是群, 号码, { msg_type: 7, media: { file_info: 传.file_info } }, 窗信息)
      出.push({ action: 名, ok: r.ok, 数据: r.ok ? {} : { 说: r.说 } })
    }
    if (出.length === 0) 出.push({ action: 名, ok: true, 数据: {} })
    return 出
  }

  // ── 入站 ────────────────────────────────────────────────────────────────

  async function 处理事件(名, d) {
    // ⭐ 2026-10-30：任何 dispatch 都在环里留一行 —— 群消息不来时，靠它分辨
    //    「平台没推」「名字不叫 GROUP_AT_MESSAGE_CREATE」「推了但我没认」三种情况。
    const 是群 = 名 === 'GROUP_AT_MESSAGE_CREATE' || 名 === 'GROUP_MESSAGE_CREATE'
    const 单聊 = 名 === 'C2C_MESSAGE_CREATE'
    if (!是群 && !单聊) { 日志('收到不关心的事件：' + 名); return }
    const 事件id = 字(d && d.id)
    if (事件id && 收过.has(事件id)) return
    if (事件id) {
      收过.add(事件id)
      if (收过.size > 500) { for (const x of [...收过].slice(0, 收过.size - 500)) 收过.delete(x) }
    }
    const 作者 = (d && d.author) || {}
    const 号码 = 是群 ? 字(d.group_openid) : 字(作者.user_openid)
    const 说话人 = 是群 ? 字(作者.member_openid) : 字(作者.user_openid)
    const 昵称 = 字(作者.username) || 说话人
    // ⭐ 2026-11-01：称呼表 = 学过的名表 + 本次 mentions + 机器人自己（READY 给的 self）
    const 配置0 = 读配置() || {}
    const 称呼表 = 收称呼(d && d.mentions, { ...名表 })
    if (自己的id) 称呼表[自己的id] = 自己名
    收称呼(作者, 称呼表)
    let 学了 = false
    for (const k of ['member_openid', 'user_openid', 'id', 'union_openid']) {
      const v = 字(作者[k]).trim()
      if (v && 昵称 && 名表[v] !== 昵称) { 名表[v] = 昵称; 学了 = true }
    }
    if (学了) 排存名表()
    记窗(号码, 事件id)   // 被动回复窗：就着这一条回
    记原始(名, d)        // 原始事件落一份（最近 50 条）
    const 附件们 = [...(Array.isArray(d && d.attachments) ? d.attachments : []), ...元素附件(d && d.msg_elements)]
    const 段们 = 官方事件转段(d && d.content, 附件们, 称呼表, d && d.mentions, d && d.msg_elements, d && d.ark_data)
    // ⭐ 2026-11-01：环里留一行入站要点（@ 与引用出问题时，靠它一眼看出官方到底推了什么）
    if ((Array.isArray(d && d.mentions) && d.mentions.length)
      || (Array.isArray(d && d.msg_elements) && d.msg_elements.length) || (d && d.ark_data)) {
      日志('入站细节：提及 ' + ((d.mentions || []).map((u) => 字(u && u.username) || '?').join('、') || '无')
        + '｜元素 ' + ((d.msg_elements || []).length) + ' 个' + (d.ark_data ? '｜带卡片' : '')
        + '｜正文「' + 字(d && d.content).replace(/\s+/g, ' ').slice(0, 40) + '」')
    }
    const 条 = {
      time: Math.floor(Date.now() / 1000),
      message_id: 事件id,
      user_id: 说话人,          // openid 字符串（不是 QQ 号）
      sender: { card: 昵称, nickname: 昵称 },
      message: 段们,
      官方: true,
      官方群: 是群 ? 号码 : '',
      群里被点名: 名 === 'GROUP_AT_MESSAGE_CREATE',   // ⭐ 只有 @ 事件算被点名；GROUP_MESSAGE_CREATE 是全量群消息
    }
    const 配置 = 读配置() || {}
    const 绑定们 = Array.isArray(配置.绑定) ? 配置.绑定 : []
    // 命中哪一行：类型 + 号码（官方线的「号码」就是 openid）
    const 行们 = 绑定们.filter((行) => 字(行.类型) === (是群 ? '群' : '私聊') && 字(行.号码) === 号码)
    if (!行们.length) {
      日志(`收到 ${是群 ? '群' : '私聊'}（${号码}）的消息，但没有任何绑定行认这个 openid —— 先在绑定里加一行（号码填 ${号码}）`)
      return
    }
    for (const 行 of 行们) {
      try { await 收一条(条, 行) } catch (错) { 日志('交给下游时抛错：' + String(错 && 错.message || 错)) }
    }
  }

  async function 处理帧(帧) {
    if (!帧 || typeof 帧 !== 'object') return
    if (帧.s !== undefined && 帧.s !== null) 序列 = 帧.s
    if (帧.op === 10) {
      const 间隔 = Number(帧.d && 帧.d.heartbeat_interval) || 30000
      心跳间隔 = 间隔
      if (心跳) clearInterval(心跳)
      心跳 = setInterval(() => {
        try { if (网 && 网.readyState === 1) 网.send(JSON.stringify({ op: 1, d: 序列 })) } catch { /* 断了自己会重连 */ }
      }, 间隔)
      try {
        const t = await 取token()
        const intents = 图们().intents
        if (网 && 网.readyState === 1) 网.send(JSON.stringify({ op: 2, d: { token: 'QQBot ' + t, intents, shard: [0, 1], properties: {} } }))
        换态('connected', '已连上网关')
        重连毫秒 = 1000
        // ⭐ 2026-10-30：发完 IDENTIFY 若 20 秒还不见 READY，就当这次连接白建，断开重来。
        //    不然会停在「WS 连着、其实没认上身」的假活状态里（实测踩过：4009 之后一直是它）。
        认过身 = false
        if (认身计时) clearTimeout(认身计时)
        认身计时 = setTimeout(() => {
          认身计时 = null
          if (认过身 || 停着) return
          日志('IDENTIFY 发出后 20 秒没等到 READY，断开重连')
          try { if (网) 网.close() } catch { /* 而已 */ }
        }, 20000)
      } catch (错) {
        换态('error', String(错 && 错.message || 错))
        日志('发 IDENTIFY 失败：' + String(错 && 错.message || 错) + '（断开重连）')
        try { if (网) 网.close() } catch { /* 而已 */ }
      }
      return
    }
    if (帧.op === 11) return
    if (帧.op === 7 || 帧.op === 9) {
      日志(`网关让重连（op ${帧.op}）`)
      try { if (网) 网.close() } catch { /* 而已 */ }
      return
    }
    if (帧.op === 0) {
      if (帧.t === 'READY') {
        认过身 = true
        if (认身计时) { clearTimeout(认身计时); 认身计时 = null }
        const 自 = 帧.d && (帧.d.user && 帧.d.user.id)
        if (自) {
          自己的id = 字(自)
          自己名 = 字(帧.d && 帧.d.user && 帧.d.user.username).trim() || 自己名
          日志('网关 READY（self=' + 自 + '，自称 ' + 自己名 + '）')
        } else 日志('网关 READY')
      }
      await 处理事件(帧.t, 帧.d || {})
    }
  }

  async function 连() {
    if (停着) return
    if (连中) return
    连中 = true
    const { appid, 密钥, 网关 } = 图们()
    if (!appid || !密钥) { 换态('error', '没配 AppID / 密钥'); 连中 = false; return }
    换态('starting', '连接中…')
    let 址 = 网关
    try {
      if (!址) {
        const 回 = await 带token('GET', '/gateway', undefined)
        const 文 = await 回.text()
        let 数据 = null
        try { 数据 = JSON.parse(文) } catch { 数据 = null }
        址 = 字(数据 && 数据.url) || 默认网关
      }
    } catch (错) {
      日志('取网关地址失败，用默认地址兜：' + String(错 && 错.message || 错))
      址 = 默认网关
    }
    const 旧网 = 网
    网 = null
    if (心跳) { clearInterval(心跳); 心跳 = null }
    if (认身计时) { clearTimeout(认身计时); 认身计时 = null }
    try { if (旧网) 旧网.close() } catch { /* 而已 */ }
    let 本 = null
    try {
      本 = new WebSocket(址)
      网 = 本
      最近收包 = Date.now()
    } catch (错) {
      换态('error', '建 WS 抛错：' + String(错 && 错.message || 错))
      连中 = false
      排重连()
      return
    }
    本.addEventListener('open', () => { 日志('WS 物理连接建立（' + 址 + '）') })
    本.addEventListener('message', (ev) => {
      最近收包 = Date.now()
      let 帧 = null
      try { 帧 = JSON.parse(ev.data) } catch { return }
      处理帧(帧).catch((错) => 日志('处理帧抛错：' + String(错 && 错.message || 错)))
    })
    本.addEventListener('close', (ev) => {
      if (网 !== 本) return          // 旧连接迟到的 close，别动新连接
      if (心跳) { clearInterval(心跳); 心跳 = null }
      if (认身计时) { clearTimeout(认身计时); 认身计时 = null }
      网 = null
      if (!停着) { 换态('reconnecting', '连接断了（code ' + 字(ev && ev.code) + '），准备重连'); 排重连() }
    })
    本.addEventListener('error', () => {
      日志('WS 报错（详情看不出来，多半是网络或凭证）')
      // ⭐ 2027-01-01：实测 error 之后 close 不一定来（1006 + 网关 fetch failed 后卡死过 13 小时）
      if (网 === 本) { try { 本.close() } catch { /* 而已 */ } }
    })
    连中 = false
  }

  // ⭐ 2027-01-01：连接看门狗 —— 没连上却没在排队重连，就补排；连着却长期收不到任何帧（心跳回包也没了），强制重连。
  function 看门() {
    if (停着) return
    if (态 !== 'connected') {
      if (!重连计时 && !连中) {
        日志('看门狗：态 ' + 态 + ' 却没在排队重连，补排一次')
        排重连()
      }
      return
    }
    if (最近收包 && Date.now() - 最近收包 > 心跳间隔 * 2 + 15000) {
      日志('看门狗：超过 ' + Math.round((Date.now() - 最近收包) / 1000) + ' 秒没收到任何帧，强制重连')
      const 旧 = 网
      网 = null
      if (心跳) { clearInterval(心跳); 心跳 = null }
      if (认身计时) { clearTimeout(认身计时); 认身计时 = null }
      try { if (旧) 旧.close() } catch { /* 而已 */ }
      排重连()
    }
  }

  function 排重连() {
    if (停着) return
    if (重连计时) clearTimeout(重连计时)
    const 等 = 重连毫秒
    重连毫秒 = Math.min(30000, 重连毫秒 * 2)
    重连计时 = setTimeout(() => { 重连计时 = null; 连().catch((错) => { 换态('error', String(错 && 错.message || 错)); 排重连() }) }, 等)
  }

  return {
    启动() {
      停着 = false
      名表 = 读名表()
      if (看门计时) clearInterval(看门计时)
      看门计时 = setInterval(看门, 15000)
      if (看门计时.unref) 看门计时.unref()
      连().catch((错) => { 换态('error', String(错 && 错.message || 错)); 排重连() })
    },
    停() {
      停着 = true
      if (重连计时) { clearTimeout(重连计时); 重连计时 = null }
      if (心跳) { clearInterval(心跳); 心跳 = null }
      if (看门计时) { clearInterval(看门计时); 看门计时 = null }
      try { if (网) 网.close() } catch { /* 而已 */ }
      网 = null
      换态('disabled', '停了')
    },
    状态() { return { 态, 说: 态说, 窗: 窗.size } },
    发,
    窗,
  }
}
