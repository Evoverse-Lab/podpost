export function httpEndpoint(value: string): string | undefined {
  const text = value.trim()
  try {
    const url = new URL(text)
    if (['http:', 'https:'].includes(url.protocol) && url.hostname && !url.username && !url.password &&
        !/[?#]/.test(url.href)) return text
  } catch { /* An incomplete URL is still being edited. */ }
}

/** The Worker treats trailing slashes on a base URL as equivalent. */
export function endpointIdentity(value: string): string | undefined {
  const url = httpEndpoint(value)
  return url && new URL(url).href.replace(/\/+$/, '')
}
