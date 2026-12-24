/**
 * 浮方工具箱 - 局域网文件传输信令 Worker 与 Durable Object
 *
 * 架构职责：
 * - 仅承担轻量化信令协调：同步同房间在线设备列表、点对点转发 WebRTC Offer/Answer SDP 与 ICE candidate
 * - 不经手任何文件二进制数据（文件由浏览器间 WebRTC RTCDataChannel 内网直传）
 * - Durable Object 全面采用 WebSocket Hibernation API（ctx.acceptWebSocket + serializeAttachment + setWebSocketAutoResponse），
 *   空闲时自动休眠不计费，且通过 new_sqlite_classes 迁移兼容 Cloudflare 免费额度
 */
import { DurableObject } from 'cloudflare:workers'
import { resolveRoomInfo } from './room.js'

/** 单房间最大同时在线设备数，防止恶意连接占满实例 */
const MAX_PEERS_PER_ROOM = 24
/** 单条信令消息最大长度（64KB，足够容纳完整 SDP 与 ICE 信息） */
const MAX_SIGNAL_BYTES = 65536
/** 允许转发的 WebRTC 信令动作白名单 */
const ALLOWED_SIGNAL_KINDS = new Set([
  'offer',
  'answer',
  'ice',
  'busy',
  'cancel-connect'
])
/** 设备类型白名单 */
const ALLOWED_DEVICE_TYPES = new Set(['desktop', 'mobile', 'tablet'])
/** WebSocket close 帧不可主动发送的保留状态码 */
const RESERVED_CLOSE_CODES = new Set([1004, 1005, 1006, 1015])

/**
 * 清理并截断设备昵称
 *
 * @param {unknown} rawName - 原始昵称
 * @param {string} fallback - 兜底昵称
 * @returns {string} 安全的展示名称
 */
function sanitizeDeviceName (rawName, fallback = '未命名设备') {
  if (typeof rawName !== 'string') return fallback
  const cleaned = rawName.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 32)
  return cleaned || fallback
}

/**
 * 规范化设备类型
 *
 * @param {unknown} rawType - 原始设备类型
 * @returns {'desktop' | 'mobile' | 'tablet'}
 */
function sanitizeDeviceType (rawType) {
  return ALLOWED_DEVICE_TYPES.has(rawType) ? rawType : 'desktop'
}

/**
 * 生成安全的设备唯一 ID（基于 Web Crypto）
 *
 * @returns {string}
 */
function generatePeerId () {
  return crypto.randomUUID().replace(/-/g, '').slice(0, 16)
}

/**
 * 局域网传输房间 Durable Object
 * 每个自动发现网段哈希或 4 位房间码对应一个独立的 Durable Object 实例
 */
export class LanTransferRoom extends DurableObject {
  constructor (ctx, env) {
    super(ctx, env)

    // 配置应用层心跳自动响应：客户端发送 "ping" 时直接返回 "pong"，
    // 不会唤醒处于休眠状态的 Durable Object，大幅节省免费额度
    this.ctx.setWebSocketAutoResponse(
      new WebSocketRequestResponsePair('ping', 'pong')
    )
  }

  /**
   * 收集当前房间内所有有效在线设备列表
   * 每次均直接从 Hibernation 托管的 WebSocket 附件读取，休眠唤醒后天然一致
   *
   * @param {WebSocket | null} excludeWs - 需要排除的 WebSocket（例如正在关闭的连接）
   * @returns {Array<{ peerId: string, name: string, deviceType: string, joinedAt: number }>}
   */
  collectPeers (excludeWs = null) {
    const peers = []
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === excludeWs) continue
      // 仅收集仍处于 OPEN(1) 状态的连接
      if (ws.readyState !== 1) continue
      const meta = ws.deserializeAttachment()
      if (meta && meta.peerId) {
        peers.push({
          peerId: meta.peerId,
          name: meta.name,
          deviceType: meta.deviceType,
          joinedAt: meta.joinedAt
        })
      }
    }
    // 按加入时间升序排列，保证各端展示顺序稳定
    peers.sort((a, b) => a.joinedAt - b.joinedAt)
    return peers
  }

  /**
   * 安全发送 JSON 消息到单个 WebSocket
   *
   * @param {WebSocket} ws - 目标 WebSocket
   * @param {object} payload - 待发送对象
   */
  safeSend (ws, payload) {
    if (ws.readyState !== 1) return
    try {
      ws.send(JSON.stringify(payload))
    } catch {
      // 发送失败说明连接已异常断开，交由后续关闭事件清理
    }
  }

  /**
   * 向房间内广播最新在线设备列表
   *
   * @param {WebSocket | null} excludeWs - 排除的 WebSocket
   */
  broadcastPeers (excludeWs = null) {
    const peers = this.collectPeers(excludeWs)
    const serialized = JSON.stringify({
      type: 'peers',
      peers
    })

    for (const ws of this.ctx.getWebSockets()) {
      if (ws === excludeWs || ws.readyState !== 1) continue
      try {
        ws.send(serialized)
      } catch {
        // 忽略已失效连接
      }
    }
  }

  /**
   * 处理进入该房间的 WebSocket 升级请求
   *
   * @param {Request} request - 由 Worker 或 Pages Function 转发来的请求
   * @returns {Promise<Response>}
   */
  async fetch (request) {
    const upgradeHeader = request.headers.get('Upgrade')
    if (!upgradeHeader || upgradeHeader.toLowerCase() !== 'websocket') {
      return new Response(
        JSON.stringify({ error: '该端点仅支持 WebSocket 信令连接' }),
        {
          status: 426,
          headers: { 'Content-Type': 'application/json; charset=utf-8' }
        }
      )
    }

    // 限制单房间最大设备数
    const currentSockets = this.ctx.getWebSockets().filter(s => s.readyState === 1)
    if (currentSockets.length >= MAX_PEERS_PER_ROOM) {
      return new Response(
        JSON.stringify({ error: '当前房间设备数已达上限，请更换 4 位房间码' }),
        {
          status: 429,
          headers: { 'Content-Type': 'application/json; charset=utf-8' }
        }
      )
    }

    const url = new URL(request.url)
    const peerId = generatePeerId()
    const name = sanitizeDeviceName(url.searchParams.get('name'), `设备-${peerId.slice(0, 4).toUpperCase()}`)
    const deviceType = sanitizeDeviceType(url.searchParams.get('deviceType'))
    const roomMode = request.headers.get('X-Room-Mode') === 'code' ? 'code' : 'auto'
    const roomCode = request.headers.get('X-Room-Code') || null
    const roomTag = request.headers.get('X-Room-Tag') || roomCode || ''
    const ipFamily = request.headers.get('X-Ip-Family') || 'ipv4'

    const webSocketPair = new WebSocketPair()
    const [client, server] = Object.values(webSocketPair)

    // 使用 WebSocket Hibernation API 接收连接，并以 peerId 作为标签便于 O(1) 点对点定向转发
    this.ctx.acceptWebSocket(server, [peerId])

    const meta = {
      peerId,
      name,
      deviceType,
      joinedAt: Date.now()
    }
    // 将设备元数据持久化在 WebSocket 附件上，休眠唤醒后自动恢复
    server.serializeAttachment(meta)

    // 向新加入的设备发送欢迎消息及当前房间完整设备列表
    const peers = this.collectPeers()
    this.safeSend(server, {
      type: 'welcome',
      self: meta,
      room: {
        mode: roomMode,
        code: roomCode,
        tag: roomTag,
        ipFamily
      },
      peers
    })

    // 通知房间内其他设备刷新在线列表
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === server || ws.readyState !== 1) continue
      this.safeSend(ws, {
        type: 'peers',
        peers
      })
    }

    console.log(JSON.stringify({
      event: 'peer_joined',
      roomMode,
      peerCount: peers.length
    }))

    return new Response(null, {
      status: 101,
      webSocket: client
    })
  }

  /**
   * 处理休眠 WebSocket 唤醒后收到的客户端信令消息
   *
   * @param {WebSocket} ws - 发送消息的客户端 WebSocket
   * @param {string | ArrayBuffer} message - 消息载荷
   */
  async webSocketMessage (ws, message) {
    // 仅接受文本 JSON 信令，拒绝二进制或超大消息
    if (typeof message !== 'string') return
    if (message.length > MAX_SIGNAL_BYTES) {
      this.safeSend(ws, { type: 'error', code: 'PAYLOAD_TOO_LARGE', message: '信令消息过大' })
      return
    }

    const sender = ws.deserializeAttachment()
    if (!sender || !sender.peerId) {
      return
    }

    let data
    try {
      data = JSON.parse(message)
    } catch {
      this.safeSend(ws, { type: 'error', code: 'INVALID_JSON', message: '信令格式无效' })
      return
    }

    if (!data || typeof data.type !== 'string') return

    // 1. 更新设备昵称或设备类型
    if (data.type === 'update-profile') {
      const updated = {
        ...sender,
        name: sanitizeDeviceName(data.name, sender.name),
        deviceType: data.deviceType ? sanitizeDeviceType(data.deviceType) : sender.deviceType
      }
      ws.serializeAttachment(updated)
      this.safeSend(ws, { type: 'profile-updated', self: updated })
      this.broadcastPeers()
      return
    }

    // 2. 主动请求同步在线设备列表
    if (data.type === 'sync-peers') {
      this.safeSend(ws, {
        type: 'peers',
        peers: this.collectPeers()
      })
      return
    }

    // 3. 点对点转发 WebRTC 信令（Offer / Answer SDP 与 ICE candidate 等）
    if (data.type === 'signal') {
      const targetPeerId = typeof data.to === 'string' ? data.to.trim() : ''
      const payload = data.payload

      if (!targetPeerId || targetPeerId === sender.peerId) return
      if (!payload || typeof payload !== 'object' || !ALLOWED_SIGNAL_KINDS.has(payload.kind)) {
        return
      }

      const targets = this.ctx.getWebSockets(targetPeerId)
      const targetWs = targets.find(sock => sock.readyState === 1)

      if (!targetWs) {
        this.safeSend(ws, {
          type: 'peer-offline',
          peerId: targetPeerId
        })
        return
      }

      this.safeSend(targetWs, {
        type: 'signal',
        from: sender.peerId,
        fromName: sender.name,
        payload
      })
    }
  }

  /**
   * 处理 WebSocket 正常/异常关闭事件
   *
   * @param {WebSocket} ws - 关闭的连接
   * @param {number} code - 关闭状态码
   * @param {string} reason - 关闭原因
   */
  async webSocketClose (ws, code, reason) {
    try {
      if (code >= 1000 && code < 5000 && !RESERVED_CLOSE_CODES.has(code)) {
        ws.close(code, reason)
      } else {
        ws.close()
      }
    } catch {
      // 连接可能已处于关闭态，安全忽略
    }

    this.broadcastPeers(ws)
  }

  /**
   * 处理 WebSocket 错误事件
   *
   * @param {WebSocket} ws - 发生错误的连接
   */
  async webSocketError (ws) {
    try {
      ws.close(1011, 'WebSocket error')
    } catch {
      // 安全忽略
    }

    this.broadcastPeers(ws)
  }
}

/**
 * 独立信令 Worker HTTP 入口
 * 便于本地开发（wrangler dev）及健康检查，生产环境亦可通过 Pages Function 绑定直接访问 DO
 */
export default {
  async fetch (request, env) {
    const url = new URL(request.url)

    // 健康检查端点
    if (url.pathname === '/health' || url.pathname === '/') {
      return Response.json({
        service: 'fufang-lan-signaling',
        status: 'ok'
      })
    }

    // 信令 WebSocket 入口
    if (url.pathname === '/api/lan-signal' || url.pathname === '/ws') {
      let roomInfo
      try {
        roomInfo = await resolveRoomInfo(request)
      } catch (err) {
        if (err && err.message === 'INVALID_ROOM_CODE') {
          return Response.json(
            { error: '房间码必须为 4 位数字或字母' },
            { status: 400 }
          )
        }
        return Response.json({ error: '房间解析失败' }, { status: 500 })
      }

      const id = env.LAN_TRANSFER_ROOM.idFromName(roomInfo.roomKey)
      const stub = env.LAN_TRANSFER_ROOM.get(id)

      // 通过内部请求头向 Durable Object 透传房间模式元数据（不暴露真实 IP）
      const forwardHeaders = new Headers(request.headers)
      forwardHeaders.set('X-Room-Mode', roomInfo.roomMode)
      if (roomInfo.roomCode) {
        forwardHeaders.set('X-Room-Code', roomInfo.roomCode)
      } else {
        forwardHeaders.delete('X-Room-Code')
      }
      forwardHeaders.set('X-Room-Tag', roomInfo.roomTag || '')
      forwardHeaders.set('X-Ip-Family', roomInfo.ipFamily)

      const forwardRequest = new Request(request, {
        headers: forwardHeaders
      })

      return stub.fetch(forwardRequest)
    }

    return Response.json({ error: 'Not Found' }, { status: 404 })
  }
}
