import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createRequire } from 'node:module'
import { win32 } from 'node:path'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import { agentRuntime } from './mcp-agents'
import { installer, installerRuntime, launchers, MCP_FILES } from './mcp-installer'
import { createOrcaSpawn, orcaCandidates, resolveOrcaCli } from './orca-bridge'

const load = createRequire(import.meta.url)
const home = 'C:\\Profiles\\测试 User'

test('Windows Orca candidates merge PATH case-insensitively and continue after invalid or unusable matches', async () => {
  const directory = 'C:\\Empty Tools\\orca.exe'
  const wrong = 'D:\\旧工具\\orca.exe'
  const correct = 'E:\\Orca Tools\\orca.exe'
  const inspected: string[] = []
  const probed: string[] = []
  const options = {
    platform: 'win32', home, resourcesPath: '', execPath: '',
    setting: '\\Downloads\\orca.exe',
    env: {
      PATH: 'relative;C:relative;\\root-only;"C:\\Empty Tools";"D:\\旧工具"',
      Path: 'd:\\旧工具\\;"E:\\Orca Tools"',
      pAtH: '"F:\\Another; Directory"',
      ORCA_CLI_COMMAND: 'relative-orca.exe'
    },
    isFile: (path: string) => {
      inspected.push(path)
      return path === wrong || path === correct
    },
    probe: async (path: string) => {
      probed.push(path)
      return { ok: path === correct }
    },
    force: true
  }
  assert.deepEqual(orcaCandidates(options).filter(item => item.source === 'path').map(item => item.bin),
    [directory, wrong, correct, 'F:\\Another; Directory\\orca.exe'])
  const resolved = await resolveOrcaCli(options)
  assert.deepEqual(resolved.info, { bin: correct, source: 'path', found: true })
  assert.deepEqual(resolved.manual, { bin: '\\Downloads\\orca.exe', valid: false, reason: '请填写 .exe 的完整路径' })
  assert(inspected.includes(directory))
  assert.deepEqual(probed, [wrong, correct])
})

test('Windows Orca prefers explicit executable paths and uses native application layout candidates', () => {
  const setting = 'C:\\手动选择\\Orca.exe'
  const command = 'E:\\Orca App\\resources\\bin\\orca.exe'
  const resourcesPath = 'D:\\Orca Dev\\resources'
  const options = {
    platform: 'win32', home, resourcesPath, execPath: 'D:\\Orca Dev\\Orca.exe', setting: '"' + setting + '"',
    env: { ORCA_CLI_COMMAND: '"' + command + '"', localappdata: 'C:\\Local Data', ProgramFiles: 'D:\\Program Files' }
  }
  assert.deepEqual(orcaCandidates(options).map(item => item.bin), [
    setting, command, win32.join(resourcesPath, 'bin', 'orca.exe'),
    'C:\\Local Data\\Programs\\Orca\\resources\\bin\\orca.exe', 'D:\\Program Files\\Orca\\resources\\bin\\orca.exe'
  ])
})

test('Orca keeps argv intact and hides the Windows console without a shell', async () => {
  const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), kill: () => true })
  const bin = 'E:\\Orca 工具\\orca.exe'
  const args = ['status', '--environment', 'Example & Review', '--json']
  const runner = createOrcaSpawn((file, argv, options) => {
    assert.equal(file, bin)
    assert.deepEqual(argv, args)
    assert.equal(options.windowsHide, true)
    assert.equal(options.shell, undefined)
    queueMicrotask(() => {
      child.stdout.write('{"ok":true}')
      child.emit('close', 0)
    })
    return child
  }, 'win32', file => file === bin)
  await assert.rejects(runner('\\root-only\\orca.exe', args, 500), /完整路径/)
  await assert.rejects(runner('orca.exe', args, 500), /完整路径/)
  await assert.rejects(runner('E:\\Orca 工具\\orca.cmd', args, 500), /完整路径/)
  assert.deepEqual(await runner(bin, args, 500), { stdout: '{"ok":true}', code: 0, timedOut: false })
})

test('Windows Node probes only native executables and skips Electron helper targets and old Node versions', () => {
  const helperLink = 'C:\\Path Helper\\node.exe'
  const oldNode = 'C:\\旧 Node\\node.exe'
  const currentNode = 'D:\\Node Versions\\node.exe'
  const checked: string[] = []
  const probed: string[] = []
  const modules = ((name: string) => {
    if (name === 'node:fs') return {
      statSync(path: string) {
        checked.push(path)
        return { isFile: () => true }
      },
      realpathSync: (path: string) => path === helperLink ? 'C:\\Orca Application\\Orca Helper.exe' : path
    }
    if (name === 'node:child_process') return {
      spawnSync(path: string, args: string[], options: { windowsHide?: boolean; shell?: boolean; env: NodeJS.ProcessEnv }) {
        probed.push(path)
        assert.equal(options.windowsHide, true)
        assert.equal(options.shell, undefined)
        assert.equal(args[0], '-e')
        assert.match(args[1], /process\.release\.name/)
        assert(!Object.keys(options.env).some(name => /^(NODE_PATH|NODE_OPTIONS|ELECTRON_RUN_AS_NODE)$/i.test(name)))
        return { status: 0, stdout: path === oldNode ? 'v18.0.0' : 'v24.14.0' }
      }
    }
    return load(name)
  }) as typeof load
  const env = {
    PATH: '"C:\\Path Helper";"C:\\旧 Node";C:bad;\\bad', Path: 'c:\\旧 Node',
    Nvm_Symlink: '"D:\\Node Versions"', electron_run_as_node: '1', Node_Options: 'fixture', node_path: 'fixture'
  }
  const io = installerRuntime(modules, MCP_FILES, launchers)
  assert.deepEqual(io.probeNode(home, env, 'C:\\Orca Application\\Orca.exe', '39.0.0', 'win32'),
    { path: currentNode, version: 'v24.14.0' })
  assert.deepEqual(checked, [helperLink, oldNode, currentNode])
  assert.deepEqual(probed, [oldNode, currentNode])
})

test('Windows Agent discovery checks regular .exe files and launches them directly with one PATH', () => {
  const directory = 'D:\\First Path\\codex.exe'
  const exe = 'E:\\Agent 工具\\codex.exe'
  const inspected: string[] = []
  const called: string[] = []
  const modules = ((name: string) => {
    if (name === 'node:fs') return {
      constants: { X_OK: 1 },
      accessSync(path: string) {
        inspected.push(path)
        assert(path === directory || path === exe)
      },
      statSync: (path: string) => ({ isFile: () => path === exe })
    }
    if (name === 'node:child_process') return {
      spawnSync(path: string, args: string[], options: { windowsHide?: boolean; shell?: boolean; cwd: string; env: NodeJS.ProcessEnv }) {
        called.push(path)
        assert.deepEqual(args, ['mcp', 'list', '--json'])
        assert.equal(options.windowsHide, true)
        assert.equal(options.shell, undefined)
        assert.equal(options.cwd, home)
        assert.equal(options.env.PATH?.split(';').slice(0, 2).join(';'), 'D:\\First Path;E:\\Agent 工具')
        assert.deepEqual(Object.keys(options.env).filter(name => /^path$/i.test(name)), ['PATH'])
        assert.equal(options.env.UserProfile ?? options.env.USERPROFILE, home)
        assert.equal(Object.keys(options.env).filter(name => /^userprofile$/i.test(name)).length, 1)
        return { status: 0, stdout: '[]' }
      }
    }
    return load(name)
  }) as typeof load
  const io = { ...installer, target: (path: string) => ({ ...installer.target(path), open: () => false }),
    agentDirectory: () => true, read: () => undefined }
  const registry = agentRuntime(modules, io, 'win32').registry(home, win32.join(home, '.podpost'), 'C:\\Node\\node.exe', {
    PATH: 'relative;\\root-only;"D:\\First Path"', Path: 'd:\\first path;"E:\\Agent 工具"', USERPROFILE: home, UserProfile: home
  })
  const [entry] = registry.reconcile([{ id: 'codex', name: 'Codex' }])
  assert.equal(entry.state, 'manual')
  assert.deepEqual(inspected, [directory, exe])
  assert.deepEqual(called, [exe])
})
