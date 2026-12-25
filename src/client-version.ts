// Resolves the installed Podpost client version from package manifests in Node runtimes.
import { readFileSync } from 'node:fs'
import { CLIENT_VERSION_FALLBACK } from './version-policy'

function readManifestVersion(relativePath: string): string | null {
  try {
    const raw = readFileSync(new URL(relativePath, import.meta.url), 'utf8')
    const parsed = JSON.parse(raw) as { version?: unknown }
    return typeof parsed.version === 'string' && parsed.version.trim() ? parsed.version.trim() : null
  } catch {
    return null
  }
}

export const CLIENT_VERSION: string =
  readManifestVersion('../orca-plugin.json') ??
  readManifestVersion('../agent/package.json') ??
  CLIENT_VERSION_FALLBACK
