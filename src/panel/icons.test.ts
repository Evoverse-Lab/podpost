// Brand icon lookup: every launchable agent type resolves, spellings normalize, unknowns fall back.
import { assert, test } from 'orca/testing'
import { agentBrandIcon, normalizeAgent } from './icons'

/** Orca 1.4.300 brand catalog. Installation and default selection depend on the target. */
const HOST_AGENTS = [
  'claude', 'codex', 'gemini', 'qwen-code', 'copilot', 'cursor', 'kimi', 'opencode',
  'opencode2', 'droid', 'grok', 'antigravity', 'codebuddy', 'qoder', 'qoder-cn',
  'mimo-code', 'devin', 'omp', 'prime-agent', 'muse', 'zcode', 'dsh', 'jcode', 'kiro', 'hermes', 'pi', 'claude-agent-teams', 'openclaw', 'openclaude', 'ante', 'trae', 'reasonix', 'autohand',
  'minimax-code', 'aider', 'goose', 'amp', 'kilo', 'crush', 'aug', 'cline', 'codebuff', 'freebuff', 'command-code',
  'continue', 'mistral-vibe', 'rovo'
]
const HEX = /^#[0-9A-Fa-f]{6}$/
/** Path data: starts with a moveto and holds only path commands, digits, signs, dots, commas, spaces. */
const PATH_DATA = /^[Mm][MmLlHhVvCcSsQqTtAaZz0-9eE.,+\-\s]*$/

test('every host agent type has a brand entry', () => {
  assert.equal(new Set(HOST_AGENTS).size, 47)
  for (const agent of HOST_AGENTS) assert.ok(agentBrandIcon(agent).svg, agent)
})

test('every known agent returns non-empty path data, a hex colour and a label', () => {
  for (const agent of HOST_AGENTS) {
    const icon = agentBrandIcon(agent)
    assert.ok(PATH_DATA.test(icon.svg), `${agent} svg`)
    assert.ok(HEX.test(icon.color), `${agent} color ${icon.color}`)
    assert.ok(icon.label.length > 0, `${agent} label`)
  }
})

test('official marks come through for brands Simple Icons carries', () => {
  for (const agent of ['claude', 'gemini', 'qwen-code', 'copilot', 'cursor', 'opencode', 'kimi', 'codebuddy']) {
    assert.equal(agentBrandIcon(agent).official, true, agent)
  }
  assert.deepEqual(
    { color: agentBrandIcon('claude').color, label: agentBrandIcon('claude').label },
    { color: '#D97757', label: 'Claude' }
  )
})

test('case, whitespace and aliases normalize to one type', () => {
  assert.equal(normalizeAgent('Qwen'), 'qwen-code')
  assert.equal(normalizeAgent('qwen'), 'qwen-code')
  assert.equal(normalizeAgent(' QWEN_CODE '), 'qwen-code')
  assert.equal(normalizeAgent('Claude-Code'), 'claude')
  assert.equal(normalizeAgent('GitHub Copilot'), 'copilot')
  assert.equal(normalizeAgent('Qoder_CN'), 'qoder-cn')
  assert.deepEqual(agentBrandIcon('Qwen'), agentBrandIcon('qwen-code'))
  assert.deepEqual(agentBrandIcon('CLAUDE'), agentBrandIcon('claude'))
})

test('priority brands have distinct artwork and the agy command uses the Antigravity mark', () => {
  const marks = ['codex', 'antigravity', 'claude-agent-teams', 'claude', 'openclaw'].map(id => agentBrandIcon(id).svg)
  assert.equal(new Set(marks).size, marks.length)
  assert.deepEqual(agentBrandIcon(' Agy '), agentBrandIcon('antigravity'))
  assert.equal(agentBrandIcon('Mystery-Bot').svg, '')
  assert.equal(agentBrandIcon('Mystery-Bot').label, 'Mystery-Bot')
  assert.equal(agentBrandIcon('constructor').svg, '')
})
