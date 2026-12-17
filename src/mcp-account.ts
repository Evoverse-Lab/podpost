import { createRequire } from 'node:module'
import type { McpCredential } from './mcp-installer'

/** Both the Worker and the bundled agent use the same private, atomic account store. */
export type McpAccount = {
  write(owner: string, url: string, token: string, backend?: McpCredential['backend']): void
  clear(): void
  read(): McpCredential | null
}

export const { PluginAccount: McpAccount } = createRequire(import.meta.url)('../agent/lib/plugin-account.js') as {
  PluginAccount: new (home?: string) => McpAccount
}
