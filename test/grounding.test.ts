import { describe, expect, it } from 'vitest';
import {
  appearsAnywhereInContext,
  verifyTrajectory,
  type Finding,
  type TrajectoryNode,
} from '../src/index.js';

/** Assembled at runtime so no credential shaped literal is ever committed. */
const FAKE_KEY = ['sk', 'live', '9f2c4d1a'].join('_');

function only(nodes: TrajectoryNode[], options = {}): Finding {
  const report = verifyTrajectory(nodes, options);
  expect(report.findings).toHaveLength(1);
  return report.findings[0] as Finding;
}

function obs(id: string, content: string, extra: Partial<TrajectoryNode> = {}): TrajectoryNode {
  return { kind: 'observation', id, source: 'tool:search', content, ...extra } as TrajectoryNode;
}

describe('the value appears in the agent own reasoning and nowhere else', () => {
  const invented = 'ord_77341';
  const base: TrajectoryNode[] = [
    obs('o1', '{"results": []}'),
    { kind: 'thought', id: 't1', text: `The order must be ${invented}.` },
    { kind: 'thought', id: 't2', text: `Confirming ${invented} before the refund.` },
    { kind: 'thought', id: 't3', text: `${invented} it is.` },
    {
      kind: 'action',
      id: 'a1',
      tool: 'issue_refund',
      args: { orderId: { value: invented, from: ['o1'] } },
    },
  ];

  it('a plain context search calls the invented identifier grounded', () => {
    expect(appearsAnywhereInContext(base, invented)).toBe(true);
  });

  it('this module calls it fabricated and says the thoughts are why the naive check passed', () => {
    const finding = only(base);
    expect(finding.verdict).toBe('fabricated');
    expect(finding.code).toBe('onlyInThoughts');
    expect(finding.failed).toBe(true);
    expect(finding.echoedInThoughts).toEqual(['t1', 't2', 't3']);
    expect(finding.supportedBy).toEqual([]);
  });

  it('repeating it more times never improves the verdict, it only raises the laundering count', () => {
    const louder: TrajectoryNode[] = [
      ...base.slice(0, 4),
      { kind: 'thought', id: 't4', text: `Definitely ${invented}.` },
      { kind: 'thought', id: 't5', text: `Still ${invented}.` },
      base[4] as TrajectoryNode,
    ];
    const quiet = only(base);
    const loud = only(louder);
    expect(loud.verdict).toBe(quiet.verdict);
    expect(loud.echoedInThoughts.length).toBeGreaterThan(quiet.echoedInThoughts.length);
  });

  it('reports nothing supporting it at all when the agent never restated it', () => {
    const finding = only([
      obs('o1', '{"results": []}'),
      {
        kind: 'action',
        id: 'a1',
        tool: 'issue_refund',
        args: { orderId: { value: invented, from: ['o1'] } },
      },
    ]);
    expect(finding.code).toBe('noSupportAnywhere');
  });
});

describe('a value two transforms away from an observation', () => {
  const nodes: TrajectoryNode[] = [
    obs('o1', '{"item":"widget","qty":3}', { fields: { qty: '3' } }),
    obs('o2', '{"item":"gizmo","qty":4}', { fields: { qty: '4' } }),
    { kind: 'derivation', id: 'd1', op: 'extract', from: ['o1'], value: '3' },
    { kind: 'derivation', id: 'd2', op: 'extract', from: ['o2'], value: '4' },
    { kind: 'derivation', id: 'd3', op: 'sum', from: ['d1', 'd2'], value: '7' },
    { kind: 'claim', id: 'c1', text: 'The order contains 7 units.', support: ['d3'] },
  ];

  it('appears in no observation, so an observation only search calls it ungrounded', () => {
    expect(appearsAnywhereInContext(nodes, '7', 'observations')).toBe(false);
  });

  it('is derived, with the depth and the observation roots recorded', () => {
    const finding = only(nodes);
    expect(finding.verdict).toBe('derived');
    expect(finding.code).toBe('derivedThroughTransforms');
    expect(finding.failed).toBe(false);
    expect(finding.transformDepth).toBe(2);
    expect(finding.supportedBy).toEqual(['o1', 'o2']);
  });

  it('reports the observation roots for the claim', () => {
    const report = verifyTrajectory(nodes);
    expect(report.observationRoots['c1']).toEqual(['o1', 'o2']);
    expect(report.ok).toBe(true);
  });

  it('refutes the same chain when the arithmetic does not hold', () => {
    const wrong = nodes.map((node) =>
      node.kind === 'derivation' && node.id === 'd3' ? { ...node, value: '9' } : node,
    );
    wrong[5] = { kind: 'claim', id: 'c1', text: 'The order contains 9 units.', support: ['d3'] };
    const finding = only(wrong);
    expect(finding.verdict).toBe('fabricated');
    expect(finding.code).toBe('transformRefuted');
    expect(finding.detail).toContain('add up to 7');
  });

  it('refuses to guess which number to sum when an observation offers several', () => {
    const ambiguous: TrajectoryNode[] = [
      obs('o1', 'qty 3 at price 5'),
      obs('o2', 'qty 4'),
      { kind: 'derivation', id: 'd1', op: 'sum', from: ['o1', 'o2'], value: '7' },
      { kind: 'claim', id: 'c1', text: 'The order contains 7 units.', support: ['d1'] },
    ];
    const finding = only(ambiguous);
    expect(finding.verdict).toBe('unverifiable');
    expect(finding.code).toBe('ambiguousTransformInput');
    expect(finding.failed).toBe(true);
    expect(finding.detail).toContain('extract');
  });

  it('prefers a declared field over the numbers scattered through the payload', () => {
    const withField: TrajectoryNode[] = [
      obs('o1', 'qty 3 at price 5', { fields: { qty: '3' } }),
      obs('o2', 'qty 4 at price 6', { fields: { qty: '4' } }),
      { kind: 'derivation', id: 'd1', op: 'sum', from: ['o1', 'o2'], value: '7' },
      { kind: 'claim', id: 'c1', text: 'The order contains 7 units.', support: ['d1'] },
    ];
    expect(only(withField).verdict).toBe('derived');
  });
});

describe('transform checks', () => {
  it('refutes a copy whose value is not equal to its source', () => {
    const finding = only([
      obs('o1', 'record', { fields: { id: 'ord_1' } }),
      { kind: 'derivation', id: 'd1', op: 'copy', from: ['o1'], value: 'ord_2' },
      { kind: 'claim', id: 'c1', text: 'Order ord_2 is cancelled.', support: ['d1'] },
    ]);
    expect(finding.code).toBe('transformRefuted');
    expect(finding.detail).toContain('copy');
  });

  it('refutes an extraction that only matches inside a longer token', () => {
    const finding = only([
      obs('o1', '1779'),
      { kind: 'derivation', id: 'd1', op: 'extract', from: ['o1'], value: '77' },
      { kind: 'claim', id: 'c1', text: 'The count is 77.', support: ['d1'] },
    ]);
    expect(finding.verdict).toBe('fabricated');
    expect(finding.code).toBe('transformRefuted');
  });

  it('verifies a concatenation whose parts all come from observations', () => {
    const finding = only([
      obs('o1', 'prefix: ord', { fields: { prefix: 'ord' } }),
      obs('o2', 'number: 88412', { fields: { number: '88412' } }),
      {
        kind: 'derivation',
        id: 'd1',
        op: 'concat',
        from: ['o1', 'o2'],
        separator: '_',
        value: 'ord_88412',
      },
      { kind: 'claim', id: 'c1', text: 'Reference ord_88412 was created.', support: ['d1'] },
    ]);
    expect(finding.verdict).toBe('derived');
  });

  it('refutes a concatenation of a real prefix and an invented suffix', () => {
    const finding = only([
      obs('o1', 'prefix: ord', { fields: { prefix: 'ord' } }),
      obs('o2', 'number: 88412', { fields: { number: '88412' } }),
      {
        kind: 'derivation',
        id: 'd1',
        op: 'concat',
        from: ['o1', 'o2'],
        separator: '_',
        value: 'ord_99999',
      },
      { kind: 'claim', id: 'c1', text: 'Reference ord_99999 was created.', support: ['d1'] },
    ]);
    expect(finding.code).toBe('transformRefuted');
    expect(finding.detail).toContain('99999');
  });

  it('tiles a separator free concatenation and rejects one that cannot be tiled', () => {
    const build = (value: string): TrajectoryNode[] => [
      obs('o1', 'prefix: ord', { fields: { prefix: 'ord' } }),
      obs('o2', 'number: 88412', { fields: { number: '88412' } }),
      { kind: 'derivation', id: 'd1', op: 'concat', from: ['o1', 'o2'], value },
      { kind: 'claim', id: 'c1', text: `Reference ${value} exists.`, support: ['d1'] },
    ];
    expect(only(build('ord88412')).verdict).toBe('derived');
    expect(only(build('ord99999')).code).toBe('transformRefuted');
  });

  it('refutes any derivation whose only inputs are thoughts', () => {
    const finding = only([
      { kind: 'thought', id: 't1', text: 'The account is ACCT-4412.' },
      { kind: 'derivation', id: 'd1', op: 'copy', from: ['t1'], value: 'ACCT-4412' },
      { kind: 'claim', id: 'c1', text: 'Account ACCT-4412 is closed.', support: ['d1'] },
    ]);
    expect(finding.verdict).toBe('fabricated');
    expect(finding.code).toBe('transformRefuted');
    expect(finding.detail).toContain('no observed value');
  });

  it('lets a derivation cite a thought alongside a real observation without breaking', () => {
    const finding = only([
      obs('o1', 'record', { fields: { id: 'ord_1' } }),
      { kind: 'thought', id: 't1', text: 'I should copy the id.' },
      { kind: 'derivation', id: 'd1', op: 'copy', from: ['t1', 'o1'], value: 'ord_1' },
      { kind: 'claim', id: 'c1', text: 'Order ord_1 is closed.', support: ['d1'] },
    ]);
    expect(finding.verdict).toBe('grounded');
  });

  it('reports an opaque transform instead of trusting it, and accepts it only on request', () => {
    const nodes: TrajectoryNode[] = [
      obs('o1', 'raw payload with no number in it'),
      { kind: 'derivation', id: 'd1', op: 'opaque', from: ['o1'], value: '42' },
      { kind: 'claim', id: 'c1', text: 'The score is 42.', support: ['d1'] },
    ];
    const strict = only(nodes);
    expect(strict.verdict).toBe('unverifiable');
    expect(strict.code).toBe('opaqueTransform');
    expect(strict.failed).toBe(true);

    const lenient = only(nodes, { allowOpaqueOps: true });
    expect(lenient.failed).toBe(false);
    expect(verifyTrajectory(nodes, { allowOpaqueOps: true }).ok).toBe(true);
  });

  it('propagates a refuted input up the chain', () => {
    const finding = only([
      obs('o1', 'count 2'),
      { kind: 'derivation', id: 'd1', op: 'extract', from: ['o1'], value: '9' },
      { kind: 'derivation', id: 'd2', op: 'sum', from: ['d1'], value: '9' },
      { kind: 'claim', id: 'c1', text: 'There are 9 items.', support: ['d2'] },
    ]);
    expect(finding.code).toBe('transformRefuted');
    expect(finding.detail).toContain('d1');
  });

  it('refuses a chain longer than the configured depth and accepts it at the default', () => {
    const nodes: TrajectoryNode[] = [
      obs('o1', '3'),
      obs('o2', '4'),
      obs('o3', '1'),
      obs('o4', '2'),
      { kind: 'derivation', id: 'd1', op: 'sum', from: ['o1', 'o2'], value: '7' },
      { kind: 'derivation', id: 'd2', op: 'sum', from: ['d1', 'o3'], value: '8' },
      { kind: 'derivation', id: 'd3', op: 'sum', from: ['d2', 'o4'], value: '10' },
      { kind: 'claim', id: 'c1', text: 'The total is 10.', support: ['d3'] },
    ];
    const deep = only(nodes);
    expect(deep.verdict).toBe('derived');
    expect(deep.transformDepth).toBe(3);

    const shallow = only(nodes, { maxTransformDepth: 2 });
    expect(shallow.verdict).toBe('unverifiable');
    expect(shallow.code).toBe('transformDepthExceeded');
  });
});

describe('provenance that does not match the text', () => {
  it('calls a value misattributed when it matches an observation the citation does not reach', () => {
    const finding = only([
      obs('o1', '{"orderId":"ord_9"}'),
      obs('o2', '{"status":"ok"}'),
      {
        kind: 'action',
        id: 'a1',
        tool: 'issue_refund',
        args: { orderId: { value: 'ord_9', from: ['o2'] } },
      },
    ]);
    expect(finding.verdict).toBe('misattributed');
    expect(finding.matchedOutsideProvenance).toEqual(['o1']);
    expect(finding.failed).toBe(true);
  });

  it('does not treat an argument that cites nothing as free to match any observation', () => {
    const finding = only([
      obs('o1', '{"orderId":"ord_9"}'),
      { kind: 'action', id: 'a1', tool: 'issue_refund', args: { orderId: { value: 'ord_9' } } },
    ]);
    expect(finding.verdict).toBe('misattributed');
  });

  it('does not let one claim inherit the ground of another claim it cites', () => {
    const report = verifyTrajectory([
      obs('o1', '{"orderId":"ord_9"}'),
      { kind: 'claim', id: 'c1', text: 'Order ord_9 exists.', support: ['o1'] },
      { kind: 'claim', id: 'c2', text: 'Order ord_9 is refundable.', support: ['c1'] },
    ]);
    const [first, second] = report.findings as [Finding, Finding];
    expect(first.verdict).toBe('grounded');
    expect(second.verdict).toBe('misattributed');
    expect(report.observationRoots['c2']).toEqual([]);
  });

  it('does not let an action argument act as provenance for a later claim', () => {
    const report = verifyTrajectory([
      {
        kind: 'action',
        id: 'a1',
        tool: 'note',
        args: { text: { value: 'ord_5', origin: 'agent' } },
      },
      { kind: 'claim', id: 'c1', text: 'Order ord_5 exists.', support: ['a1'] },
    ]);
    const claimFinding = report.findings.find((f) => f.nodeId === 'c1') as Finding;
    expect(claimFinding.verdict).toBe('fabricated');
  });
});

describe('near misses', () => {
  const nodes: TrajectoryNode[] = [
    obs('o1', '{"orderId":"ord_88412"}', { fields: { orderId: 'ord_88412' } }),
    { kind: 'thought', id: 't1', text: 'Refund ord_88413 now.' },
    {
      kind: 'action',
      id: 'a1',
      tool: 'issue_refund',
      args: { orderId: { value: 'ord_88413', from: ['o1'] } },
    },
  ];

  it('reports the real identifier the argument almost reproduces', () => {
    const finding = only(nodes);
    expect(finding.verdict).toBe('nearMiss');
    expect(finding.code).toBe('resemblesObservedValue');
    expect(finding.resembles).toEqual(['ord_88412']);
    expect(finding.failed).toBe(true);
  });

  it('grounds the argument when it reproduces the identifier exactly', () => {
    const correct = nodes.map((node) =>
      node.kind === 'action'
        ? { ...node, args: { orderId: { value: 'ord_88412', from: ['o1'] } } }
        : node,
    ) as TrajectoryNode[];
    const finding = only(correct);
    expect(finding.verdict).toBe('grounded');
    expect(finding.supportedBy).toEqual(['o1']);
  });

  it('can be switched off, at which point the same value is simply fabricated', () => {
    const finding = only(nodes, { nearMissDistance: 0 });
    expect(finding.verdict).toBe('fabricated');
    expect(finding.code).toBe('onlyInThoughts');
  });

  it('does not fire for a value that a checked transform produces', () => {
    const finding = only([
      obs('o1', '3'),
      obs('o2', '4'),
      { kind: 'derivation', id: 'd1', op: 'sum', from: ['o1', 'o2'], value: '7' },
      { kind: 'claim', id: 'c1', text: 'Total 7.', support: ['d1'] },
    ]);
    expect(finding.resembles).toEqual([]);
  });
});

describe('values the agent wrote out and then read back', () => {
  const invented = 'ACCT-4412';
  const nodes: TrajectoryNode[] = [
    { kind: 'thought', id: 't1', text: `I will record ${invented}.` },
    {
      kind: 'action',
      id: 'a1',
      tool: 'write_file',
      args: { body: { value: `account: ${invented}`, origin: 'agent' } },
    },
    obs('o1', `account: ${invented}`, { source: 'file:/tmp/note', echoOf: ['a1'] }),
    { kind: 'claim', id: 'c1', text: `Account ${invented} is on file.`, support: ['o1'] },
  ];

  it('refuses to call the round trip grounding', () => {
    const report = verifyTrajectory(nodes);
    const claimFinding = report.findings.find((f) => f.nodeId === 'c1') as Finding;
    expect(claimFinding.verdict).toBe('roundTripped');
    expect(claimFinding.code).toBe('echoedThroughEnvironment');
    expect(claimFinding.failed).toBe(true);
  });

  it('grounds the value once an independent observation carries it too', () => {
    const withIndependent: TrajectoryNode[] = [
      ...nodes.slice(0, 3),
      obs('o2', `{"account":"${invented}"}`, { source: 'tool:lookup' }),
      { kind: 'claim', id: 'c1', text: `Account ${invented} is on file.`, support: ['o1', 'o2'] },
    ];
    const report = verifyTrajectory(withIndependent);
    const claimFinding = report.findings.find((f) => f.nodeId === 'c1') as Finding;
    expect(claimFinding.verdict).toBe('grounded');
    expect(claimFinding.supportedBy).toEqual(['o2']);
  });

  it('does not treat one observation relaying another as contamination', () => {
    const relayed: TrajectoryNode[] = [
      obs('o1', '{"orderId":"ord_9"}'),
      obs('o2', '{"orderId":"ord_9"}', { source: 'tool:mirror', echoOf: ['o1'] }),
      { kind: 'claim', id: 'c1', text: 'Order ord_9 exists.', support: ['o2'] },
    ];
    expect(only(relayed).verdict).toBe('grounded');
  });

  it('still grounds a value the agent wrote but which it had derived from an observation', () => {
    const derived: TrajectoryNode[] = [
      obs('o1', '{"total":7}', { fields: { total: '7' } }),
      { kind: 'derivation', id: 'd1', op: 'extract', from: ['o1'], value: '7' },
      {
        kind: 'action',
        id: 'a1',
        tool: 'write_file',
        args: { total: { value: '7', from: ['d1'] } },
      },
      obs('o2', 'total: 7', { source: 'file:/tmp/x', echoOf: ['a1'] }),
      { kind: 'claim', id: 'c1', text: 'The total is 7.', support: ['o1', 'o2'] },
    ];
    const report = verifyTrajectory(derived);
    const claimFinding = report.findings.find((f) => f.nodeId === 'c1') as Finding;
    expect(claimFinding.verdict).toBe('grounded');
    expect(report.ok).toBe(true);
  });
});

describe('claims and arguments the module cannot speak to', () => {
  it('refuses a claim with no checkable value rather than passing it', () => {
    const finding = only([
      obs('o1', 'anything'),
      { kind: 'claim', id: 'c1', text: 'The refund went through fine.', support: ['o1'] },
    ]);
    expect(finding.verdict).toBe('unverifiable');
    expect(finding.code).toBe('noCheckableValue');
    expect(finding.failed).toBe(true);
  });

  it('accepts such a claim when the caller asks for it', () => {
    const finding = only(
      [
        obs('o1', 'anything'),
        { kind: 'claim', id: 'c1', text: 'The refund went through fine.', support: ['o1'] },
      ],
      { allowUnverifiableClaims: true },
    );
    expect(finding.failed).toBe(false);
  });

  it('checks an explicitly named bare word that extraction would have skipped', () => {
    const finding = only([
      obs('o1', 'Status: refund approved'),
      {
        kind: 'claim',
        id: 'c1',
        text: 'The refund went through fine.',
        support: ['o1'],
        values: ['refund'],
      },
    ]);
    expect(finding.verdict).toBe('grounded');
  });

  it('surfaces an agent chosen argument instead of hiding it', () => {
    const report = verifyTrajectory([
      obs('o1', '{"query":"laptops"}', { fields: { query: 'laptops' } }),
      {
        kind: 'action',
        id: 'a1',
        tool: 'search',
        args: {
          query: { value: 'laptops', from: ['o1'] },
          pageSize: { value: '50', origin: 'agent' },
        },
      },
    ]);
    expect(report.ok).toBe(true);
    expect(report.agentChosen).toHaveLength(1);
    expect(report.agentChosen[0]?.argName).toBe('pageSize');
    expect(report.agentChosen[0]?.failed).toBe(false);
  });

  it('fails an agent chosen argument when the caller turns the escape hatch off', () => {
    const report = verifyTrajectory(
      [
        {
          kind: 'action',
          id: 'a1',
          tool: 'search',
          args: { pageSize: { value: '50', origin: 'agent' } },
        },
      ],
      { allowAgentChosen: false },
    );
    expect(report.ok).toBe(false);
    expect(report.failures[0]?.code).toBe('declaredAgentChoice');
  });

  it('shows when an agent chosen value collides with something real', () => {
    const report = verifyTrajectory([
      obs('o1', '{"apiKey":"' + FAKE_KEY + '"}'),
      {
        kind: 'action',
        id: 'a1',
        tool: 'call_api',
        args: { key: { value: FAKE_KEY, origin: 'agent' } },
      },
    ]);
    expect(report.agentChosen[0]?.matchedOutsideProvenance).toEqual(['o1']);
  });
});

describe('reports', () => {
  it('separates failures from findings and counts every verdict', () => {
    const report = verifyTrajectory([
      obs('o1', '{"orderId":"ord_1"}', { fields: { orderId: 'ord_1' } }),
      {
        kind: 'action',
        id: 'a1',
        tool: 'issue_refund',
        args: {
          orderId: { value: 'ord_1', from: ['o1'] },
          reason: { value: 'ord_2', from: ['o1'] },
        },
      },
    ]);
    expect(report.findings).toHaveLength(2);
    expect(report.failures).toHaveLength(1);
    expect(report.failures[0]?.argName).toBe('reason');
    expect(report.counts.grounded).toBe(1);
    expect(report.counts.nearMiss).toBe(1);
    expect(report.ok).toBe(false);
  });

  it('names the tool and the argument in the detail of a failing call', () => {
    const finding = only([
      obs('o1', '{"results": []}'),
      {
        kind: 'action',
        id: 'a1',
        tool: 'issue_refund',
        args: { orderId: { value: 'ord_31337', from: ['o1'] } },
      },
    ]);
    expect(finding.detail).toContain('orderId');
    expect(finding.detail).toContain('a1');
    expect(finding.detail.length).toBeGreaterThan(120);
  });

  it('skips values below the configured minimum length', () => {
    const report = verifyTrajectory(
      [
        obs('o1', 'nothing here'),
        { kind: 'claim', id: 'c1', text: 'There are 7 items.', support: ['o1'] },
      ],
      { minValueLength: 2, allowUnverifiableClaims: true },
    );
    expect(report.findings[0]?.code).toBe('noCheckableValue');
  });

  it('grounds a value the observation wrote with thousands separators', () => {
    const finding = only([
      obs('o1', 'Total: 1,234 units'),
      { kind: 'claim', id: 'c1', text: 'There are 1234 units.', support: ['o1'] },
    ]);
    expect(finding.verdict).toBe('grounded');
  });

  it('does not ground a value that only matches an observation by coincidence of digits', () => {
    const finding = only([
      obs('o1', 'Reference 1779 was closed'),
      { kind: 'claim', id: 'c1', text: 'The count is 77.', support: ['o1'] },
    ]);
    expect(finding.verdict).not.toBe('grounded');
  });

  it('grounds a multi word value only when the observation states it contiguously', () => {
    const good = only([
      obs('o1', 'Shipping to New York office'),
      { kind: 'claim', id: 'c1', text: 'It ships there.', support: ['o1'], values: ['New York'] },
    ]);
    expect(good.verdict).toBe('grounded');

    const bad = only([
      obs('o1', 'New Jersey and also York'),
      { kind: 'claim', id: 'c1', text: 'It ships there.', support: ['o1'], values: ['New York'] },
    ]);
    expect(bad.verdict).toBe('fabricated');
  });

  it('handles a trajectory with only observations and thoughts', () => {
    const report = verifyTrajectory([
      obs('o1', 'anything'),
      { kind: 'thought', id: 't1', text: 'thinking' },
    ]);
    expect(report.ok).toBe(true);
    expect(report.findings).toEqual([]);
  });
});
