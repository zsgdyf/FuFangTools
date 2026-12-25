<!--
  LanTransferView.vue - 局域网文件传输工具
  基于 WebRTC DataChannel 局域网直传 + Cloudflare Workers & Durable Objects 轻量信令
  - 同局域网自动发现（出口 IP 哈希匹配）+ 4 位房间码 / 扫码进房兜底
  - 16KB–64KB 动态分片与背压控制、实时进度与速率展示
  - 移动端大文件内存提醒与直连失败排查提示
-->
<template>
  <ToolLayout
    title="局域网文件传输"
    description="同 Wi-Fi 下设备免登录即开即传，文件经 WebRTC 局域网端到端直传，不经过服务器中转"
    containerClass="container-wide"
  >
    <div class="lan-wrapper">
      <!-- 1. 设备身份与房间控制台 -->
      <section class="lan-control-card">
        <div class="lan-top-row">
          <div class="self-identity">
            <div class="self-icon-badge">
              <component :is="getDeviceIcon(deviceProfile.deviceType)" :size="19" />
            </div>
            <div class="self-meta">
              <span class="self-label">当前设备</span>
              <div v-if="!isEditingName" class="self-name-row">
                <span class="self-name-text">{{ deviceProfile.name }}</span>
                <button class="mini-icon-btn" @click="startEditName" title="修改设备名称">
                  <Pencil :size="12" />
                  <span>改名</span>
                </button>
              </div>
              <div v-else class="self-name-row">
                <input
                  v-model="editingNameText"
                  class="self-name-input"
                  maxlength="32"
                  placeholder="输入设备昵称"
                  @keyup.enter="confirmEditName"
                  @keyup.esc="cancelEditName"
                />
                <button class="mini-icon-btn primary" @click="confirmEditName">保存</button>
                <button class="mini-icon-btn" @click="cancelEditName">取消</button>
              </div>
            </div>
          </div>

          <div :class="['signal-badge', signalState]">
            <span class="signal-dot"></span>
            <span>{{ signalStateLabel }}</span>
          </div>
        </div>

        <!-- 房间模式与 4 位房间码 / 扫码入口 -->
        <div class="room-bar">
          <div class="room-status-group">
            <div class="room-pill">
              <Wifi v-if="roomInfo.mode === 'auto'" :size="15" />
              <Hash v-else :size="15" />
              <span v-if="roomInfo.mode === 'auto'">
                局域网自动发现
                <span v-if="roomInfo.tag" class="room-tag-chip" title="同局域网设备应显示相同的网段指纹；若两台设备指纹不同，请改用 4 位房间码或扫码进房">
                  #{{ roomInfo.tag }}
                </span>
              </span>
              <span v-else>
                房间码 <strong class="room-code-highlight">{{ roomInfo.code }}</strong>
              </span>
            </div>

            <span v-if="roomInfo.mode === 'auto' && autoNetBadgeText" class="net-mode-badge">
              {{ autoNetBadgeText }}
            </span>

            <button
              v-if="roomInfo.mode === 'code'"
              class="action-chip-btn"
              @click="switchToAutoRoom"
              title="回到同局域网自动发现房间"
            >
              <RefreshCw :size="14" />
              <span>返回自动发现</span>
            </button>
          </div>

          <div class="room-actions">
            <form class="room-code-form" @submit.prevent="joinManualRoom">
              <input
                v-model="roomCodeInput"
                class="room-code-input"
                maxlength="4"
                inputmode="text"
                placeholder="4位房间码"
                aria-label="输入 4 位房间码"
              />
              <button
                type="submit"
                class="action-chip-btn"
                :disabled="roomCodeInput.trim().length !== 4"
              >
                加入
              </button>
            </form>

            <button class="action-chip-btn" @click="createRandomRoom" title="创建随机 4 位房间码">
              <Sparkles :size="14" />
              <span>新建房间</span>
            </button>

            <button class="action-chip-btn primary" @click="toggleQrPanel">
              <QrCode :size="14" />
              <span>{{ showQrPanel ? '收起二维码' : '扫码进房' }}</span>
            </button>
          </div>
        </div>

        <!-- 扫码进房展开面板 -->
        <div v-if="showQrPanel && roomInfo.code" class="qr-share-panel">
          <div class="qr-box" v-html="roomQrHtml"></div>
          <div class="qr-info">
            <div class="qr-title">手机扫码直达房间 {{ roomInfo.code }}</div>
            <p class="qr-desc">
              使用手机相机或微信扫描左侧二维码，即可直接进入当前 4 位房间码，不受 IPv4 / IPv6 双栈或代理出口不一致影响。
            </p>
            <div class="qr-btn-row">
              <button class="action-chip-btn" @click="copyRoomLink">
                <Copy :size="14" />
                <span>复制进房链接</span>
              </button>
              <button class="action-chip-btn" @click="createRandomRoom">
                <RefreshCw :size="14" />
                <span>换一个房间码</span>
              </button>
            </div>
          </div>
        </div>
      </section>

      <!-- 轻量操作提示 -->
      <div v-if="toastMessage" class="toast-msg">{{ toastMessage }}</div>

      <!-- 2. 接收方：待确认的文件接收请求 -->
      <section
        v-if="session && session.role === 'receiver' && session.status === 'awaiting-accept'"
        class="transfer-panel"
      >
        <div class="transfer-header">
          <div>
            <div class="transfer-title">
              <Download :size="18" />
              <span>收到来自「{{ session.peerName }}」的文件</span>
            </div>
            <p class="transfer-subtitle">
              共 {{ session.files.length }} 个文件，总计 {{ formatFileSize(session.totalSize) }}（WebRTC 局域网直传）
            </p>
          </div>
        </div>

        <div class="transfer-file-rows">
          <div v-for="file in session.files" :key="file.index" class="transfer-file-row">
            <span class="staged-file-name">{{ file.name }}</span>
            <span class="staged-file-meta">{{ formatFileSize(file.size) }}</span>
          </div>
        </div>

        <!-- 移动端或大文件内存占用提醒 -->
        <div v-if="shouldShowMemoryWarning(session.totalSize)" class="notice-banner warning">
          <AlertTriangle :size="16" class="notice-icon" />
          <div>
            <strong>大文件内存占用提醒：</strong>
            浏览器接收文件时会先在内存中暂存数据分片再合并保存。当前批次总计
            <strong>{{ formatFileSize(session.totalSize) }}</strong>
            <span v-if="deviceProfile.isMobile">，移动端浏览器可用内存较紧，建议单次控制在 200MB–300MB 以内，接收期间请保持页面在前台，避免内存不足导致页面刷新。</span>
            <span v-else>，传输期间请勿关闭当前标签页，接收完毕后可及时点击“释放内存”。</span>
          </div>
        </div>

        <div class="btn-group">
          <button class="btn-calc" @click="acceptOffer">
            <Check :size="16" />
            <span>接收并保存</span>
          </button>
          <button class="btn-clear" @click="rejectOffer">
            <X :size="16" />
            <span>拒绝</span>
          </button>
        </div>
      </section>

      <!-- 3. 实时传输进度与状态面板 -->
      <section
        v-if="session && !(session.role === 'receiver' && session.status === 'awaiting-accept')"
        :class="['transfer-panel', `status-${session.status}`]"
      >
        <div class="transfer-header">
          <div>
            <div class="transfer-title">
              <Send v-if="session.role === 'sender'" :size="17" />
              <Download v-else :size="17" />
              <span>
                {{ session.role === 'sender' ? `发送至「${session.peerName}」` : `接收自「${session.peerName}」` }}
              </span>
            </div>
            <p class="transfer-subtitle">{{ session.statusText }}</p>
          </div>

          <div class="room-actions">
            <button
              v-if="!session.finished"
              class="action-chip-btn"
              @click="cancelTransfer"
            >
              <X :size="14" />
              <span>取消传输</span>
            </button>
            <button
              v-else
              class="action-chip-btn"
              @click="dismissSession"
            >
              关闭
            </button>
          </div>
        </div>

        <!-- 进度条与速率指标 -->
        <template v-if="session.totalSize > 0">
          <div class="progress-track">
            <div class="progress-fill" :style="{ width: `${session.percent}%` }"></div>
          </div>
          <div class="progress-stats">
            <span class="progress-percent">{{ session.percent }}%</span>
            <span>{{ formatFileSize(session.transferredBytes) }} / {{ formatFileSize(session.totalSize) }}</span>
            <span v-if="session.status === 'transferring' && session.speedBytesPerSec > 0">
              {{ formatSpeed(session.speedBytesPerSec) }} · {{ formatEta(session.etaSeconds) }}
            </span>
            <span v-if="session.chunkSize">分片 {{ Math.round(session.chunkSize / 1024) }} KB</span>
          </div>
        </template>

        <!-- 文件传输清单 -->
        <div v-if="session.files.length > 0" class="transfer-file-rows">
          <div v-for="file in session.files" :key="file.index" class="transfer-file-row">
            <span class="staged-file-name">{{ file.name }}</span>
            <div class="staged-file-meta">
              <span>{{ formatFileSize(file.size) }}</span>
              <span :class="['file-status-tag', file.status]">
                {{ getFileStatusLabel(file.status) }}
              </span>
            </div>
          </div>
        </div>

        <!-- 直连失败排查提示 -->
        <div
          v-if="session.status === 'failed' && !session.diagnostics?.skipTroubleshooting"
          class="notice-banner danger"
        >
          <ShieldAlert :size="17" class="notice-icon" />
          <div>
            <strong>局域网直连失败？请依次排查：</strong>
            <div v-if="diagnosticSummaryText" class="diagnostic-line">
              {{ diagnosticSummaryText }}
            </div>
            <ul class="troubleshoot-list">
              <li v-if="session.diagnostics?.code === 'REMOTE_NO_ANSWER'">
                <strong>对方未响应握手：</strong>手机 Safari 锁屏或切到后台会立刻冻结网页连接，请点亮对方屏幕停留在当前页面，并点击「刷新」后重试。
              </li>
              <li>
                <strong>代理 TUN / Fake-IP 影响：</strong>即使代理规则放行了局域网 IP 段，<strong>TUN 虚拟网卡或 Fake-IP DNS 仍会拦截浏览器用于内网发现的 <code>*.local</code>（mDNS）解析与 STUN UDP</strong>，建议临时关闭 TUN 模式测试。
              </li>
              <li>
                <strong>Windows 防火墙限制：</strong>请确认电脑当前 Wi-Fi 网络配置为「专用网络」，而非拦截入站 UDP 的「公用网络」。
              </li>
              <li>
                <strong>路由器隔离限制：</strong>检查路由器是否开启了 <strong>AP 隔离（客户端隔离）</strong> 或连接了 <strong>访客 Wi-Fi</strong>（本工具不经 TURN 中转，需双方内网直通）。
              </li>
            </ul>
          </div>
        </div>
      </section>

      <!-- 4. 在线设备发现区 -->
      <section class="section-block">
        <div class="section-header">
          <h2 class="section-title">
            <Radio :size="17" />
            <span>同房间在线设备</span>
          </h2>
          <div class="section-header-right">
            <button
              class="mini-icon-btn"
              @click="refreshPeers"
              title="重新探测局域网出口并刷新在线设备"
            >
              <RefreshCw :size="12" />
              <span>刷新</span>
            </button>
            <span class="section-count">{{ peers.length }} 台在线</span>
          </div>
        </div>

        <div v-if="peers.length > 0" class="peer-grid">
          <button
            v-for="peer in peers"
            :key="peer.peerId"
            type="button"
            :class="[
              'peer-card',
              {
                selected: selectedPeerId === peer.peerId,
                'drag-over': dragOverPeerId === peer.peerId
              }
            ]"
            @click="selectPeer(peer)"
            @dragover.prevent="dragOverPeerId = peer.peerId"
            @dragleave="onPeerDragLeave(peer)"
            @drop.prevent="onDropFilesToPeer(peer, $event)"
          >
            <div class="peer-avatar">
              <component :is="getDeviceIcon(peer.deviceType)" :size="19" />
            </div>
            <div class="peer-info">
              <div class="peer-name">{{ peer.name }}</div>
              <div class="peer-hint">
                {{ selectedPeerId === peer.peerId ? '已选中 · 可在下方选文件或拖放至此' : '点击选中或直接拖入文件发送' }}
              </div>
            </div>
          </button>
        </div>

        <div v-else class="empty-peers-box">
          <div class="empty-peers-icon">
            <Wifi :size="20" />
          </div>
          <div class="empty-peers-title">正在等待同局域网的其他设备加入...</div>
          <p class="empty-peers-desc">
            请在同一 Wi-Fi 下的另一台手机或电脑上打开本页面，设备将自动出现在这里。
            <br />
            如果另一台设备仍未出现（常见于 IPv4 / IPv6 双栈或开启代理导致出口 IP 不一致），请点击上方
            <strong>「扫码进房」</strong> 或输入相同 <strong>4 位房间码</strong>。
          </p>
        </div>
      </section>

      <!-- 5. 文件选择与发送区 -->
      <section class="section-block">
        <div class="section-header">
          <h2 class="section-title">
            <UploadCloud :size="17" />
            <span>选择要发送的文件</span>
          </h2>
          <span v-if="selectedPeer" class="section-count">发给：{{ selectedPeer.name }}</span>
        </div>

        <div
          :class="['dropzone-card', { active: isDropzoneActive, disabled: isTransferBusy }]"
          @click="openFilePicker"
          @dragover.prevent="onDropzoneDragOver"
          @dragleave="isDropzoneActive = false"
          @drop.prevent="onDropzoneDrop"
        >
          <UploadCloud :size="26" style="color: var(--primary)" />
          <div class="dropzone-title">
            {{ isDropzoneActive ? '松开鼠标即可添加文件' : '点击选择文件，或将文件拖拽到此处' }}
          </div>
          <div class="dropzone-sub">
            支持多文件批量直传 · 16KB–64KB 分片流式读取 · 不限文件格式
          </div>
          <input
            ref="fileInputRef"
            type="file"
            multiple
            class="hidden-file-input"
            @change="onFileInputChange"
          />
        </div>

        <!-- 已选待发送文件列表 -->
        <div v-if="stagedFiles.length > 0" class="staged-files-panel">
          <div class="section-header">
            <span class="section-title" style="font-size: 0.88rem">
              已选 {{ stagedFiles.length }} 个文件（共 {{ formatFileSize(stagedTotalSize) }}）
            </span>
            <button class="mini-icon-btn" @click="stagedFiles = []">清空列表</button>
          </div>

          <div class="staged-file-list">
            <div v-for="(file, idx) in stagedFiles" :key="`${file.name}-${file.size}-${idx}`" class="staged-file-item">
              <span class="staged-file-name">{{ file.name }}</span>
              <div class="staged-file-meta">
                <span>{{ formatFileSize(file.size) }}</span>
                <button class="remove-file-btn" @click="removeStagedFile(idx)" title="移除">
                  <X :size="14" />
                </button>
              </div>
            </div>
          </div>

          <!-- 如果发送给可能为移动端的设备且文件较大，提前友好提示 -->
          <div v-if="stagedTotalSize >= 150 * 1024 * 1024" class="notice-banner info">
            <AlertTriangle :size="15" class="notice-icon" style="color: #d97706" />
            <span>
              待发送文件总计 {{ formatFileSize(stagedTotalSize) }}。若接收方为手机浏览器，受移动端内存限制，建议单次控制在 200MB–300MB 以内以获得最稳妥的接收体验。
            </span>
          </div>

          <div class="btn-group">
            <button
              class="btn-calc"
              :disabled="!selectedPeer || isTransferBusy"
              @click="startSendingStagedFiles"
            >
              <Send :size="15" />
              <span>{{ selectedPeer ? `发送给「${selectedPeer.name}」` : '请先在上方选择接收设备' }}</span>
            </button>
            <button class="btn-clear" @click="openFilePicker">继续添加</button>
          </div>
        </div>
      </section>

      <!-- 6. 已接收文件列表 -->
      <section v-if="receivedFiles.length > 0" class="section-block">
        <div class="section-header">
          <h2 class="section-title">
            <CheckCircle2 :size="17" style="color: #16a34a" />
            <span>本次已接收文件</span>
          </h2>
          <button class="mini-icon-btn" @click="releaseAllReceivedMemory">
            <Trash2 :size="12" />
            <span>全部释放内存</span>
          </button>
        </div>

        <div class="received-list">
          <div v-for="item in receivedFiles" :key="item.id" class="received-item">
            <div class="received-meta">
              <div class="received-name">{{ item.name }}</div>
              <div class="received-sub">
                {{ formatFileSize(item.size) }} · 来自 {{ item.fromName }}
              </div>
            </div>
            <div class="received-actions">
              <a
                v-if="item.downloadUrl"
                :href="item.downloadUrl"
                :download="item.name"
                class="action-chip-btn"
                style="text-decoration: none"
              >
                <Download :size="14" />
                <span>再次保存</span>
              </a>
              <button class="action-chip-btn" @click="releaseReceivedItem(item.id)">
                释放内存
              </button>
            </div>
          </div>
        </div>
      </section>

      <!-- 7. 隐私与原理说明 + 排查折叠 -->
      <footer class="privacy-footer">
        <div class="privacy-summary">
          <span class="privacy-inline">
            <ShieldCheck :size="15" style="color: #16a34a" />
            <span>文件全程经 WebRTC DataChannel 局域网端到端加密直传，绝不经过服务器存储或中转。</span>
          </span>
          <button class="link-toggle-btn" @click="showHelpGuide = !showHelpGuide">
            {{ showHelpGuide ? '收起常见问题' : '无法发现设备 / 直连失败？' }}
          </button>
        </div>

        <div v-if="showHelpGuide" class="notice-banner info">
          <ShieldAlert :size="16" class="notice-icon" />
          <div>
            <strong>局域网直连常见排查建议：</strong>
            <ul class="troubleshoot-list">
              <li><strong>看不到同 Wi-Fi 设备：</strong>不同设备分别使用 IPv4 / IPv6 出口或某台设备开启代理时，出口 IP 会不同；请直接点击「扫码进房」或输入相同 4 位房间码。</li>
              <li><strong>一直连接中或直连失败：</strong>请关闭代理软件（尤其是 Clash / VPN 的 TUN 接管模式），确认路由器未开启「AP 隔离 / 访客网络」，并允许浏览器通过本地防火墙。</li>
              <li><strong>移动端大文件提醒：</strong>浏览器受沙盒限制需在内存中拼接分片后再触发下载，手机端建议单次传输不超过 200MB–300MB，传输完可点击「释放内存」。</li>
            </ul>
          </div>
        </div>
      </footer>
    </div>
  </ToolLayout>
</template>

<script setup>
import { ref, computed, watch, onMounted, onUnmounted } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import qrcode from 'qrcode-generator'
import {
  Wifi,
  Hash,
  QrCode,
  Laptop,
  Smartphone,
  Tablet,
  Pencil,
  Sparkles,
  RefreshCw,
  Copy,
  Radio,
  UploadCloud,
  Send,
  Download,
  Check,
  X,
  AlertTriangle,
  ShieldAlert,
  ShieldCheck,
  CheckCircle2,
  Trash2
} from 'lucide-vue-next'
import ToolLayout from '../components/ToolLayout.vue'
import {
  LanTransferClient,
  detectDeviceProfile,
  generateRoomCode,
  formatFileSize,
  formatSpeed,
  formatEta
} from '../utils/lanTransferClient.js'

const route = useRoute()
const router = useRouter()

// 本机设备信息
const deviceProfile = ref(detectDeviceProfile())
const isEditingName = ref(false)
const editingNameText = ref('')

// 信令与房间状态
const signalState = ref('connecting')
const signalMessage = ref('正在连接信令房间...')
const roomInfo = ref({ mode: 'auto', code: null, tag: '', ipFamily: 'ipv4' })
const roomCodeInput = ref('')
const showQrPanel = ref(false)
const roomQrHtml = ref('')

// 在线设备列表与选中状态
const peers = ref([])
const selectedPeerId = ref(null)
const dragOverPeerId = ref(null)

// 文件选择与发送队列
const fileInputRef = ref(null)
const isDropzoneActive = ref(false)
const stagedFiles = ref([])

// 当前传输会话与已接收文件列表
const session = ref(null)
const receivedFiles = ref([])

// 帮助展开与轻提示
const showHelpGuide = ref(false)
const toastMessage = ref('')
let toastTimer = null
let client = null

/** 自动发现网络模式标签 */
const autoNetBadgeText = computed(() => {
  if (signalState.value !== 'connected') return ''
  if (roomInfo.value.ipFamily === 'ipv4-stun') return 'IPv4 统一识别'
  if (roomInfo.value.ipFamily === 'ipv4') return 'IPv4 识别'
  if (roomInfo.value.ipFamily === 'ipv6') return 'IPv6 /64 识别'
  return ''
})

/** 建连失败时的精简技术诊断摘要 */
const diagnosticSummaryText = computed(() => {
  const diag = session.value?.diagnostics
  if (!diag || diag.skipTroubleshooting) return ''
  const parts = []
  if (typeof diag.remoteAnswered === 'boolean') {
    parts.push(diag.remoteAnswered ? '已收到对端应答' : '未收到对端应答')
  }
  if (diag.iceState) {
    parts.push(`ICE: ${diag.iceState}`)
  }
  if (Array.isArray(diag.localCandidates)) {
    parts.push(`本端候选: ${diag.localCandidates.length > 0 ? diag.localCandidates.join(', ') : '无'}`)
  }
  if (Array.isArray(diag.remoteCandidates)) {
    parts.push(`对端候选: ${diag.remoteCandidates.length > 0 ? diag.remoteCandidates.join(', ') : '无'}`)
  }
  return parts.join(' · ')
})

/** 信令连接状态文案 */
const signalStateLabel = computed(() => {
  if (signalState.value === 'connected') return '信令已就绪'
  if (signalState.value === 'reconnecting') return '网络重连中...'
  if (signalState.value === 'error') return '信令连接异常'
  return '正在连接...'
})

/** 当前选中的目标设备对象 */
const selectedPeer = computed(() => {
  return peers.value.find(p => p.peerId === selectedPeerId.value) || null
})

/** 待发送文件总字节数 */
const stagedTotalSize = computed(() => {
  return stagedFiles.value.reduce((sum, f) => sum + (f.size || 0), 0)
})

/** 当前是否有未结束的传输任务 */
const isTransferBusy = computed(() => {
  return Boolean(session.value && !session.value.finished)
})

/**
 * 根据设备类型返回对应矢量图标组件
 */
function getDeviceIcon (type) {
  if (type === 'mobile') return Smartphone
  if (type === 'tablet') return Tablet
  return Laptop
}

/**
 * 显示短时轻提示
 */
function showToast (msg) {
  toastMessage.value = msg
  if (toastTimer) clearTimeout(toastTimer)
  toastTimer = setTimeout(() => {
    toastMessage.value = ''
  }, 2600)
}

/**
 * 判断是否需要展示大文件内存提醒
 * 移动端 >= 100MB 或 桌面端 >= 500MB
 */
function shouldShowMemoryWarning (totalBytes) {
  const threshold = deviceProfile.value.isMobile
    ? 100 * 1024 * 1024
    : 500 * 1024 * 1024
  return totalBytes >= threshold
}

/**
 * 获取单文件传输状态中文标签
 */
function getFileStatusLabel (status) {
  if (status === 'completed') return '已完成'
  if (status === 'transferring') return '传输中'
  return '等待中'
}

/**
 * 生成房间直达链接（兼容 Hash 路由）
 */
function buildRoomShareUrl (code) {
  const base = `${window.location.origin}${window.location.pathname}`
  return `${base}#/lan-transfer?room=${encodeURIComponent(code)}`
}

/**
 * 渲染扫码进房二维码 HTML
 */
function refreshQrCode (code) {
  if (!code) {
    roomQrHtml.value = ''
    return
  }
  try {
    const qr = qrcode(0, 'M')
    qr.addData(buildRoomShareUrl(code))
    qr.make()
    roomQrHtml.value = qr.createImgTag(5, 6)
  } catch {
    roomQrHtml.value = ''
  }
}

/**
 * 同步当前房间码到地址栏 query，方便直接复制或刷新保持
 */
function syncRouteRoomQuery (code) {
  const current = typeof route.query.room === 'string' ? route.query.room.toUpperCase() : ''
  const next = code ? code.toUpperCase() : ''
  if (current === next) return

  router.replace({
    path: '/lan-transfer',
    query: next ? { room: next } : {}
  })
}

/**
 * 切换到指定房间（null 表示局域网自动发现）
 */
function connectRoom (roomCode = null) {
  if (!client) return
  if (isTransferBusy.value) {
    showToast('请先完成或取消当前传输，再切换房间')
    return
  }
  peers.value = []
  selectedPeerId.value = null
  const normalized = roomCode ? roomCode.trim().toUpperCase() : null
  syncRouteRoomQuery(normalized)
  client.connect(normalized)
  if (normalized) {
    refreshQrCode(normalized)
  } else {
    showQrPanel.value = false
    roomQrHtml.value = ''
  }
}

/** 手动输入 4 位房间码加入 */
function joinManualRoom () {
  const code = roomCodeInput.value.trim().toUpperCase()
  if (!/^[A-Z0-9]{4}$/.test(code)) {
    showToast('请输入 4 位数字或字母房间码')
    return
  }
  roomCodeInput.value = ''
  connectRoom(code)
  showToast(`正在进入房间 ${code}`)
}

/** 创建随机 4 位房间码并自动展开二维码 */
function createRandomRoom () {
  const code = generateRoomCode()
  showQrPanel.value = true
  connectRoom(code)
  showToast(`已创建房间 ${code}，可扫码或输入房间码加入`)
}

/** 返回局域网自动发现房间 */
function switchToAutoRoom () {
  connectRoom(null)
  showToast('已切换回局域网自动发现模式')
}

/** 重新探测局域网出口并刷新在线设备 */
function refreshPeers () {
  client?.refreshDiscovery()
  showToast('正在刷新同局域网设备列表...')
}

/** 展开/收起扫码进房二维码（若当前为自动发现模式，则自动新建 4 位房间确保扫码直达） */
function toggleQrPanel () {
  if (showQrPanel.value) {
    showQrPanel.value = false
    return
  }
  if (roomInfo.value.mode !== 'code' || !roomInfo.value.code) {
    createRandomRoom()
    return
  }
  refreshQrCode(roomInfo.value.code)
  showQrPanel.value = true
}

/** 复制房间直达链接 */
async function copyRoomLink () {
  if (!roomInfo.value.code) return
  const link = buildRoomShareUrl(roomInfo.value.code)
  try {
    await navigator.clipboard.writeText(link)
    showToast('房间链接已复制到剪贴板')
  } catch {
    showToast(`房间码：${roomInfo.value.code}`)
  }
}

/** 设备改名交互 */
function startEditName () {
  editingNameText.value = deviceProfile.value.name
  isEditingName.value = true
}

function confirmEditName () {
  const trimmed = editingNameText.value.trim().slice(0, 32)
  if (!trimmed) {
    showToast('设备名称不能为空')
    return
  }
  deviceProfile.value.name = trimmed
  isEditingName.value = false
  client?.updateDeviceName(trimmed)
  showToast('设备名称已更新')
}

function cancelEditName () {
  isEditingName.value = false
}

/** 选择目标设备 */
function selectPeer (peer) {
  selectedPeerId.value = peer.peerId
}

/** 打开系统文件选择器 */
function openFilePicker () {
  if (isTransferBusy.value) {
    showToast('当前正在传输文件，请稍候')
    return
  }
  fileInputRef.value?.click()
}

/** 添加文件到待发送列表 */
function appendFiles (fileList) {
  if (!fileList || fileList.length === 0) return
  const added = Array.from(fileList)
  stagedFiles.value = [...stagedFiles.value, ...added]
}

function onFileInputChange (event) {
  appendFiles(event.target.files)
  // 重置 input 以便可重复选择同名文件
  event.target.value = ''
}

function onDropzoneDragOver () {
  if (!isTransferBusy.value) {
    isDropzoneActive.value = true
  }
}

function onPeerDragLeave (peer) {
  if (dragOverPeerId.value === peer.peerId) {
    dragOverPeerId.value = null
  }
}

function onDropzoneDrop (event) {
  isDropzoneActive.value = false
  if (isTransferBusy.value) return
  appendFiles(event.dataTransfer?.files)
}

/** 直接将文件拖放到某台设备卡片上立即发起发送 */
async function onDropFilesToPeer (peer, event) {
  dragOverPeerId.value = null
  if (isTransferBusy.value) {
    showToast('当前已有传输任务进行中')
    return
  }
  const files = Array.from(event.dataTransfer?.files || [])
  if (files.length === 0) return
  selectedPeerId.value = peer.peerId
  await triggerSend(peer, files)
}

function removeStagedFile (index) {
  stagedFiles.value.splice(index, 1)
}

async function startSendingStagedFiles () {
  if (!selectedPeer.value) {
    showToast('请先选择接收设备')
    return
  }
  if (stagedFiles.value.length === 0) {
    showToast('请先选择要发送的文件')
    return
  }
  const filesToSend = [...stagedFiles.value]
  stagedFiles.value = []
  await triggerSend(selectedPeer.value, filesToSend)
}

async function triggerSend (peer, files) {
  try {
    await client.sendFilesToPeer(peer, files)
  } catch (err) {
    showToast(err?.message || '无法发起文件发送')
  }
}

function acceptOffer () {
  client?.acceptIncomingOffer()
}

function rejectOffer () {
  client?.rejectIncomingOffer()
}

function cancelTransfer () {
  client?.cancelCurrentTransfer()
}

function dismissSession () {
  client?.clearFinishedSession()
}

/** 释放单条已接收文件的 Blob URL 内存 */
function releaseReceivedItem (id) {
  const index = receivedFiles.value.findIndex(item => item.id === id)
  if (index === -1) return
  const [removed] = receivedFiles.value.splice(index, 1)
  if (removed?.downloadUrl) {
    URL.revokeObjectURL(removed.downloadUrl)
  }
}

/** 释放全部已接收文件的 Blob URL 内存 */
function releaseAllReceivedMemory () {
  for (const item of receivedFiles.value) {
    if (item.downloadUrl) {
      URL.revokeObjectURL(item.downloadUrl)
    }
  }
  receivedFiles.value = []
  showToast('已释放本次接收文件的缓存内存')
}

// 当在线设备列表变化时，若当前未选中设备且仅有 1 台在线设备，自动选中提升操作效率
watch(peers, (nextPeers) => {
  if (selectedPeerId.value && !nextPeers.some(p => p.peerId === selectedPeerId.value)) {
    selectedPeerId.value = null
  }
  if (!selectedPeerId.value && nextPeers.length === 1) {
    selectedPeerId.value = nextPeers[0].peerId
  }
})

onMounted(() => {
  client = new LanTransferClient({
    signalStateChange: ({ state, message }) => {
      signalState.value = state
      signalMessage.value = message
    },
    welcome: ({ self, room, peers: initialPeers }) => {
      if (self?.name) {
        deviceProfile.value.name = self.name
      }
      roomInfo.value = room || { mode: 'auto', code: null, ipFamily: 'ipv4' }
      peers.value = initialPeers || []
      if (roomInfo.value.mode === 'code' && roomInfo.value.code) {
        refreshQrCode(roomInfo.value.code)
      }
    },
    peersChange: (nextPeers) => {
      peers.value = nextPeers || []
    },
    selfChange: (self) => {
      if (self?.name) {
        deviceProfile.value.name = self.name
      }
    },
    sessionChange: (snapshot) => {
      session.value = snapshot
    },
    fileReceived: (fileItem) => {
      receivedFiles.value.unshift(fileItem)
      showToast(`已保存：${fileItem.name}`)
    },
    error: (errMsg) => {
      showToast(errMsg)
    }
  })

  // 如果 URL 带有 ?room=XXXX（如扫码进房），直接加入该 4 位房间
  const queryRoom = typeof route.query.room === 'string' ? route.query.room.trim().toUpperCase() : ''
  if (/^[A-Z0-9]{4}$/.test(queryRoom)) {
    client.connect(queryRoom)
    refreshQrCode(queryRoom)
  } else {
    client.connect(null)
  }
})

onUnmounted(() => {
  if (toastTimer) clearTimeout(toastTimer)
  for (const item of receivedFiles.value) {
    if (item.downloadUrl) {
      URL.revokeObjectURL(item.downloadUrl)
    }
  }
  client?.destroy()
  client = null
})
</script>

<style scoped>
@import '../styles/lan-transfer.css';
</style>
