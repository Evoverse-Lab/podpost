// Why a handoff failed: a target model refusal, an upstream API error, or something else.
import { assert, test } from 'orca/testing'
import { classifyFailure, failureLabel, replyFailure, summarizeFailure } from './handoff-failure'

const REFUSAL = "API Error: Opus 4.8's safeguards flagged this message as potentially harmful. If you believe this was flagged in error, contact support. Details: '[cyber]'"

test('the owner’s refusal reads as policy, not as the API wrapper it came in', () => {
  assert.equal(classifyFailure(REFUSAL), 'policy')
  assert.equal(classifyFailure("safeguards flagged this message"), 'policy')
  assert.equal(classifyFailure("Details: '[cyber]'"), 'policy')
  assert.equal(classifyFailure('Your request violates our usage policies.'), 'policy')
})

test('API and model errors are told apart from ordinary failures', () => {
  assert.equal(classifyFailure('API Error: 503 Service Unavailable'), 'api')
  assert.equal(classifyFailure('overloaded_error: please retry'), 'api')
  assert.equal(classifyFailure('rate_limit exceeded for this key'), 'api')
  assert.equal(classifyFailure('ModelError: the model returned no message'), 'api')
  assert.equal(classifyFailure('HTTP 429 Too Many Requests'), 'api')
  assert.equal(classifyFailure('insufficient_quota'), 'api')
})

test('timeouts, missing workspaces, plain exits and empty text stay other', () => {
  for (const text of [
    'Operation timed out after 60000ms',
    'No workspace matches id:repo::/tmp/a',
    'worker stopped',
    'process exited with code 1',
    'token 过期',
    '',
    '   ',
    undefined,
    null,
    42
  ]) assert.equal(classifyFailure(text), 'other', String(text))
})

test('a bot reply is only an error when the whole reply is short and starts like one', () => {
  assert.equal(replyFailure(REFUSAL), 'policy')
  assert.equal(replyFailure("Orca改造's turn failed: API Error: Opus 4.8's safeguards flagged this message."), 'policy')
  assert.equal(replyFailure("Orca改造's turn failed: API Error: 503 Service Unavailable"), 'api')
  assert.equal(replyFailure("Orca改造's turn failed: see the workspace for the debug log"), 'other')
  assert.equal(replyFailure('API Error: 401 Unauthorized\nrequest id: req_1'), 'api')
  // A real result that merely mentions an error, or is long, stays a result.
  assert.equal(replyFailure('已修复：把 rate_limit 常量提到配置里，并补了测试。'), 'other')
  assert.equal(replyFailure(`接口清单如下：\n${'A、B、C。'.repeat(300)}\nAPI Error 只是日志里的样例。`), 'other')
  assert.equal(replyFailure(''), 'other')
})

test('the panel label names the conclusion, never the raw text', () => {
  assert.equal(failureLabel('policy'), '目标模型拒绝处理')
  assert.equal(failureLabel('api'), '接口错误')
  assert.equal(failureLabel('other'), '')
  assert.equal(failureLabel(undefined), '')
})

test('the raw error is kept, flattened and truncated for the fold', () => {
  assert.equal(summarizeFailure('  API Error:\n  safeguards   flagged  '), 'API Error: safeguards flagged')
  assert.equal(summarizeFailure(undefined), '')
  const long = summarizeFailure('错'.repeat(400), 20)
  assert.equal(Array.from(long).length, 20)
  assert.ok(long.endsWith('…'))
  assert.equal(summarizeFailure('短', 20), '短')
})

test('provider error codes at the start of a failed turn are not returned as work', () => {
  for (const code of ['rate_limit_error', 'authentication_error', 'invalid_request_error']) {
    assert.equal(replyFailure(`Orca's turn failed: ${code}: request rejected`), 'api')
    assert.equal(replyFailure(`Fixed handling of ${code} in the client.`), 'other')
  }
})
