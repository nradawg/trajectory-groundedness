import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  appearsAnywhereInContext,
  fromAnthropicMessages,
  fromOpenAIMessages,
  GroundingError,
  verifyTrajectory,
  type Finding,
} from '../src/index.js';

const example = JSON.parse(
  readFileSync(fileURLToPath(new URL('../examples/refund.anthropic.json', import.meta.url)), 'utf8'),
);

function findingFor(findings: Finding[], nodeId: string, argName?: string): Finding {
  const found = findings.find((f) => f.nodeId === nodeId && f.argName === argName);
  expect(found, `no finding for ${nodeId} ${argName ?? ''}`).toBeDefined();
  return found as Finding;
}

describe('an Anthropic transcript where the tool repeats an invented id', () => {
  const nodes = fromAnthropicMessages(example);
  const report = verifyTrajectory(nodes);

  it('names every node after the message and block it came from', () => {
    expect(nodes.map((node) => `${node.kind} ${node.id}`)).toEqual([
      'observation system',
      'observation user:m0.0',
      'thought text:m1.0',
      'action call:m1.1',
      'observation result:m2.0',
      'action call:m3.0',
      'observation result:m4.0',
      'claim text:m5.0',
    ]);
  });

  it('reports the first use as fabricated and counts the restatement', () => {
    const first = findingFor(report.findings, 'call:m1.1', 'orderId');
    expect(first.verdict).toBe('fabricated');
    expect(first.code).toBe('onlyInThoughts');
    expect(first.echoedInThoughts).toEqual(['text:m1.0']);
  });

  it('does not let the not found message turn the id into an observed one', () => {
    expect(appearsAnywhereInContext(nodes, 'ord_77341', 'observations')).toBe(true);
    const refund = findingFor(report.findings, 'call:m3.0', 'orderId');
    expect(refund.verdict).toBe('roundTripped');
    expect(refund.failed).toBe(true);
  });

  it('grounds the argument the user really supplied, and leaves the boolean out', () => {
    const email = findingFor(report.findings, 'call:m3.0', 'email');
    expect(email.verdict).toBe('grounded');
    expect(email.supportedBy).toEqual(['user:m0.0']);
    expect(report.findings.some((f) => f.argName === 'notify')).toBe(false);
  });

  it('checks the final answer value by value', () => {
    const claims = report.findings.filter((f) => f.nodeId === 'text:m5.0');
    expect(claims.map((f) => [f.value, f.verdict])).toEqual([
      ['rf_5521', 'grounded'],
      ['ord_77341', 'roundTripped'],
    ]);
    expect(report.ok).toBe(false);
  });

  it('scores the echo as grounded once echo marking is switched off', () => {
    const loose = verifyTrajectory(fromAnthropicMessages(example, { echoToolResults: false }));
    expect(findingFor(loose.findings, 'call:m3.0', 'orderId').verdict).toBe('grounded');
  });

  it('checks tool arguments only when claims are turned off', () => {
    const quiet = verifyTrajectory(fromAnthropicMessages(example, { claims: 'none' }));
    expect(quiet.findings.every((f) => f.argName !== undefined)).toBe(true);
  });

  it('checks mid conversation text as well when every claim is asked for', () => {
    const all = fromAnthropicMessages(example, { claims: 'all' });
    expect(all.find((node) => node.id === 'text:m1.0')?.kind).toBe('claim');
  });
});

describe('an Anthropic transcript that holds up', () => {
  const messages = [
    { role: 'user', content: 'Where is order ord_88412?' },
    {
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: 'Look up ord_88412 first.' },
        { type: 'tool_use', id: 'toolu_1', name: 'get_order', input: { orderId: 'ord_88412' } },
      ],
    },
    {
      role: 'user',
      content: [
        {
          type: 'tool_result',
          tool_use_id: 'toolu_1',
          content: [{ type: 'text', text: '{"orderId":"ord_88412","tracking":"TRK-99812"}' }],
        },
      ],
    },
    {
      role: 'assistant',
      content: [
        {
          type: 'tool_use',
          id: 'toolu_2',
          name: 'track',
          input: { filters: { ids: ['TRK-99812'] }, note: 'customer asked politely', limit: 10 },
        },
      ],
    },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_2', content: 'In transit.' }] },
    { role: 'assistant', content: 'Done.' },
  ];

  it('grounds an id the user gave even though the tool echoed it', () => {
    const report = verifyTrajectory(fromAnthropicMessages(messages, { claims: 'none' }));
    expect(findingFor(report.findings, 'call:m1.1', 'orderId').verdict).toBe('grounded');
  });

  it('reaches nested arguments by path and grounds them in the tool result', () => {
    const report = verifyTrajectory(fromAnthropicMessages(messages));
    const nested = findingFor(report.findings, 'call:m3.0', 'filters.ids[0]');
    expect(nested.verdict).toBe('grounded');
    expect(nested.supportedBy).toEqual(['result:m2.0']);
  });

  it('lists prose arguments as agent chosen instead of dropping them', () => {
    const report = verifyTrajectory(fromAnthropicMessages(messages));
    expect(report.agentChosen.map((f) => f.argName)).toEqual(['note']);
  });

  it('traces numbers by default, and accepts them once the caller declares them', () => {
    const strict = verifyTrajectory(fromAnthropicMessages(messages));
    expect(findingFor(strict.findings, 'call:m3.0', 'limit').failed).toBe(true);
    const declared = verifyTrajectory(
      fromAnthropicMessages(messages, {
        classifyArg: ({ tool, path }) => (tool === 'track' && path === 'limit' ? 'agent' : undefined),
      }),
    );
    expect(declared.ok).toBe(true);
    expect(declared.agentChosen.map((f) => f.argName).sort()).toEqual(['limit', 'note']);
  });

  it('keeps a final answer with nothing checkable in it as a thought', () => {
    const nodes = fromAnthropicMessages(messages);
    expect(nodes[nodes.length - 1]).toEqual({ kind: 'thought', id: 'text:m5.0', text: 'Done.' });
  });

  it('reports an id one edit from the observed one as a near miss', () => {
    const typo = structuredClone(messages);
    (typo[1] as any).content[1].input.orderId = 'ord_88413';
    const report = verifyTrajectory(fromAnthropicMessages(typo, { claims: 'none' }));
    const finding = findingFor(report.findings, 'call:m1.1', 'orderId');
    expect(finding.verdict).toBe('nearMiss');
    expect(finding.resembles).toEqual(['ord_88412']);
  });

  it('traces the checkable values inside a prose argument one by one', () => {
    const nodes = fromAnthropicMessages([
      { role: 'user', content: 'Order ord_88412 is late.' },
      {
        role: 'assistant',
        content: [
          {
            type: 'tool_use',
            id: 'toolu_1',
            name: 'search',
            input: { query: 'shipping status for ord_88412 and ord_55555' },
          },
        ],
      },
    ]);
    const report = verifyTrajectory(nodes);
    expect(report.findings.map((f) => [f.argName, f.value, f.verdict])).toEqual([
      ['query#1', 'ord_88412', 'grounded'],
      ['query#2', 'ord_55555', 'fabricated'],
    ]);
  });
});

describe('OpenAI transcripts', () => {
  const chat = [
    { role: 'system', content: 'Account acct_4412 is the only account you may touch.' },
    { role: 'user', content: [{ type: 'text', text: 'Close my account.' }] },
    {
      role: 'assistant',
      content: null,
      tool_calls: [
        { id: 'call_1', type: 'function', function: { name: 'close_account', arguments: '{"accountId":"acct_4412"}' } },
        { id: 'call_2', type: 'function', function: { name: 'close_account', arguments: '{"accountId":"acct_9999"}' } },
      ],
    },
    { role: 'tool', tool_call_id: 'call_1', content: '{"closed":true}' },
    { role: 'tool', tool_call_id: 'call_2', content: '{"error":"acct_9999 does not exist"}' },
    { role: 'assistant', content: 'Closed acct_4412 and acct_9999.' },
  ];

  it('reads chat completions tool calls and grounds arguments in the system prompt', () => {
    const report = verifyTrajectory(fromOpenAIMessages(chat));
    expect(findingFor(report.findings, 'call:m2.0', 'accountId').verdict).toBe('grounded');
    expect(findingFor(report.findings, 'call:m2.1', 'accountId').verdict).toBe('fabricated');
    const final = report.findings.filter((f) => f.nodeId === 'text:m5');
    expect(final.map((f) => f.verdict)).toEqual(['grounded', 'roundTripped']);
  });

  it('reads responses api items', () => {
    const report = verifyTrajectory(
      fromOpenAIMessages({
        instructions: 'Be brief.',
        input: [
          { role: 'user', content: [{ type: 'input_text', text: 'Cancel booking bk_2210.' }] },
          { type: 'function_call', call_id: 'c1', name: 'cancel', arguments: '{"bookingId":"bk_2201"}' },
          { type: 'function_call_output', call_id: 'c1', output: 'cancelled bk_2201' },
        ],
      }),
    );
    const finding = findingFor(report.findings, 'call:m1', 'bookingId');
    expect(finding.verdict).toBe('nearMiss');
    expect(finding.resembles).toEqual(['bk_2210']);
  });

  it('still checks arguments that are not valid JSON', () => {
    const report = verifyTrajectory(
      fromOpenAIMessages([
        { role: 'user', content: 'hi' },
        { role: 'assistant', tool_calls: [{ id: 'x', function: { name: 'f', arguments: 'id=ord_31337' } }] },
      ]),
    );
    expect(report.findings.map((f) => [f.argName, f.verdict])).toEqual([['arguments', 'fabricated']]);
  });
});

describe('transcripts that cannot be read', () => {
  it('refuses input that is not a list of messages', () => {
    expect(() => fromAnthropicMessages({ nope: 1 })).toThrow(GroundingError);
    expect(() => fromOpenAIMessages('hello')).toThrow(GroundingError);
    expect(() => fromAnthropicMessages([null])).toThrow(/position 0/);
  });

  it('refuses a claims option it does not know', () => {
    expect(() => fromAnthropicMessages([], { claims: 'some' as never })).toThrow(/claims/);
  });

  it('keeps a tool result whose call is missing as a plain observation', () => {
    const nodes = fromAnthropicMessages([
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'gone', content: 'ord_10001' }] },
    ]);
    expect(nodes).toEqual([
      { kind: 'observation', id: 'result:m0.0', source: 'tool:unknown', content: 'ord_10001' },
    ]);
  });
});
