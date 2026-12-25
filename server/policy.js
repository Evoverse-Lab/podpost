'use strict'

const { ApiError } = require('./http')

const DEFAULT_RATE_BURST = 20
const DEFAULT_RATE_PER_SEC = 5
const DEFAULT_NOTICE_INTERVAL_MS = 24 * 60 * 60 * 1000
const NATIVE_BANNER_VERSION = '0.5.1'

function parseSemver(raw) {
  if (typeof raw !== 'string') return null
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(raw.trim())
  if (!match) return null
  return [Number(match[1]), Number(match[2]), Number(match[3]), match[4] ?? '']
}

function compareSemver(a, b) {
  const pa = parseSemver(a)
  const pb = parseSemver(b)
  if (!pa || !pb) return null
  for (let i = 0; i < 3; i++) {
    if (pa[i] < pb[i]) return -1
    if (pa[i] > pb[i]) return 1
  }
  if (!pa[3] && !pb[3]) return 0
  if (!pa[3]) return 1
  if (!pb[3]) return -1
  return pa[3] < pb[3] ? -1 : pa[3] > pb[3] ? 1 : 0
}

function positiveNumber(raw, fallback) {
  if (raw === undefined || raw === null || raw === '') return fallback
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? n : fallback
}

function trimmed(raw) {
  return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined
}

function readClientVersion(req) {
  const value = req?.headers?.['x-podpost-client-version']
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

class SenderRateLimiter {
  constructor(options = {}) {
    this.disabled = options.disabled === true || process.env.RATE_LIMIT_DISABLED === '1'
    this.burst = positiveNumber(options.burst ?? process.env.RATE_LIMIT_BURST, DEFAULT_RATE_BURST)
    this.perSec = positiveNumber(options.perSec ?? process.env.RATE_LIMIT_PER_SEC, DEFAULT_RATE_PER_SEC)
    this.now = options.now ?? Date.now
    this.buckets = new Map()
  }

  /** Consumes 1 token for `owner`, or throws HTTP 429 with `Retry-After` guidance. */
  consume(owner) {
    if (this.disabled) return
    const now = this.now()
    let bucket = this.buckets.get(owner)
    if (!bucket) {
      bucket = { tokens: this.burst, updatedAt: now }
      this.buckets.set(owner, bucket)
    } else {
      const elapsedSec = Math.max(0, (now - bucket.updatedAt) / 1000)
      bucket.tokens = Math.min(this.burst, bucket.tokens + elapsedSec * this.perSec)
      bucket.updatedAt = now
    }
    if (bucket.tokens >= 1) {
      bucket.tokens -= 1
      return
    }
    const missing = 1 - bucket.tokens
    const retryAfter = Math.max(1, Math.ceil(missing / this.perSec))
    throw new ApiError(
      429,
      'rate_limited',
      '发送过于频繁，请将 Podpost 客户端升级至最新版本以修复异常重试。(Too many messages; please upgrade your Podpost client to the latest version.)',
      { retryAfter },
      { 'Retry-After': String(retryAfter) }
    )
  }
}

class ClientVersionPolicyManager {
  constructor(store, options = {}) {
    this.store = store
    this.now = options.now ?? Date.now
    this.recommendedVersion = trimmed(options.recommendedVersion ?? process.env.RECOMMENDED_CLIENT_VERSION)
    this.minVersion = trimmed(options.minVersion ?? process.env.MIN_CLIENT_VERSION)
    this.upgradeMessage = trimmed(options.upgradeMessage ?? process.env.CLIENT_UPGRADE_MESSAGE)
    this.downloadUrl = trimmed(options.downloadUrl ?? process.env.CLIENT_DOWNLOAD_URL)
    this.noticeIntervalMs = positiveNumber(
      options.noticeIntervalMs ?? process.env.UPGRADE_NOTICE_INTERVAL_MS,
      DEFAULT_NOTICE_INTERVAL_MS
    )
  }

  /** Public policy payload returned on `/api/health` and `/api/me` when configured. */
  publicPolicy() {
    if (!this.recommendedVersion && !this.minVersion) return undefined
    const target = this.recommendedVersion || this.minVersion
    return {
      ...(this.minVersion ? { minVersion: this.minVersion } : {}),
      ...(this.recommendedVersion ? { recommendedVersion: this.recommendedVersion } : {}),
      upgradeMessage: this.upgradeMessage || `请将 Podpost 客户端升级至 ${target} 或更高版本以获得稳定性与消息防重修复。`,
      ...(this.downloadUrl ? { downloadUrl: this.downloadUrl } : {})
    }
  }

  isBelow(clientVersion, requiredVersion) {
    if (!requiredVersion) return false
    if (!clientVersion) return true
    const cmp = compareSemver(clientVersion, requiredVersion)
    return cmp === null || cmp < 0
  }

  /** Hard interception mode: rejects send requests with HTTP 426 when `MIN_CLIENT_VERSION` is configured. */
  enforceSendMinimum(req) {
    if (!this.minVersion) return
    const clientVersion = readClientVersion(req)
    if (!this.isBelow(clientVersion, this.minVersion)) return
    const target = this.recommendedVersion || this.minVersion
    const baseMsg = this.upgradeMessage ||
      `当前 Podpost 客户端版本过低，请升级至 ${target} 或更高版本后再发送消息。(Your Podpost client is outdated; please upgrade to ${target} or newer before sending messages.)`
    const fullMsg = this.downloadUrl ? `${baseMsg} ${this.downloadUrl}` : baseMsg
    throw new ApiError(426, 'upgrade_required', fullMsg, {
      minVersion: this.minVersion,
      ...(this.recommendedVersion ? { recommendedVersion: this.recommendedVersion } : {}),
      ...(this.downloadUrl ? { downloadUrl: this.downloadUrl } : {})
    })
  }

  /** Soft prompt mode: pushes a visible synthetic `new_message` card at most once per 24h
   *  to legacy clients (missing header or < 0.5.1) that cannot render the native banner yet. */
  maybeNotifyLegacy(owner, req) {
    const target = this.recommendedVersion || this.minVersion
    if (!target) return false
    const clientVersion = readClientVersion(req)
    if (!this.isBelow(clientVersion, target)) return false
    // Clients >= 0.5.1 render the native structured `clientVersionPolicy` top banner.
    if (clientVersion && !this.isBelow(clientVersion, NATIVE_BANNER_VERSION)) return false

    const now = this.now()
    const existing = this.store
      .query('SELECT notified_at, target_version FROM client_upgrade_notices WHERE owner=?')
      .get(owner)
    if (existing && existing.target_version === target && now - existing.notified_at < this.noticeIntervalMs) {
      return false
    }

    const dayBucket = Math.floor(now / this.noticeIntervalMs)
    const noticeId = `podpost-upgrade:${target}:${dayBucket}`
    const title = `请升级 Podpost 客户端至 ${target}`
    const lines = [
      this.upgradeMessage || `检测到你正在使用旧版 Podpost 客户端（${clientVersion || '< 0.5.1'}），建议尽快升级至 **${target}**。`,
      '',
      '新版已从架构层面修复大卡片本地缓存超限、异常重连与自动回传重复发送问题。',
      ...(this.downloadUrl ? ['', `升级地址：${this.downloadUrl}`] : []),
      '',
      '（此提示由服务端自动发送，每 24 小时最多提醒一次；升级后将不再收到。）'
    ]
    const payload = {
      id: noticeId,
      threadId: 'podpost-system',
      from: 'podpost-system',
      to: owner,
      type: 'card',
      card: {
        kind: 'info',
        title,
        content: lines.join('\n'),
        tags: ['system-notice', 'upgrade']
      },
      at: now,
      read: false
    }
    this.store.write(() => {
      this.store
        .query(`INSERT INTO client_upgrade_notices(owner, notified_at, target_version) VALUES (?,?,?)
          ON CONFLICT(owner) DO UPDATE SET notified_at=excluded.notified_at, target_version=excluded.target_version`)
        .run(owner, now, target)
      this.store.event(owner, 'new_message', payload)
    })
    return true
  }
}

module.exports = {
  SenderRateLimiter,
  ClientVersionPolicyManager,
  readClientVersion,
  compareSemver
}
