// Browser- and Node-safe semver comparison and client version policy evaluation.
import type { ClientVersionPolicy } from './protocol'

export const CLIENT_VERSION_FALLBACK = '0.5.1'

type Semver = [number, number, number, string]

export function parseSemver(raw: string | null | undefined): Semver | null {
  if (typeof raw !== 'string') return null
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(raw.trim())
  if (!match) return null
  return [Number(match[1]), Number(match[2]), Number(match[3]), match[4] ?? '']
}

/** Returns -1 when a < b, 0 when a == b, 1 when a > b. Returns null if either is invalid. */
export function compareSemver(a: string | null | undefined, b: string | null | undefined): number | null {
  const pa = parseSemver(a)
  const pb = parseSemver(b)
  if (!pa || !pb) return null
  for (let i = 0; i < 3; i++) {
    if (pa[i]! < pb[i]!) return -1
    if (pa[i]! > pb[i]!) return 1
  }
  if (!pa[3] && !pb[3]) return 0
  if (!pa[3]) return 1
  if (!pb[3]) return -1
  return pa[3] < pb[3] ? -1 : pa[3] > pb[3] ? 1 : 0
}

export type VersionStatus = {
  level: 'ok' | 'recommended' | 'required'
  targetVersion?: string
  message: string
  downloadUrl?: string
}

export function evaluateVersionPolicy(
  currentVersion: string,
  policy: ClientVersionPolicy | null | undefined
): VersionStatus {
  if (!policy) return { level: 'ok', message: '' }
  if (policy.minVersion) {
    const cmp = compareSemver(currentVersion, policy.minVersion)
    if (cmp !== null && cmp < 0) {
      return {
        level: 'required',
        targetVersion: policy.recommendedVersion || policy.minVersion,
        message: policy.upgradeMessage || `当前 Podpost 版本（${currentVersion}）过低，请尽快升级至 ${policy.recommendedVersion || policy.minVersion} 或更高版本。`,
        ...(policy.downloadUrl ? { downloadUrl: policy.downloadUrl } : {})
      }
    }
  }
  if (policy.recommendedVersion) {
    const cmp = compareSemver(currentVersion, policy.recommendedVersion)
    if (cmp !== null && cmp < 0) {
      return {
        level: 'recommended',
        targetVersion: policy.recommendedVersion,
        message: policy.upgradeMessage || `发现 Podpost 新版本 ${policy.recommendedVersion}（当前 ${currentVersion}），建议尽快升级以获得稳定性与消息防重修复。`,
        ...(policy.downloadUrl ? { downloadUrl: policy.downloadUrl } : {})
      }
    }
  }
  return { level: 'ok', message: '' }
}
