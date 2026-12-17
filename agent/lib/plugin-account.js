'use strict'

const fs = require('node:fs')
const { execFileSync } = require('node:child_process')
const { randomUUID } = require('node:crypto')
const { homedir } = require('node:os')
const { join } = require('node:path')

const denied = 'Podpost 账号目录或文件不属于当前用户，或未受私有权限保护'
const nextFile = /^account-[a-f0-9-]{36}\.tmp$/

// Windows mode bits do not restrict access. Create the directory with its final
// DACL before writing a byte. All child files inherit the owner's one allow rule.
const windowsAcl = `
$ErrorActionPreference = 'Stop'
$me = [Security.Principal.WindowsIdentity]::GetCurrent().User
$dir = $env:PODPOST_ACL_DIRECTORY
$parent = Split-Path -Parent $dir
function Inspect($path, $private) {
  $item = Get-Item -LiteralPath $path -Force
  if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'link' }
  $acl = Get-Acl -LiteralPath $path
  $sid = [Security.Principal.SecurityIdentifier]
  if ($acl.GetOwner($sid) -ne $me) { throw 'owner' }
  $rules = $acl.GetAccessRules($true,$true,$sid)
  $hasOwner = $false
  foreach ($rule in $rules) {
    if ($rule.AccessControlType -ne 'Allow') { continue }
    if ($rule.IdentityReference -eq $me) { $hasOwner = $true; continue }
    if ($private) { throw 'access' }
    if ($rule.IdentityReference.Value -in 'S-1-5-18','S-1-5-32-544') { continue }
    if ([int]$rule.FileSystemRights -band 0xD0156) { throw 'parent write access' }
  }
  if ($private -and !$hasOwner) { throw 'owner access' }
}
Inspect $parent $false
if ($env:PODPOST_ACL_ACTION -eq 'create' -and !(Test-Path -LiteralPath $dir)) {
  $acl = New-Object Security.AccessControl.DirectorySecurity
  $acl.SetOwner($me)
  $acl.SetAccessRuleProtection($true,$false)
  $rule = New-Object Security.AccessControl.FileSystemAccessRule($me,'FullControl','ContainerInherit,ObjectInherit','None','Allow')
  $acl.AddAccessRule($rule)
  [void][IO.Directory]::CreateDirectory($dir,$acl)
}
Inspect $dir $true
if ($env:PODPOST_ACL_FILE) { Inspect $env:PODPOST_ACL_FILE $true }
`

class PluginAccount {
  constructor(home = join(homedir(), '.podpost')) {
    this.home = home
    this.dir = join(home, 'plugin-account')
    this.path = join(this.dir, 'account.json')
  }

  inspect(stat, directory, mask) {
    if (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1) throw Error(denied)
    if (process.platform !== 'win32' && (stat.uid !== process.getuid() || (stat.mode & mask))) throw Error(denied)
  }

  acl(action, file = '') {
    if (process.platform !== 'win32') return
    const exe = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    try {
      execFileSync(exe, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(windowsAcl, 'utf16le').toString('base64')], {
        env: { ...process.env, PODPOST_ACL_DIRECTORY: this.dir, PODPOST_ACL_ACTION: action, PODPOST_ACL_FILE: file },
        stdio: 'ignore', windowsHide: true, timeout: 15000
      })
    } catch { throw Error(denied) }
  }

  directory(create) {
    if (create) fs.mkdirSync(this.home, { recursive: true, mode: 0o700 })
    const parent = fs.lstatSync(this.home, { throwIfNoEntry: false })
    if (!parent) return false
    this.inspect(parent, true, 0o022)
    if (create && process.platform !== 'win32') fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 })
    if (create) this.acl('create')
    const dir = fs.lstatSync(this.dir, { throwIfNoEntry: false })
    if (!dir) return false
    this.inspect(dir, true, 0o077)
    if (!create) this.acl('check')
    return true
  }

  read() {
    if (!this.directory(false)) return null
    const stat = fs.lstatSync(this.path, { throwIfNoEntry: false })
    if (!stat) return null
    this.inspect(stat, false, 0o077)
    this.acl('check', this.path)
    let fd
    try {
      fd = fs.openSync(this.path, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0))
    } catch (error) {
      if (error.code === 'ENOENT') return null
      throw error
    }
    try {
      this.inspect(fs.fstatSync(fd), false, 0o077)
      const saved = JSON.parse(fs.readFileSync(fd, 'utf8'))
      if (saved?.backend === 'lite') {
        const { owner, username, url, serverUrl, token } = saved
        if ((owner !== undefined && username !== undefined && owner !== username) ||
            (url !== undefined && serverUrl !== undefined && url !== serverUrl)) throw Error('conflicting account fields')
        return { backend: 'lite', owner: owner ?? username, url: url ?? serverUrl, token }
      }
      return null
    } catch { throw Error('Podpost 插件账号文件不可用') }
    finally { fs.closeSync(fd) }
  }

  write(owner, url, token, backend = 'lite') {
    if (backend !== 'lite') throw Error('仅支持 Podpost 服务账号')
    this.directory(true)
    // Remove any non-POSIX inherited macOS ACL before creating the private file.
    if (process.platform === 'darwin') execFileSync('/bin/chmod', ['-N', this.dir], { stdio: 'ignore' })
    this.removeStaging()
    const stage = join(this.dir, 'account-' + randomUUID() + '.tmp')
    const fd = fs.openSync(stage, 'wx', 0o600)
    try {
      try {
        this.inspect(fs.fstatSync(fd), false, 0o077)
        this.acl('check', stage)
        fs.writeFileSync(fd, JSON.stringify({ backend, owner, url, token }))
        fs.fsyncSync(fd)
      } finally { fs.closeSync(fd) }
      fs.renameSync(stage, this.path)
    } finally { fs.rmSync(stage, { force: true }) }
  }

  removeStaging() {
    for (const name of fs.readdirSync(this.dir)) {
      if (nextFile.test(name)) fs.rmSync(join(this.dir, name), { force: true })
    }
  }

  clear() {
    if (!this.directory(false)) return
    fs.rmSync(this.path, { force: true })
    this.removeStaging()
  }
}

module.exports = { PluginAccount }
