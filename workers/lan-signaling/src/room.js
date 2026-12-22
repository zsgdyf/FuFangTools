/**
 * 局域网传输房间标识与 IP 规范化工具
 * - 自动模式：读取出口 IP（IPv6 自动归一化到 /64 网段前缀），经 SHA-256 哈希后生成默认房间 ID
 * - 手动模式：校验 4 位房间码（数字或字母）作为自定义房间 ID，解决双栈或代理导致的出口 IP 不一致问题
 */

/** 房间哈希应用前缀，避免裸 IP 哈希被轻易反查 */
const ROOM_HASH_PREFIX = 'fufang-lan-transfer-v1:'

/** 房间码正则：4 位数字或字母 */
const ROOM_CODE_REGEX = /^[A-Za-z0-9]{4}$/

/**
 * 展开 IPv6 地址并提取 /64 网络前缀
 * 同一 Wi-Fi 下支持 IPv6 的不同设备往往拥有不同后缀，但共享同一 /64 前缀，
 * 归一化到 /64 后可让纯 IPv6 局域网设备也实现自动发现。
 *
 * @param {string} ip - 原始 IPv6 字符串
 * @returns {string} 归一化后的 /64 前缀字符串
 */
export function normalizeIpv6To64 (ip) {
  // 去除可能存在的区域标识（如 %eth0）与中括号
  const clean = ip.replace(/^\[|\]$/g, '').split('%')[0].toLowerCase()

  // 处理 :: 缩写展开为完整 8 组 16 位十六进制段
  const parts = clean.split('::')
  if (parts.length > 2) {
    return clean
  }

  let left = parts[0] ? parts[0].split(':').filter(Boolean) : []
  let right = parts.length === 2 && parts[1] ? parts[1].split(':').filter(Boolean) : []

  // 处理 IPv4 映射型 IPv6（如 ::ffff:192.168.1.1）
  const lastRight = right[right.length - 1]
  if (lastRight && lastRight.includes('.')) {
    return `ipv4-mapped:${lastRight}`
  }

  const missing = 8 - (left.length + right.length)
  if (missing < 0) {
    return clean
  }

  const fullGroups = [
    ...left,
    ...new Array(missing).fill('0'),
    ...right
  ].map(group => group.padStart(4, '0'))

  // 取前 4 组作为 /64 前缀
  return `${fullGroups.slice(0, 4).join(':')}::/64`
}

/**
 * 规范化客户端 IP
 *
 * @param {string} rawIp - 请求头中的原始 IP
 * @returns {string} 规范化后的网络标识
 */
export function normalizeClientIp (rawIp) {
  const ip = (rawIp || '').trim()
  if (!ip) return '127.0.0.1'

  // IPv4 映射前缀统一还原为 IPv4
  if (ip.toLowerCase().startsWith('::ffff:')) {
    return ip.slice(7).trim()
  }

  // IPv6 地址归一化到 /64 网段前缀
  if (ip.includes(':')) {
    return normalizeIpv6To64(ip)
  }

  return ip
}

/**
 * 从请求头中提取客户端出口 IP
 * 优先使用 Cloudflare 注入的 CF-Connecting-IP，本地开发回退到 X-Forwarded-For 或回环地址
 *
 * @param {Request} request - HTTP 请求对象
 * @returns {string} 原始客户端 IP
 */
export function extractClientIp (request) {
  const cfIp = request.headers.get('CF-Connecting-IP')
  if (cfIp && cfIp.trim()) {
    return cfIp.trim()
  }

  const forwarded = request.headers.get('X-Forwarded-For')
  if (forwarded && forwarded.trim()) {
    return forwarded.split(',')[0].trim()
  }

  return '127.0.0.1'
}

/**
 * 计算字符串的 SHA-256 十六进制摘要
 *
 * @param {string} input - 输入字符串
 * @returns {Promise<string>} 64 位小写十六进制哈希
 */
async function sha256Hex (input) {
  const bytes = new TextEncoder().encode(input)
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  return Array.from(new Uint8Array(digest))
    .map(b => b.toString(16).padStart(2, '0'))
    .join('')
}

/**
 * 根据请求参数与出口 IP 解析目标房间信息
 *
 * @param {Request} request - HTTP 请求对象
 * @returns {Promise<{ roomKey: string, roomMode: 'auto' | 'code', roomCode: string | null, ipFamily: 'ipv4' | 'ipv6' | 'local' }>}
 */
export async function resolveRoomInfo (request) {
  const url = new URL(request.url)
  const rawRoom = (url.searchParams.get('room') || '').trim()

  if (rawRoom) {
    if (!ROOM_CODE_REGEX.test(rawRoom)) {
      throw new Error('INVALID_ROOM_CODE')
    }
    const normalizedCode = rawRoom.toUpperCase()
    return {
      roomKey: `code:${normalizedCode}`,
      roomMode: 'code',
      roomCode: normalizedCode,
      ipFamily: 'local'
    }
  }

  const rawIp = extractClientIp(request)
  const normalizedIp = normalizeClientIp(rawIp)
  const hash = await sha256Hex(`${ROOM_HASH_PREFIX}${normalizedIp}`)

  let ipFamily = 'ipv4'
  if (normalizedIp === '127.0.0.1' || normalizedIp === '0000:0000:0000:0000::/64') {
    ipFamily = 'local'
  } else if (normalizedIp.includes(':')) {
    ipFamily = 'ipv6'
  }

  return {
    roomKey: `ip:${hash.slice(0, 24)}`,
    roomMode: 'auto',
    roomCode: null,
    ipFamily
  }
}
