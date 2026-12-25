/**
 * 局域网文件传输核心客户端引擎（WebSocket 信令 + WebRTC RTCDataChannel 内网直传）
 *
 * 设计要点：
 * 1. 仅配置 Cloudflare 免费 STUN（stun:stun.cloudflare.com:3478），不接入 TURN 中转
 * 2. 数据通道按 16KB–64KB 动态分片，结合 bufferedAmount 与 bufferedAmountLowThreshold 实现背压控制
 * 3. 发送端使用 file.slice() 逐片懒读取，避免大文件一次性加载到内存
 * 4. 接收端支持多文件批量确认、实时进度/速率/剩余时间统计、取消即时释放内存
 * 5. 信令连接支持 25 秒纯文本 ping/pong 心跳（适配 DO Hibernation 自动回复，不唤醒实例）与断线指数退避重连
 */

/** 免费 STUN 配置（不配置 TURN，确保纯局域网/P2P直连） */
const RTC_CONFIG = {
  iceServers: [
    { urls: 'stun:stun.cloudflare.com:3478' }
  ],
  iceCandidatePoolSize: 2
}

/** 背压低水位阈值：缓冲区降到 256KB 以下触发 bufferedamountlow */
const BUFFER_LOW_THRESHOLD = 256 * 1024
/** 背压高水位阈值：缓冲区达到 1MB 时暂停写入，防止 SCTP 发送队列溢出 */
const BUFFER_HIGH_WATER_MARK = 1024 * 1024
/** 建连超时时间（毫秒，兼顾移动端 Safari 唤醒与 ICE 协商耗时） */
const CONNECT_TIMEOUT_MS = 15000
/** WebSocket 心跳间隔（毫秒） */
const HEARTBEAT_INTERVAL_MS = 25000
/** 进度回调节流间隔（毫秒） */
const PROGRESS_THROTTLE_MS = 80
/** 本地存储设备昵称键名 */
const DEVICE_NAME_STORAGE_KEY = 'fufang_lan_device_name'

/**
 * 格式化文件字节大小
 *
 * @param {number} bytes - 字节数
 * @returns {string} 可读大小字符串
 */
export function formatFileSize (bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  const exp = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1)
  const val = bytes / Math.pow(1024, exp)
  return `${val >= 100 || exp === 0 ? val.toFixed(0) : val.toFixed(val >= 10 ? 1 : 2)} ${units[exp]}`
}

/**
 * 格式化传输速率
 *
 * @param {number} bytesPerSec - 每秒字节数
 * @returns {string}
 */
export function formatSpeed (bytesPerSec) {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return '0 B/s'
  return `${formatFileSize(bytesPerSec)}/s`
}

/**
 * 格式化预计剩余时间
 *
 * @param {number} seconds - 秒数
 * @returns {string}
 */
export function formatEta (seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return '即将完成'
  if (seconds < 60) return `约 ${Math.ceil(seconds)} 秒`
  const mins = Math.floor(seconds / 60)
  const secs = Math.ceil(seconds % 60)
  return secs > 0 ? `约 ${mins} 分 ${secs} 秒` : `约 ${mins} 分钟`
}

/**
 * 检测当前设备信息（设备类型与默认友好名称）
 *
 * @returns {{ name: string, deviceType: 'desktop' | 'mobile' | 'tablet', isMobile: boolean }}
 */
export function detectDeviceProfile () {
  const ua = navigator.userAgent || ''
  const isIPad = /iPad/i.test(ua) || (/Macintosh/i.test(ua) && navigator.maxTouchPoints > 1)
  const isIPhone = /iPhone/i.test(ua)
  const isAndroid = /Android/i.test(ua)
  const isTablet = isIPad || (isAndroid && !/Mobile/i.test(ua))
  const isMobile = isIPhone || (isAndroid && /Mobile/i.test(ua))

  let osName = '未知设备'
  if (isIPhone) osName = 'iPhone'
  else if (isIPad) osName = 'iPad'
  else if (isAndroid) osName = isTablet ? 'Android 平板' : 'Android 手机'
  else if (/Windows/i.test(ua)) osName = 'Windows 电脑'
  else if (/Macintosh|Mac OS X/i.test(ua)) osName = 'Mac 电脑'
  else if (/Linux/i.test(ua)) osName = 'Linux 设备'

  let browserName = ''
  if (/MicroMessenger/i.test(ua)) browserName = '微信'
  else if (/Edg/i.test(ua)) browserName = 'Edge'
  else if (/Firefox/i.test(ua)) browserName = 'Firefox'
  else if (/Chrome/i.test(ua)) browserName = 'Chrome'
  else if (/Safari/i.test(ua)) browserName = 'Safari'

  const deviceType = isTablet ? 'tablet' : isMobile ? 'mobile' : 'desktop'
  const defaultName = browserName ? `${osName} · ${browserName}` : osName

  let savedName = ''
  try {
    savedName = (localStorage.getItem(DEVICE_NAME_STORAGE_KEY) || '').trim()
  } catch {
    // 隐私模式下 localStorage 可能受限，安全忽略
  }

  return {
    name: savedName || defaultName,
    deviceType,
    isMobile: isMobile || isTablet
  }
}

/**
 * 持久化本机设备昵称
 *
 * @param {string} name - 新设备昵称
 */
export function saveDeviceName (name) {
  try {
    const trimmed = (name || '').trim().slice(0, 32)
    if (trimmed) {
      localStorage.setItem(DEVICE_NAME_STORAGE_KEY, trimmed)
    }
  } catch {
    // 安全忽略
  }
}

/**
 * 生成安全的随机 4 位数字房间码（范围 1000 - 9999）
 *
 * @returns {string}
 */
export function generateRoomCode () {
  const buf = new Uint32Array(1)
  crypto.getRandomValues(buf)
  const num = 1000 + (buf[0] % 9000)
  return String(num)
}

/** STUN 公网 IPv4 探测超时时间（毫秒）：通常 50–150ms 即返回，超时自动回退 */
const STUN_PROBE_TIMEOUT_MS = 1500
/** 严格 IPv4 正则 */
const IPV4_REGEX = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/

/**
 * 校验是否为可路由的公网 IPv4 地址
 *
 * @param {string} rawIp
 * @returns {boolean}
 */
function isPublicIpv4 (rawIp) {
  if (typeof rawIp !== 'string') return false
  const ip = rawIp.trim()
  const match = IPV4_REGEX.exec(ip)
  if (!match) return false

  const [a, b, c, d] = [Number(match[1]), Number(match[2]), Number(match[3]), Number(match[4])]
  if ([a, b, c, d].some(n => !Number.isInteger(n) || n < 0 || n > 255)) return false
  if (a === 0 || a === 10 || a === 127) return false
  if (a === 169 && b === 254) return false
  if (a === 172 && b >= 16 && b <= 31) return false
  if (a === 192 && b === 168) return false
  if (a >= 224) return false
  return true
}

/**
 * 通过 Cloudflare 免费 STUN 快速探测本机路由器的公网 IPv4 出口地址
 * 作用：解决浏览器 Happy Eyeballs 在 IPv4 / IPv6 双栈间随机选路，或单端开启 HTTP 代理导致
 * 同局域网设备被分到不同自动发现房间的问题。
 *
 * @param {number} timeoutMs - 最大等待时间
 * @returns {Promise<string | null>} 探测到的公网 IPv4，失败或纯 IPv6 环境返回 null
 */
export function probePublicIpv4 (timeoutMs = STUN_PROBE_TIMEOUT_MS) {
  if (typeof RTCPeerConnection === 'undefined') {
    return Promise.resolve(null)
  }

  return new Promise((resolve) => {
    let settled = false
    let pc = null
    let timer = null

    const finish = (ip) => {
      if (settled) return
      settled = true
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
      if (pc) {
        try {
          pc.onicecandidate = null
          pc.onicegatheringstatechange = null
          pc.close()
        } catch {
          // 忽略关闭异常
        }
        pc = null
      }
      resolve(ip)
    }

    timer = setTimeout(() => finish(null), timeoutMs)

    try {
      pc = new RTCPeerConnection(RTC_CONFIG)
      pc.createDataChannel('lan-probe')

      pc.onicecandidate = (event) => {
        if (!event.candidate) {
          finish(null)
          return
        }
        const candStr = event.candidate.candidate || ''
        if (!/\btyp\s+srflx\b/i.test(candStr)) return

        const parts = candStr.split(/\s+/)
        const candidateIp = event.candidate.address || parts[4] || ''
        if (isPublicIpv4(candidateIp)) {
          finish(candidateIp.trim())
        }
      }

      pc.createOffer()
        .then(offer => pc && pc.setLocalDescription(offer))
        .catch(() => finish(null))
    } catch {
      finish(null)
    }
  })
}

/**
 * 计算信令 WebSocket 接入地址
 * 优先级：显式环境变量 > 阿里云域名兜底至主 Cloudflare 域名 > 默认同源 /api/lan-signal
 *
 * @param {{ roomCode?: string | null, lanIp?: string | null, name: string, deviceType: string }} options
 * @returns {string}
 */
export function buildSignalingUrl ({ roomCode, lanIp, name, deviceType }) {
  const envUrl = (import.meta.env.VITE_LAN_SIGNAL_URL || '').trim()
  let baseUrl

  if (envUrl) {
    baseUrl = envUrl
  } else if (window.location.hostname.includes('tool.fufang.site')) {
    // 阿里云部署环境下复用 Cloudflare 域名提供的同源信令服务
    baseUrl = 'wss://fufang.abc.sd/api/lan-signal'
  } else {
    const wsProtocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
    baseUrl = `${wsProtocol}//${window.location.host}/api/lan-signal`
  }

  const url = new URL(baseUrl)
  if (roomCode) {
    url.searchParams.set('room', roomCode.toUpperCase())
  } else if (lanIp && isPublicIpv4(lanIp)) {
    url.searchParams.set('lanIp', lanIp)
  }
  if (name) {
    url.searchParams.set('name', name)
  }
  if (deviceType) {
    url.searchParams.set('deviceType', deviceType)
  }
  return url.toString()
}

/**
 * 触发浏览器保存 Blob 文件
 *
 * @param {Blob} blob - 文件二进制对象
 * @param {string} filename - 文件名
 * @returns {string} 创建的 ObjectURL（便于提供“再次保存”按钮，需在适当时机 revoke）
 */
export function triggerBlobDownload (blob, filename) {
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename || 'download'
  link.style.display = 'none'
  document.body.appendChild(link)
  link.click()
  document.body.removeChild(link)
  return url
}

/**
 * 根据对端 SCTP 协商结果选择 16KB–64KB 安全分片大小
 *
 * @param {RTCPeerConnection} pc
 * @returns {number}
 */
function resolveChunkSize (pc) {
  const sctpMax = pc?.sctp?.maxMessageSize
  if (Number.isFinite(sctpMax) && sctpMax > 0) {
    if (sctpMax >= 65536) return 64 * 1024
    if (sctpMax >= 32768) return 32 * 1024
    return 16 * 1024
  }
  // 协商值不可见时默认采用 32KB，兼顾局域网吞吐与跨浏览器兼容性
  return 32 * 1024
}

/**
 * 解析 ICE candidate 字符串中的候选类型与地址特征（便于直连失败时输出精确诊断）
 *
 * @param {string} candidateStr
 * @returns {{ type: string | null, isMdns: boolean, ipFamily: 'ipv4' | 'ipv6' | 'mdns' | 'unknown' }}
 */
function inspectCandidate (candidateStr) {
  if (!candidateStr) return { type: null, isMdns: false, ipFamily: 'unknown' }
  const typeMatch = candidateStr.match(/\btyp\s+(host|srflx|prflx|relay)\b/i)
  const type = typeMatch ? typeMatch[1].toLowerCase() : null
  const parts = candidateStr.trim().split(/\s+/)
  const addr = parts[4] || ''
  const isMdns = addr.endsWith('.local')
  let ipFamily = 'unknown'
  if (isMdns) ipFamily = 'mdns'
  else if (addr.includes(':')) ipFamily = 'ipv6'
  else if (IPV4_REGEX.test(addr)) ipFamily = 'ipv4'
  return { type, isMdns, ipFamily }
}

/**
 * 格式化候选特征标签（如 host(mDNS)、host(IPv6)、srflx(IPv4)）
 *
 * @param {string} candidateStr
 * @returns {string | null}
 */
function formatCandidateTag (candidateStr) {
  const info = inspectCandidate(candidateStr)
  if (!info.type) return null
  if (info.ipFamily === 'mdns') return `${info.type}(mDNS)`
  if (info.ipFamily === 'ipv6') return `${info.type}(IPv6)`
  if (info.ipFamily === 'ipv4') return `${info.type}(IPv4)`
  return info.type
}

/**
 * 显式将 RTCIceCandidate 序列化为纯对象，避免部分 Safari WebKit 版本直接序列化宿主对象异常
 *
 * @param {RTCIceCandidate} candidate
 * @returns {object}
 */
function serializeIceCandidate (candidate) {
  if (candidate && typeof candidate.toJSON === 'function') {
    return candidate.toJSON()
  }
  return {
    candidate: candidate?.candidate || '',
    sdpMid: candidate?.sdpMid ?? null,
    sdpMLineIndex: candidate?.sdpMLineIndex ?? null,
    usernameFragment: candidate?.usernameFragment ?? null
  }
}

/**
 * 局域网文件传输客户端类
 */
export class LanTransferClient {
  /**
   * @param {object} callbacks - UI 事件回调集合
   */
  constructor (callbacks = {}) {
    this.callbacks = callbacks
    this.ws = null
    this.destroyed = false
    this.manualDisconnect = false
    this.reconnectAttempts = 0
    this.reconnectTimer = null
    this.heartbeatTimer = null

    this.profile = detectDeviceProfile()
    this.selfPeer = null
    this.roomInfo = { mode: 'auto', code: null, tag: '', ipFamily: 'ipv4' }
    this.desiredRoomCode = null
    this.probedLanIp = null
    this.connectSeq = 0

    /** 当前活跃的点对点传输会话（发送或接收） */
    this.session = null
    /** 兜底暂存比 offer 更早抵达的 ICE candidate（按 sessionId 索引） */
    this.earlyIceBySession = new Map()

    // 监听移动端切回前台与网络恢复事件，第一时间刷新在线设备列表或恢复信令连接
    this.handleVisibilityChange = () => {
      if (this.destroyed || document.visibilityState !== 'visible') return
      this.ensureConnectionAlive()
    }
    this.handleOnline = () => {
      if (this.destroyed) return
      this.ensureConnectionAlive()
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', this.handleVisibilityChange)
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('online', this.handleOnline)
    }
  }

  /**
   * 切回前台或网络恢复时检查信令连接状态，断开则立即重连，在线则主动拉取最新设备列表
   */
  ensureConnectionAlive () {
    if (this.destroyed || this.manualDisconnect) return
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      this.connect(this.desiredRoomCode)
      return
    }
    try {
      this.ws.send('ping')
      this.sendSignaling({ type: 'sync-peers' })
    } catch {
      this.connect(this.desiredRoomCode)
    }
  }

  /**
   * 手动重新探测局域网出口并刷新在线设备（例如切换 Wi-Fi 或关闭代理后）
   */
  refreshDiscovery () {
    if (this.session && !this.session.finished) {
      this.sendSignaling({ type: 'sync-peers' })
      return
    }
    this.connect(this.desiredRoomCode)
  }

  /**
   * 触发命名回调
   */
  emit (event, payload) {
    const fn = this.callbacks[event]
    if (typeof fn === 'function') {
      fn(payload)
    }
  }

  /**
   * 连接到指定房间（传 null 或空字符串表示自动发现房间）
   * 自动模式下会先通过 STUN 快速探测路由器公网 IPv4，确保双栈设备统一进入同一房间
   *
   * @param {string | null} roomCode - 4 位房间码或 null
   */
  async connect (roomCode = null) {
    this.destroyed = false
    this.desiredRoomCode = roomCode ? roomCode.trim().toUpperCase() : null
    this.reconnectAttempts = 0
    this.connectSeq += 1
    const currentSeq = this.connectSeq

    this.closeSocket(true)

    if (!this.desiredRoomCode) {
      this.emit('signalStateChange', { state: 'connecting', message: '正在探测局域网出口...' })
      const probedIp = await probePublicIpv4()
      if (this.destroyed || currentSeq !== this.connectSeq) return
      this.probedLanIp = probedIp
    } else {
      this.probedLanIp = null
    }

    this.openSocket()
  }

  /**
   * 建立 WebSocket 信令连接
   */
  openSocket () {
    if (this.destroyed) return
    this.manualDisconnect = false
    this.emit('signalStateChange', { state: 'connecting', message: '正在连接信令房间...' })

    const wsUrl = buildSignalingUrl({
      roomCode: this.desiredRoomCode,
      lanIp: this.probedLanIp,
      name: this.profile.name,
      deviceType: this.profile.deviceType
    })

    let socket
    try {
      socket = new WebSocket(wsUrl)
    } catch (err) {
      this.emit('signalStateChange', {
        state: 'error',
        message: `无法创建信令连接：${err.message || '地址无效'}`
      })
      this.scheduleReconnect()
      return
    }

    this.ws = socket

    socket.onopen = () => {
      if (this.ws !== socket) return
      this.reconnectAttempts = 0
      this.emit('signalStateChange', { state: 'connected', message: '已连接信令房间' })
      this.startHeartbeat()
    }

    socket.onmessage = (event) => {
      if (this.ws !== socket) return
      if (event.data === 'pong') return

      let msg
      try {
        msg = JSON.parse(event.data)
      } catch {
        return
      }
      this.handleSignalingMessage(msg)
    }

    socket.onerror = () => {
      if (this.ws !== socket) return
      this.emit('signalStateChange', {
        state: 'error',
        message: '信令连接异常，正在尝试恢复...'
      })
    }

    socket.onclose = (event) => {
      if (this.ws !== socket) return
      this.stopHeartbeat()
      this.ws = null

      if (this.destroyed || this.manualDisconnect) {
        return
      }

      const reason = event.reason || (event.code === 1006 ? '网络波动或信令服务暂不可用' : `连接已断开 (${event.code})`)
      this.emit('signalStateChange', { state: 'reconnecting', message: `${reason}，即将自动重连...` })
      this.scheduleReconnect()
    }
  }

  /**
   * 启动定时心跳（配合 DO Hibernation 自动回复，不会唤醒休眠实例）
   */
  startHeartbeat () {
    this.stopHeartbeat()
    this.heartbeatTimer = setInterval(() => {
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        this.ws.send('ping')
      }
    }, HEARTBEAT_INTERVAL_MS)
  }

  stopHeartbeat () {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = null
    }
  }

  /**
   * 指数退避自动重连
   */
  scheduleReconnect () {
    if (this.destroyed || this.manualDisconnect) return
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
    }
    const delay = Math.min(10000, 1500 * Math.pow(1.6, this.reconnectAttempts))
    this.reconnectAttempts += 1
    this.reconnectTimer = setTimeout(async () => {
      this.reconnectTimer = null
      if (this.destroyed || this.manualDisconnect) return
      const currentSeq = this.connectSeq
      if (!this.desiredRoomCode) {
        const probedIp = await probePublicIpv4()
        if (this.destroyed || this.manualDisconnect || currentSeq !== this.connectSeq) return
        this.probedLanIp = probedIp
      }
      this.openSocket()
    }, delay)
  }

  /**
   * 关闭当前 WebSocket 连接
   *
   * @param {boolean} isManual - 是否为主动关闭（切换房间/卸载组件）
   */
  closeSocket (isManual = true) {
    this.manualDisconnect = isManual
    this.stopHeartbeat()
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    if (this.ws) {
      const oldWs = this.ws
      this.ws = null
      try {
        oldWs.close(1000, 'client switch')
      } catch {
        // 安全忽略
      }
    }
  }

  /**
   * 发送 JSON 信令消息
   */
  sendSignaling (payload) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return false
    }
    try {
      this.ws.send(JSON.stringify(payload))
      return true
    } catch {
      return false
    }
  }

  /**
   * 更新本机设备昵称并通知房间内其他设备
   *
   * @param {string} newName
   */
  updateDeviceName (newName) {
    const cleaned = (newName || '').trim().slice(0, 32)
    if (!cleaned) return
    this.profile.name = cleaned
    saveDeviceName(cleaned)
    this.sendSignaling({
      type: 'update-profile',
      name: cleaned,
      deviceType: this.profile.deviceType
    })
  }

  /**
   * 处理服务端推送的信令消息
   */
  async handleSignalingMessage (msg) {
    switch (msg.type) {
      case 'welcome': {
        this.selfPeer = msg.self
        this.roomInfo = msg.room || { mode: 'auto', code: null, ipFamily: 'ipv4' }
        this.emit('welcome', {
          self: this.selfPeer,
          room: this.roomInfo,
          peers: this.filterOtherPeers(msg.peers)
        })
        break
      }

      case 'peers': {
        this.emit('peersChange', this.filterOtherPeers(msg.peers))
        break
      }

      case 'profile-updated': {
        if (msg.self) {
          this.selfPeer = msg.self
          this.emit('selfChange', this.selfPeer)
        }
        break
      }

      case 'peer-offline': {
        if (this.session && this.session.peerId === msg.peerId) {
          this.failSession('对方设备已离线，连接中断', { code: 'PEER_OFFLINE' })
        }
        break
      }

      case 'signal': {
        await this.handleRemoteSignal(msg.from, msg.fromName, msg.payload)
        break
      }

      case 'error': {
        this.emit('error', msg.message || '信令服务返回异常')
        break
      }

      default:
        break
    }
  }

  /**
   * 过滤掉自己，返回其他在线设备列表
   */
  filterOtherPeers (peers = []) {
    const selfId = this.selfPeer?.peerId
    return peers.filter(peer => peer.peerId !== selfId)
  }

  /**
   * 发送方：向指定在线设备发起多文件直传
   *
   * @param {{ peerId: string, name: string }} targetPeer - 目标设备
   * @param {File[]} files - 待发送文件数组
   */
  async sendFilesToPeer (targetPeer, files) {
    if (!targetPeer || !targetPeer.peerId) {
      throw new Error('请先选择目标接收设备')
    }
    if (!files || files.length === 0) {
      throw new Error('请先选择至少一个文件')
    }
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error('信令尚未连接，请稍后重试')
    }
    if (this.session && !this.session.finished) {
      throw new Error('当前已有正在进行的传输任务，请等待完成或取消后再试')
    }

    const fileList = Array.from(files)
    const totalSize = fileList.reduce((sum, f) => sum + (f.size || 0), 0)
    const batchId = crypto.randomUUID().slice(0, 12)

    const session = this.createSession({
      role: 'sender',
      batchId,
      peerId: targetPeer.peerId,
      peerName: targetPeer.name,
      files: fileList,
      totalSize
    })
    this.session = session

    this.emitSessionUpdate('connecting', '正在建立局域网 P2P 直连...')

    try {
      const pc = this.createPeerConnection(session)
      const dc = pc.createDataChannel('fufang-lan-file', { ordered: true })
      dc.binaryType = 'arraybuffer'
      dc.bufferedAmountLowThreshold = BUFFER_LOW_THRESHOLD
      session.dc = dc
      this.bindSenderDataChannel(session, dc)

      const offer = await pc.createOffer()
      await pc.setLocalDescription(offer)

      const sent = this.sendSignaling({
        type: 'signal',
        to: targetPeer.peerId,
        payload: {
          kind: 'offer',
          sessionId: session.batchId,
          sdp: {
            type: pc.localDescription.type,
            sdp: pc.localDescription.sdp
          }
        }
      })

      if (!sent) {
        throw new Error('信令发送失败，请检查网络连接')
      }

      // 务必在 offer 发出后再刷新本端已收集到的早期 ICE candidate（避免局域网 host 候选先于 offer 抵达而被丢弃）
      session.localDescriptionSent = true
      this.flushLocalIceBuffer(session)
    } catch (err) {
      this.failSession(err.message || '发起直连失败', { code: 'OFFER_FAILED' })
    }
  }

  /**
   * 接收方：确认接收当前待处理的文件批次
   */
  acceptIncomingOffer () {
    const session = this.session
    if (!session || session.role !== 'receiver' || session.status !== 'awaiting-accept') {
      return
    }
    if (!session.dc || session.dc.readyState !== 'open') {
      this.failSession('数据通道已关闭，无法开始接收', { code: 'CHANNEL_CLOSED' })
      return
    }

    session.status = 'transferring'
    session.startedAt = Date.now()
    session.lastSpeedTime = Date.now()
    session.lastSpeedBytes = 0
    this.emitSessionUpdate('transferring', '已确认接收，正在局域网直传中...')

    session.dc.send(JSON.stringify({
      type: 'batch-accept',
      batchId: session.batchId
    }))
  }

  /**
   * 接收方：拒绝当前待处理的文件批次
   */
  rejectIncomingOffer () {
    const session = this.session
    if (!session || session.role !== 'receiver') return

    if (session.dc && session.dc.readyState === 'open') {
      try {
        session.dc.send(JSON.stringify({
          type: 'batch-reject',
          batchId: session.batchId,
          reason: '对方拒绝了文件接收请求'
        }))
      } catch {
        // 忽略
      }
    }

    this.cleanupSession(session, 'rejected', '已拒绝接收请求')
  }

  /**
   * 取消当前传输任务（发送方或接收方均可调用）
   */
  cancelCurrentTransfer () {
    const session = this.session
    if (!session || session.finished) return

    session.cancelled = true

    if (session.dc && session.dc.readyState === 'open') {
      try {
        session.dc.send(JSON.stringify({
          type: 'batch-cancel',
          batchId: session.batchId
        }))
      } catch {
        // 忽略
      }
    } else if (session.status === 'connecting') {
      this.sendSignaling({
        type: 'signal',
        to: session.peerId,
        payload: {
          kind: 'cancel-connect',
          sessionId: session.batchId
        }
      })
    }

    // 唤醒可能正在等待背压或 ACK 的 Promise
    this.wakeSessionWaiters(session, new Error('TRANSFER_CANCELLED'))
    this.cleanupSession(session, 'cancelled', '已取消本次传输')
  }

  /**
   * 创建传输会话状态对象
   */
  createSession ({ role, batchId, peerId, peerName, files = [], totalSize = 0 }) {
    return {
      role,
      batchId,
      peerId,
      peerName: peerName || '未知设备',
      status: 'connecting',
      statusText: '正在建立直连...',
      files,
      fileMetaList: files.map((f, index) => ({
        index,
        name: f.name,
        size: f.size,
        mimeType: f.type || 'application/octet-stream',
        transferredBytes: 0,
        status: 'pending'
      })),
      totalSize,
      transferredBytes: 0,
      currentFileIndex: 0,
      speedBytesPerSec: 0,
      etaSeconds: 0,
      chunkSize: 32 * 1024,
      pc: null,
      dc: null,
      localDescriptionSent: false,
      remoteDescriptionReceived: false,
      localIceBuffer: [],
      pendingIceCandidates: [],
      localCandidateTypes: new Set(),
      remoteCandidateTypes: new Set(),
      connectTimer: null,
      disconnectTimer: null,
      cancelled: false,
      finished: false,
      startedAt: 0,
      lastProgressEmit: 0,
      lastSpeedTime: 0,
      lastSpeedBytes: 0,
      // 接收端当前文件缓存切片
      receivingChunks: [],
      receivingFileMeta: null,
      receivingFileBytes: 0,
      // 发送端异步等待回调（等待接收方确认 / 文件 ACK / 背压释放）
      waiters: new Set()
    }
  }

  /**
   * 创建并绑定 RTCPeerConnection 生命周期与直连诊断监听
   */
  createPeerConnection (session) {
    const pc = new RTCPeerConnection(RTC_CONFIG)
    session.pc = pc

    // 启动建连超时检测，超时后给出精确诊断与排查指引
    session.connectTimer = setTimeout(() => {
      if (this.session !== session || session.finished) return
      if (!session.dc || session.dc.readyState !== 'open') {
        const noRemoteAnswer = session.role === 'sender' && !session.remoteDescriptionReceived
        const msg = noRemoteAnswer
          ? `对方设备「${session.peerName}」未响应连接请求（可能已息屏、切到后台或离线，请唤醒对方页面并点刷新后重试）`
          : `局域网直连超时（${Math.round(CONNECT_TIMEOUT_MS / 1000)} 秒内未能打通 P2P 通道）`

        this.failSession(msg, {
          code: noRemoteAnswer ? 'REMOTE_NO_ANSWER' : 'CONNECT_TIMEOUT',
          remoteAnswered: session.remoteDescriptionReceived,
          iceState: pc.iceConnectionState,
          gatheringState: pc.iceGatheringState,
          localCandidates: Array.from(session.localCandidateTypes),
          remoteCandidates: Array.from(session.remoteCandidateTypes)
        })
      }
    }, CONNECT_TIMEOUT_MS)

    pc.onicecandidate = (event) => {
      if (this.session !== session || session.finished) return
      if (event.candidate && event.candidate.candidate) {
        const tag = formatCandidateTag(event.candidate.candidate)
        if (tag) session.localCandidateTypes.add(tag)

        const serialized = serializeIceCandidate(event.candidate)
        if (!session.localDescriptionSent) {
          // 在 offer / answer 发出前先缓存在本地队列，确保信令顺序严格先 SDP 后 ICE
          session.localIceBuffer.push(serialized)
        } else {
          this.sendSignaling({
            type: 'signal',
            to: session.peerId,
            payload: {
              kind: 'ice',
              sessionId: session.batchId,
              candidate: serialized
            }
          })
        }
      }
    }

    pc.oniceconnectionstatechange = () => {
      if (this.session !== session || session.finished) return
      const state = pc.iceConnectionState

      if (state === 'connected' || state === 'completed') {
        if (session.disconnectTimer) {
          clearTimeout(session.disconnectTimer)
          session.disconnectTimer = null
        }
      } else if (state === 'disconnected') {
        // 网络短暂抖动可能恢复，等待 4 秒仍未恢复则判定断连
        if (!session.disconnectTimer) {
          session.disconnectTimer = setTimeout(() => {
            if (this.session === session && !session.finished && pc.iceConnectionState !== 'connected' && pc.iceConnectionState !== 'completed') {
              this.failSession('局域网直连已中断，请检查两台设备的 Wi-Fi 连接', {
                code: 'ICE_DISCONNECTED',
                iceState: pc.iceConnectionState,
                localCandidates: Array.from(session.localCandidateTypes),
                remoteCandidates: Array.from(session.remoteCandidateTypes)
              })
            }
          }, 4000)
        }
      } else if (state === 'failed') {
        this.failSession('P2P 直连协商失败（未接入中转服务器，需双方内网可达）', {
          code: 'ICE_FAILED',
          remoteAnswered: session.remoteDescriptionReceived,
          iceState: state,
          gatheringState: pc.iceGatheringState,
          localCandidates: Array.from(session.localCandidateTypes),
          remoteCandidates: Array.from(session.remoteCandidateTypes)
        })
      }
    }

    return pc
  }

  /**
   * 刷新在 offer / answer 发送前暂存的本端 ICE 候选
   */
  flushLocalIceBuffer (session) {
    if (!session.localDescriptionSent || session.finished) return
    const queued = session.localIceBuffer.splice(0)
    for (const candidate of queued) {
      this.sendSignaling({
        type: 'signal',
        to: session.peerId,
        payload: {
          kind: 'ice',
          sessionId: session.batchId,
          candidate
        }
      })
    }
  }

  /**
   * 处理来自对端的 WebRTC 信令（Offer / Answer / ICE / Busy / Cancel）
   */
  async handleRemoteSignal (fromPeerId, fromName, payload) {
    if (!payload || !payload.kind) return

    if (payload.kind === 'offer') {
      // 若当前正忙于其他传输任务，通知发起方
      if (this.session && !this.session.finished) {
        this.sendSignaling({
          type: 'signal',
          to: fromPeerId,
          payload: {
            kind: 'busy',
            sessionId: payload.sessionId,
            reason: '对方正在进行其他传输任务，请稍后再试'
          }
        })
        return
      }

      const session = this.createSession({
        role: 'receiver',
        batchId: payload.sessionId || crypto.randomUUID().slice(0, 12),
        peerId: fromPeerId,
        peerName: fromName || '未知设备'
      })
      session.remoteDescriptionReceived = true

      // 合并可能因网络乱序早于 offer 抵达的 ICE 候选
      const earlyCandidates = this.earlyIceBySession.get(session.batchId)
      if (earlyCandidates && earlyCandidates.length > 0) {
        for (const cand of earlyCandidates) {
          const tag = formatCandidateTag(cand.candidate)
          if (tag) session.remoteCandidateTypes.add(tag)
          session.pendingIceCandidates.push(cand)
        }
        this.earlyIceBySession.delete(session.batchId)
      }

      this.session = session
      this.emitSessionUpdate('connecting', `收到 ${session.peerName} 的传输请求，正在建立直连...`)

      try {
        const pc = this.createPeerConnection(session)
        pc.ondatachannel = (event) => {
          if (this.session !== session || session.finished) return
          const dc = event.channel
          dc.binaryType = 'arraybuffer'
          session.dc = dc
          this.bindReceiverDataChannel(session, dc)
        }

        await pc.setRemoteDescription(new RTCSessionDescription(payload.sdp))
        await this.flushPendingIceCandidates(session)

        const answer = await pc.createAnswer()
        await pc.setLocalDescription(answer)

        this.sendSignaling({
          type: 'signal',
          to: fromPeerId,
          payload: {
            kind: 'answer',
            sessionId: session.batchId,
            sdp: {
              type: pc.localDescription.type,
              sdp: pc.localDescription.sdp
            }
          }
        })

        // answer 发出后再推送本端收集到的 ICE 候选
        session.localDescriptionSent = true
        this.flushLocalIceBuffer(session)
      } catch (err) {
        this.failSession(err.message || '响应直连请求失败', { code: 'ANSWER_FAILED' })
      }
      return
    }

    // 兜底：若 ice 先于 offer 到达且当前尚无对应会话，临时缓存 10 秒等待 offer
    if (payload.kind === 'ice' && payload.candidate && payload.sessionId && (!this.session || this.session.finished)) {
      const list = this.earlyIceBySession.get(payload.sessionId) || []
      if (list.length < 32) {
        list.push(payload.candidate)
        this.earlyIceBySession.set(payload.sessionId, list)
        setTimeout(() => {
          this.earlyIceBySession.delete(payload.sessionId)
        }, 10000)
      }
      return
    }

    const session = this.session
    if (!session || session.finished || session.peerId !== fromPeerId) return
    if (payload.sessionId && payload.sessionId !== session.batchId) return

    if (payload.kind === 'answer' && session.role === 'sender') {
      session.remoteDescriptionReceived = true
      this.emitSessionUpdate('connecting', `已收到「${session.peerName}」应答，正在打通局域网直连...`)
      try {
        await session.pc.setRemoteDescription(new RTCSessionDescription(payload.sdp))
        await this.flushPendingIceCandidates(session)
      } catch (err) {
        this.failSession(err.message || '处理对端应答 SDP 失败', { code: 'SET_REMOTE_FAILED' })
      }
      return
    }

    if (payload.kind === 'ice' && payload.candidate) {
      const tag = formatCandidateTag(payload.candidate.candidate)
      if (tag) session.remoteCandidateTypes.add(tag)

      if (session.pc && session.pc.remoteDescription) {
        try {
          await session.pc.addIceCandidate(new RTCIceCandidate(payload.candidate))
        } catch {
          // 单个候选地址添加失败不直接终止建连
        }
      } else {
        // 远端 SDP 尚未设置完毕前先入队缓存
        session.pendingIceCandidates.push(payload.candidate)
      }
      return
    }

    if (payload.kind === 'busy') {
      this.failSession(payload.reason || '对方正忙，请稍后再试', { code: 'PEER_BUSY', skipTroubleshooting: true })
      return
    }

    if (payload.kind === 'cancel-connect') {
      this.cleanupSession(session, 'cancelled', '对方已取消连接')
    }
  }

  /**
   * 刷新在 setRemoteDescription 前暂存的 ICE candidates
   */
  async flushPendingIceCandidates (session) {
    if (!session.pc || !session.pc.remoteDescription) return
    const queue = session.pendingIceCandidates.splice(0)
    for (const candidate of queue) {
      try {
        await session.pc.addIceCandidate(new RTCIceCandidate(candidate))
      } catch {
        // 安全忽略单条失效候选
      }
    }
  }

  /**
   * 绑定发送端 DataChannel 事件并驱动文件分片传输
   */
  bindSenderDataChannel (session, dc) {
    dc.onopen = () => {
      if (this.session !== session || session.finished) return
      if (session.connectTimer) {
        clearTimeout(session.connectTimer)
        session.connectTimer = null
      }

      session.chunkSize = resolveChunkSize(session.pc)
      session.status = 'waiting-accept'
      this.emitSessionUpdate('waiting-accept', `直连已建立，等待 ${session.peerName} 确认接收...`)

      // 发送批次文件清单给接收方确认
      dc.send(JSON.stringify({
        type: 'batch-offer',
        batchId: session.batchId,
        totalSize: session.totalSize,
        chunkSize: session.chunkSize,
        files: session.fileMetaList.map(f => ({
          index: f.index,
          name: f.name,
          size: f.size,
          mimeType: f.mimeType
        }))
      }))
    }

    dc.onmessage = (event) => {
      if (this.session !== session || session.finished) return
      if (typeof event.data !== 'string') return

      let msg
      try {
        msg = JSON.parse(event.data)
      } catch {
        return
      }

      if (msg.type === 'batch-accept' && msg.batchId === session.batchId) {
        this.startSendingFiles(session)
      } else if (msg.type === 'batch-reject' && msg.batchId === session.batchId) {
        this.cleanupSession(session, 'rejected', msg.reason || '对方拒绝接收文件')
      } else if (msg.type === 'batch-cancel' && msg.batchId === session.batchId) {
        session.cancelled = true
        this.wakeSessionWaiters(session, new Error('REMOTE_CANCELLED'))
        this.cleanupSession(session, 'cancelled', '对方取消了传输')
      } else if (msg.type === 'file-ack' && msg.batchId === session.batchId) {
        if (typeof session.onFileAck === 'function') {
          session.onFileAck(msg.fileIndex)
        }
      }
    }

    dc.onerror = () => {
      if (this.session !== session || session.finished || session.cancelled) return
      this.wakeSessionWaiters(session, new Error('DC_ERROR'))
      this.failSession('数据通道发生错误，传输已中止', { code: 'DC_ERROR' })
    }

    dc.onclose = () => {
      if (this.session !== session || session.finished || session.cancelled) return
      this.wakeSessionWaiters(session, new Error('DC_CLOSED'))
      this.failSession('数据通道意外关闭，传输未完成', { code: 'DC_CLOSED' })
    }
  }

  /**
   * 绑定接收端 DataChannel 事件并重组分片文件
   */
  bindReceiverDataChannel (session, dc) {
    dc.onopen = () => {
      if (this.session !== session || session.finished) return
      if (session.connectTimer) {
        clearTimeout(session.connectTimer)
        session.connectTimer = null
      }
      this.emitSessionUpdate('connecting', '直连已建立，正在获取文件信息...')
    }

    dc.onmessage = async (event) => {
      if (this.session !== session || session.finished) return

      // 控制信令帧（JSON 文本）
      if (typeof event.data === 'string') {
        let msg
        try {
          msg = JSON.parse(event.data)
        } catch {
          return
        }
        this.handleReceiverControlMessage(session, msg)
        return
      }

      // 二进制文件分片帧
      let buffer
      if (event.data instanceof ArrayBuffer) {
        buffer = event.data
      } else if (event.data instanceof Blob) {
        buffer = await event.data.arrayBuffer()
      } else {
        return
      }

      if (this.session !== session || session.finished || session.cancelled) return
      if (!session.receivingFileMeta) return

      session.receivingChunks.push(buffer)
      session.receivingFileBytes += buffer.byteLength
      session.transferredBytes += buffer.byteLength

      const meta = session.fileMetaList[session.currentFileIndex]
      if (meta) {
        meta.transferredBytes = session.receivingFileBytes
      }

      this.updateTransferMetrics(session, false)
    }

    dc.onerror = () => {
      if (this.session !== session || session.finished || session.cancelled) return
      this.failSession('接收数据通道出错，传输已中止', { code: 'DC_ERROR' })
    }

    dc.onclose = () => {
      if (this.session !== session || session.finished || session.cancelled) return
      this.failSession('发送方已断开连接，接收未完成', { code: 'DC_CLOSED' })
    }
  }

  /**
   * 处理接收端 DataChannel 控制消息
   */
  handleReceiverControlMessage (session, msg) {
    if (msg.type === 'batch-offer' && msg.batchId === session.batchId) {
      session.totalSize = msg.totalSize || 0
      session.chunkSize = msg.chunkSize || 32 * 1024
      session.fileMetaList = (msg.files || []).map((f, idx) => ({
        index: typeof f.index === 'number' ? f.index : idx,
        name: f.name || `未命名文件-${idx + 1}`,
        size: f.size || 0,
        mimeType: f.mimeType || 'application/octet-stream',
        transferredBytes: 0,
        status: 'pending'
      }))
      session.status = 'awaiting-accept'
      this.emitSessionUpdate('awaiting-accept', `${session.peerName} 请求向你发送 ${session.fileMetaList.length} 个文件`)
      return
    }

    if (msg.type === 'batch-cancel' && msg.batchId === session.batchId) {
      session.cancelled = true
      this.cleanupSession(session, 'cancelled', '对方取消了传输')
      return
    }

    if (msg.type === 'file-start' && msg.batchId === session.batchId) {
      session.currentFileIndex = msg.fileIndex
      session.receivingChunks = []
      session.receivingFileBytes = 0
      session.receivingFileMeta = session.fileMetaList[msg.fileIndex] || {
        index: msg.fileIndex,
        name: msg.name,
        size: msg.size,
        mimeType: msg.mimeType
      }
      if (session.fileMetaList[msg.fileIndex]) {
        session.fileMetaList[msg.fileIndex].status = 'transferring'
      }
      this.updateTransferMetrics(session, true)
      return
    }

    if (msg.type === 'file-end' && msg.batchId === session.batchId) {
      const meta = session.receivingFileMeta
      if (meta) {
        // 组装完整 Blob 并立即清空分片数组以释放临时缓冲区
        const blob = new Blob(session.receivingChunks, {
          type: meta.mimeType || 'application/octet-stream'
        })
        session.receivingChunks = []
        session.receivingFileMeta = null

        const downloadUrl = triggerBlobDownload(blob, meta.name)

        if (session.fileMetaList[msg.fileIndex]) {
          session.fileMetaList[msg.fileIndex].transferredBytes = meta.size
          session.fileMetaList[msg.fileIndex].status = 'completed'
        }

        // 通知 UI 记录已接收文件（提供重新下载与手动释放内存按钮）
        this.emit('fileReceived', {
          id: `${session.batchId}-${msg.fileIndex}-${Date.now()}`,
          name: meta.name,
          size: blob.size,
          mimeType: meta.mimeType,
          fromName: session.peerName,
          receivedAt: Date.now(),
          downloadUrl
        })
      }

      // 回复单文件确认 ACK，确保发送端在确认落袋后再发下一个文件或关闭通道
      if (session.dc && session.dc.readyState === 'open') {
        session.dc.send(JSON.stringify({
          type: 'file-ack',
          batchId: session.batchId,
          fileIndex: msg.fileIndex
        }))
      }

      this.updateTransferMetrics(session, true)
      return
    }

    if (msg.type === 'batch-complete' && msg.batchId === session.batchId) {
      this.cleanupSession(session, 'completed', `已成功接收全部 ${session.fileMetaList.length} 个文件`)
    }
  }

  /**
   * 发送端核心循环：按 16KB–64KB 逐片读取文件并执行严格背压控制
   */
  async startSendingFiles (session) {
    const dc = session.dc
    if (!dc || dc.readyState !== 'open') return

    session.status = 'transferring'
    session.startedAt = Date.now()
    session.lastSpeedTime = Date.now()
    session.lastSpeedBytes = 0
    this.emitSessionUpdate('transferring', '正在局域网直传文件...')

    try {
      for (let i = 0; i < session.files.length; i++) {
        if (session.cancelled || dc.readyState !== 'open') {
          throw new Error('TRANSFER_CANCELLED')
        }

        const file = session.files[i]
        const meta = session.fileMetaList[i]
        session.currentFileIndex = i
        meta.status = 'transferring'
        this.updateTransferMetrics(session, true)

        // 告知接收端开始当前文件
        dc.send(JSON.stringify({
          type: 'file-start',
          batchId: session.batchId,
          fileIndex: i,
          name: file.name,
          size: file.size,
          mimeType: file.type || 'application/octet-stream'
        }))

        let offset = 0
        const chunkSize = session.chunkSize

        while (offset < file.size) {
          if (session.cancelled || dc.readyState !== 'open') {
            throw new Error('TRANSFER_CANCELLED')
          }

          // 背压控制：当发送缓冲区达到高水位时暂停切片读取，等待 bufferedamountlow 释放
          if (dc.bufferedAmount >= BUFFER_HIGH_WATER_MARK) {
            await this.waitForBufferLow(session, dc)
          }

          const nextEnd = Math.min(offset + chunkSize, file.size)
          // 懒切片读取，避免把大文件整块读入内存
          const buffer = await file.slice(offset, nextEnd).arrayBuffer()

          if (session.cancelled || dc.readyState !== 'open') {
            throw new Error('TRANSFER_CANCELLED')
          }

          dc.send(buffer)
          offset = nextEnd
          meta.transferredBytes = offset
          session.transferredBytes += buffer.byteLength
          this.updateTransferMetrics(session, false)
        }

        // 发送单文件结束标志，并等待接收方 ACK 确保所有字节已完整到达
        const ackPromise = this.waitForFileAck(session, i)
        dc.send(JSON.stringify({
          type: 'file-end',
          batchId: session.batchId,
          fileIndex: i,
          size: file.size
        }))
        await ackPromise

        meta.status = 'completed'
        meta.transferredBytes = file.size
        this.updateTransferMetrics(session, true)
      }

      // 全部文件发送且确认完毕
      if (!session.cancelled && dc.readyState === 'open') {
        dc.send(JSON.stringify({
          type: 'batch-complete',
          batchId: session.batchId
        }))
      }

      this.cleanupSession(session, 'completed', `已成功发送全部 ${session.files.length} 个文件`)
    } catch (err) {
      if (session.cancelled || err?.message === 'TRANSFER_CANCELLED' || err?.message === 'REMOTE_CANCELLED') {
        return
      }
      this.failSession(err?.message || '文件发送过程中出现异常', { code: 'SEND_FAILED' })
    }
  }

  /**
   * 背压等待：监听 DataChannel 的 bufferedamountlow 事件
   * 同步监听 close / error / 取消动作，确保绝不出现 Promise 死等泄漏
   */
  waitForBufferLow (session, dc) {
    if (dc.bufferedAmount <= BUFFER_LOW_THRESHOLD) {
      return Promise.resolve()
    }

    return new Promise((resolve, reject) => {
      const cleanup = () => {
        dc.removeEventListener('bufferedamountlow', onLow)
        dc.removeEventListener('close', onAbort)
        dc.removeEventListener('error', onAbort)
        session.waiters.delete(onForceAbort)
      }

      const onLow = () => {
        cleanup()
        resolve()
      }

      const onAbort = () => {
        cleanup()
        reject(new Error('DC_CLOSED'))
      }

      const onForceAbort = (err) => {
        cleanup()
        reject(err)
      }

      dc.addEventListener('bufferedamountlow', onLow)
      dc.addEventListener('close', onAbort)
      dc.addEventListener('error', onAbort)
      session.waiters.add(onForceAbort)

      // 双重检查避免事件在注册间隙刚好错过
      if (dc.bufferedAmount <= BUFFER_LOW_THRESHOLD) {
        onLow()
      }
    })
  }

  /**
   * 等待接收端返回单文件接收完成 ACK
   */
  waitForFileAck (session, expectedIndex) {
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        session.onFileAck = null
        session.waiters.delete(onForceAbort)
      }

      const onForceAbort = (err) => {
        cleanup()
        reject(err)
      }

      session.onFileAck = (ackedIndex) => {
        if (ackedIndex === expectedIndex) {
          cleanup()
          resolve()
        }
      }

      session.waiters.add(onForceAbort)
    })
  }

  /**
   * 唤醒并中断会话中所有等待中的异步操作
   */
  wakeSessionWaiters (session, err) {
    for (const abortFn of Array.from(session.waiters)) {
      abortFn(err)
    }
    session.waiters.clear()
  }

  /**
   * 更新传输进度、瞬时平滑速率与预计剩余时间
   */
  updateTransferMetrics (session, forceEmit = false) {
    const now = Date.now()
    const elapsedMs = now - session.lastSpeedTime

    if (elapsedMs >= 300) {
      const deltaBytes = session.transferredBytes - session.lastSpeedBytes
      const instantSpeed = (deltaBytes * 1000) / elapsedMs
      // 指数滑动平均平滑速率抖动
      session.speedBytesPerSec = session.speedBytesPerSec > 0
        ? session.speedBytesPerSec * 0.45 + instantSpeed * 0.55
        : instantSpeed
      session.lastSpeedTime = now
      session.lastSpeedBytes = session.transferredBytes

      const remaining = Math.max(0, session.totalSize - session.transferredBytes)
      session.etaSeconds = session.speedBytesPerSec > 0 ? remaining / session.speedBytesPerSec : 0
    }

    if (forceEmit || now - session.lastProgressEmit >= PROGRESS_THROTTLE_MS) {
      session.lastProgressEmit = now
      this.emitSessionUpdate(session.status, session.statusText)
    }
  }

  /**
   * 标记传输会话失败并附带排查诊断信息
   */
  failSession (message, diagnostics = {}) {
    const session = this.session
    if (!session || session.finished) return
    this.wakeSessionWaiters(session, new Error(message))
    this.cleanupSession(session, 'failed', message, diagnostics)
  }

  /**
   * 清理会话资源（释放 WebRTC 连接、计时器、未完成分片缓存）
   */
  cleanupSession (session, finalStatus, statusText, diagnostics = null) {
    if (session.finished) return
    session.finished = true
    session.status = finalStatus
    session.statusText = statusText
    session.diagnostics = diagnostics

    if (session.connectTimer) {
      clearTimeout(session.connectTimer)
      session.connectTimer = null
    }
    if (session.disconnectTimer) {
      clearTimeout(session.disconnectTimer)
      session.disconnectTimer = null
    }

    // 释放未完成的临时内存分片
    session.receivingChunks = []
    session.receivingFileMeta = null

    if (session.dc) {
      try {
        session.dc.onopen = null
        session.dc.onmessage = null
        session.dc.onerror = null
        session.dc.onclose = null
        if (session.dc.readyState === 'open' || session.dc.readyState === 'connecting') {
          session.dc.close()
        }
      } catch {
        // 安全忽略
      }
      session.dc = null
    }

    if (session.pc) {
      try {
        session.pc.onicecandidate = null
        session.pc.oniceconnectionstatechange = null
        session.pc.ondatachannel = null
        session.pc.close()
      } catch {
        // 安全忽略
      }
      session.pc = null
    }

    this.emitSessionUpdate(finalStatus, statusText, diagnostics)
  }

  /**
   * 向 UI 层推送标准化的会话状态快照
   */
  emitSessionUpdate (status, statusText, diagnostics = null) {
    const s = this.session
    if (!s) return
    s.status = status
    if (statusText) s.statusText = statusText

    const percent = s.totalSize > 0
      ? Math.min(100, Math.round((s.transferredBytes / s.totalSize) * 1000) / 10)
      : (status === 'completed' ? 100 : 0)

    this.emit('sessionChange', {
      role: s.role,
      batchId: s.batchId,
      peerId: s.peerId,
      peerName: s.peerName,
      status: s.status,
      statusText: s.statusText,
      files: s.fileMetaList.map(item => ({ ...item })),
      totalSize: s.totalSize,
      transferredBytes: s.transferredBytes,
      currentFileIndex: s.currentFileIndex,
      percent,
      speedBytesPerSec: s.speedBytesPerSec,
      etaSeconds: s.etaSeconds,
      chunkSize: s.chunkSize,
      finished: s.finished,
      diagnostics: diagnostics || s.diagnostics || null
    })
  }

  /**
   * 清除已结束的会话面板
   */
  clearFinishedSession () {
    if (this.session && this.session.finished) {
      this.session = null
      this.emit('sessionChange', null)
    }
  }

  /**
   * 销毁整个客户端实例（页面离开时调用）
   */
  destroy () {
    this.destroyed = true
    this.connectSeq += 1
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.handleVisibilityChange)
    }
    if (typeof window !== 'undefined') {
      window.removeEventListener('online', this.handleOnline)
    }
    if (this.session && !this.session.finished) {
      this.cancelCurrentTransfer()
    }
    this.closeSocket(true)
  }
}
