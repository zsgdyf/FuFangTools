/**
 * Cloudflare Pages Function: 局域网文件传输 WebSocket 信令入口 (/api/lan-signal)
 *
 * 通过 Cloudflare Pages 绑定的外部 Durable Object（LAN_TRANSFER_ROOM -> fufang-lan-signaling）
 * 实现同源 WebSocket 信令转发：
 * - 自动模式：读取 CF-Connecting-IP 哈希作为默认房间 ID，实现同局域网设备免配对自动发现
 * - 手动模式：使用 ?room=XXXX 4 位房间码进入指定房间，兜底双栈或代理导致的出口 IP 不一致
 */
import { resolveRoomInfo } from '../../workers/lan-signaling/src/room.js'

export async function onRequest (context) {
  const { request, env } = context

  // 校验 Durable Object 绑定是否已就绪
  if (!env || !env.LAN_TRANSFER_ROOM) {
    return new Response(
      JSON.stringify({
        error: '信令服务尚未配置 Durable Object 绑定（LAN_TRANSFER_ROOM）'
      }),
      {
        status: 503,
        headers: { 'Content-Type': 'application/json; charset=utf-8' }
      }
    )
  }

  // 检查 WebSocket 升级头
  const upgradeHeader = request.headers.get('Upgrade')
  if (!upgradeHeader || upgradeHeader.toLowerCase() !== 'websocket') {
    return new Response(
      JSON.stringify({
        service: 'fufang-lan-signal-proxy',
        status: 'ok',
        message: '请使用 WebSocket 协议连接此信令端点'
      }),
      {
        status: 426,
        headers: { 'Content-Type': 'application/json; charset=utf-8' }
      }
    )
  }

  // 根据出口 IP 哈希或 4 位房间码解析房间标识
  let roomInfo
  try {
    roomInfo = await resolveRoomInfo(request)
  } catch (err) {
    if (err && err.message === 'INVALID_ROOM_CODE') {
      return new Response(
        JSON.stringify({ error: '房间码必须为 4 位数字或字母' }),
        {
          status: 400,
          headers: { 'Content-Type': 'application/json; charset=utf-8' }
        }
      )
    }
    return new Response(
      JSON.stringify({ error: '解析局域网房间标识失败' }),
      {
        status: 500,
        headers: { 'Content-Type': 'application/json; charset=utf-8' }
      }
    )
  }

  // 使用 idFromName 确保跨兼容性日期的稳定路由
  const roomId = env.LAN_TRANSFER_ROOM.idFromName(roomInfo.roomKey)
  const stub = env.LAN_TRANSFER_ROOM.get(roomId)

  // 透传房间模式元数据（不向 DO 或前端暴露真实 IP）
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
