// The short workspace tag on the right edge of an agent row.
import { assert, test } from 'orca/testing'
import { workspaceCode } from './pieces'

test('workspace tags are two stable characters, like the sidebar badge', () => {
  assert.equal(workspaceCode('core-engineering'), 'CE')
  assert.equal(workspaceCode('ctx_html rewrite'), 'CH')
  assert.equal(workspaceCode('sawfish'), 'SA')
  assert.equal(workspaceCode('demo-bot'), 'DB')
  assert.equal(workspaceCode('改造'), '改造')
  assert.equal(workspaceCode('~'), 'WS')
  assert.equal(workspaceCode(''), 'WS')
})
