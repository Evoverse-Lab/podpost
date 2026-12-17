import type { PlatformPath } from 'node:path'

/** Shared by CLI discovery and the self-contained installer sent to SSH targets. */
export function windowsCliPaths(path: PlatformPath) {
  type Env = Record<string, string | undefined>
  const unquote = (value: string) => value.trim().replace(/^"(.*)"$/, '$1')
  function absolute(value: string) {
    if (!path.isAbsolute(value)) return false
    const root = path.parse(path.normalize(value)).root
    return /^[a-z]:\\$/i.test(root) || /^\\\\[^\\?.][^\\]*\\[^\\]+\\?$/.test(root)
  }

  function distinct(paths: string[]) {
    const unique = new Map<string, string>()
    for (const value of paths) {
      if (!absolute(value)) continue
      const normalized = path.normalize(value)
      const key = normalized.replace(/\\+$/, '').toLowerCase()
      if (!unique.has(key)) unique.set(key, normalized)
    }
    return [...unique.values()]
  }

  const value = (env: Env, key: string) => env[key] ||
    Object.entries(env).find(([name, entry]) => name.toUpperCase() === key.toUpperCase() && entry)?.[1]

  function directories(env: Env) {
    const values = [env.PATH, ...Object.entries(env).filter(([name]) => name !== 'PATH' && name.toUpperCase() === 'PATH').map(([, entry]) => entry)]
    const entries: string[] = []
    for (const value of values) {
      if (!value) continue
      let quoted = false
      let start = 0
      for (let i = 0; i <= value.length; i++) {
        if (value[i] === '"') quoted = !quoted
        if (quoted || (i < value.length && value[i] !== path.delimiter)) continue
        entries.push(unquote(value.slice(start, i)))
        start = i + 1
      }
    }
    return distinct(entries)
  }

  const pathList = (paths: string[]) => paths.map(dir => dir.includes(path.delimiter) ? '"' + dir + '"' : dir).join(path.delimiter)

  function environment(env: Env, excluded: string[] = []): Env {
    const result: Env = {}
    const seen = new Set(excluded.map(name => name.toUpperCase()))
    for (const name of Object.keys(env).sort()) {
      const key = name.toUpperCase()
      if (key === 'PATH' || seen.has(key) || env[name] === undefined) continue
      seen.add(key)
      result[name] = env[name]
    }
    return { ...result, PATH: pathList(directories(env)) }
  }

  return { absolute, distinct, unquote, value, directories, pathList, environment }
}
