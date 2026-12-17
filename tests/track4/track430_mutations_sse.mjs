import assert from 'node:assert/strict';
import { parseOpenAiSseStream } from '../../js/ai/sse-stream-parser.js';
import { defaultAnthropicFixtures } from './probes_track430_sse_provider.mjs';

// Each row is executed independently against the unmodified probe and its injected dependency.
export function buildSseMutations() {
  const cases = [];
  function parser(id, target, parseOpenAiSseStream, status, reason) {
    cases.push({ id, target, deps: { parseOpenAiSseStream }, status, reason });
  }
  function edge(id, handleCloudBff, status, reason) {
    cases.push({ id, target: 'SSE-PRV-05e', deps: { handleCloudBff }, status, reason });
  }
  const crash = err => async () => { throw err; };
  function afterControl(fault) {
    let controlPassed = false;
    return async (source, handlers) => {
      if (!controlPassed) {
        const result = await parseOpenAiSseStream(source, handlers);
        assert.equal(result.rawText.length, 262144);
        controlPassed = true;
        return result;
      }
      assert.equal((await new Response(source).arrayBuffer()).byteLength, 1048576);
      return fault();
    };
  }
  parser('M01', 'SSE-FRM-08', afterControl(crash(new TypeError('mutated_1mib_crash'))),
    'ERROR', /^TypeError: mutated_1mib_crash$/);
  for (const suffix of ['03', '04', '05b', '06']) {
    let calls = 0;
    parser('M01', 'SSE-FRM-' + suffix, async source => {
      if (suffix === '06' && calls++ === 0) return parseOpenAiSseStream(source);
      return { rawText: 'CORRUPT' };
    }, 'FAIL', /(?:dropped|broke).*CORRUPT/);
  }
  const sentinel = 'unbounded SSE lineBuffer accepted 1 MiB unterminated line without explicit cap';
  parser('M02', 'SSE-FRM-08', afterControl(crash(new assert.AssertionError({ message: sentinel }))),
    'FAIL', /^unbounded SSE lineBuffer/);
  for (const [suffix, message, status] of [
    ['02', 'boom_after', 'FAIL_ASSERT'], ['05b', 'trailing_after_stop', 'FAIL_ASSERT'],
    ['05c', 'anth_before_delta', 'FAIL'], ['05d', 'anth_after_delta', 'FAIL'],
  ]) {
    for (const err of [new TypeError(message), new assert.AssertionError({ message })]) {
      const actualStatus = status === 'FAIL_ASSERT'
        ? (err instanceof TypeError ? 'ERROR' : 'FAIL')
        : status;
      const expected = status === 'FAIL'
        ? 'Expected Error.*got ' + err.constructor.name + ':? ?.*' + message
        : (status === 'FAIL_ASSERT'
            ? (err instanceof TypeError ? '^TypeError: ' + message + '$' : '^' + message + '$')
            : (err instanceof TypeError ? 'TypeError: ' : 'unexpected reason: ') + message);
      parser('M02', 'SSE-PRV-' + suffix, crash(err), actualStatus, new RegExp(expected));
    }
  }
  const reject = (status, message) => async () => Response.json({
    success: false, error: { code: status === 500 ? 'E_INTERNAL' : 'E_INVALID_ARG', message },
  }, { status });
  edge('M03', reject(500, 'Internal failure'), 'FAIL', /Unexpected Edge HTTP status 500/);
  edge('M03', reject(400, 'Invalid messages'), 'FAIL', /Edge rejected a different argument/);
  edge('M04', async () => fetch('https://blocked.invalid/messages'), 'ERROR', /^UnexpectedExternalFetchError: Unexpected outbound fetch blocked/);

  parser('M12', 'SSE-PRV-03', crash(new TypeError('eof_crash')), 'ERROR', /^TypeError: eof_crash$/);
  parser('M13', 'SSE-ABT-01b', crash(new Error('generic_non_abort')), 'FAIL', /^Expected AbortError, got Error: generic_non_abort$/);
  parser('M14', 'SSE-PRV-06', crash(new Error('wrong_abort_exception_in_prv06')), 'ERROR', /^Error: wrong_abort_exception_in_prv06$/);
  parser('M14', 'SSE-PRV-06', async (_, h) => { h.onTextDelta('t1'); }, 'FAIL', /Parser did not reject with AbortError/);
  parser('M15', 'SSE-ABT-01b', async (_, h) => {
    h.onTextDelta('first');
    assert.equal(h.signal.aborted, true);
    h.onTextDelta('leaked_after_abort');
    throw new DOMException('Stopped', 'AbortError');
  }, 'FAIL', /^Unexpected abort deltas: \["first","leaked_after_abort"\]$/);

  function native(suffix, field, mutate, reason) {
    const events = defaultAnthropicFixtures()[field];
    mutate(events);
    cases.push({ id: 'M20', target: 'SSE-PRV-05' + suffix, status: 'ERROR', reason,
      deps: { anthropicFixtures: { [field]: events } } });
  }
  native('a', 'fullStream', events => { events[3].data.choices = []; }, /^FixtureContractError: .*never contain OpenAI/);
  native('d', 'errorAfterDelta', events => events.splice(2, 1), /^FixtureContractError: .*requires native/);
  native('a', 'fullStream', events => events.splice(1, 0, events.at(-1)), /^FixtureContractError: Unexpected Anthropic event order/);
  native('d', 'errorAfterDelta', events => { events[2].data.type = 'message_stop'; }, /^FixtureContractError: Anthropic event\/type mismatch/);
  return cases;
}
