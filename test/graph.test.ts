import { describe, expect, it } from 'vitest';
import { GroundingError, verifyTrajectory, type TrajectoryNode } from '../src/index.js';

function observation(id: string, content: string): TrajectoryNode {
  return { kind: 'observation', id, source: 'tool:test', content };
}

function expectError(nodes: unknown, code: string): GroundingError {
  let caught: unknown = null;
  try {
    verifyTrajectory(nodes as TrajectoryNode[]);
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(GroundingError);
  const error = caught as GroundingError;
  expect(error.code).toBe(code);
  // Every message has to say what to do about it, not just what went wrong.
  expect(error.message.length).toBeGreaterThan(80);
  return error;
}

describe('structural validation', () => {
  it('accepts an empty trajectory', () => {
    const report = verifyTrajectory([]);
    expect(report.ok).toBe(true);
    expect(report.findings).toEqual([]);
  });

  it('rejects a non array trajectory', () => {
    expectError({ kind: 'observation' }, 'badNode');
  });

  it('rejects an entry that is not an object', () => {
    expectError(['not a node'], 'badNode');
  });

  it('rejects an unknown kind', () => {
    expectError([{ kind: 'reflection', id: 'r1' }], 'badNode');
  });

  it('rejects a node with no id', () => {
    expectError([{ kind: 'thought', text: 'hm' }], 'badNode');
  });

  it('rejects duplicate ids and names both positions', () => {
    const error = expectError(
      [observation('o1', 'a'), observation('o1', 'b')],
      'duplicateId',
    );
    expect(error.message).toContain('position 0');
    expect(error.message).toContain('position 1');
  });

  it('rejects a reference to an id that does not exist', () => {
    expectError(
      [{ kind: 'claim', id: 'c1', text: 'order 1', support: ['nope'] }],
      'unknownRef',
    );
  });

  it('rejects a forward reference', () => {
    expectError(
      [
        { kind: 'claim', id: 'c1', text: 'order ord_1', support: ['o1'] },
        observation('o1', 'ord_1'),
      ],
      'forwardRef',
    );
  });

  it('rejects a self reference', () => {
    expectError(
      [{ kind: 'derivation', id: 'd1', op: 'copy', from: ['d1'], value: 'x' }],
      'selfRef',
    );
  });

  it('rejects an unsupported derivation op and lists the supported ones', () => {
    const error = expectError(
      [
        observation('o1', 'x'),
        { kind: 'derivation', id: 'd1', op: 'multiply', from: ['o1'], value: '6' },
      ],
      'badNode',
    );
    expect(error.message).toContain('opaque');
  });

  it('rejects an observation with no content', () => {
    expectError([{ kind: 'observation', id: 'o1', source: 'tool' }], 'badNode');
  });

  it('rejects non string field values, which could never match a quoted value', () => {
    expectError(
      [{ kind: 'observation', id: 'o1', source: 'tool', content: 'x', fields: { qty: 3 } }],
      'badNode',
    );
  });

  it('rejects an action argument with no string value', () => {
    expectError(
      [{ kind: 'action', id: 'a1', tool: 'refund', args: { orderId: { from: [] } } }],
      'badNode',
    );
  });

  it('rejects an unrecognised argument origin', () => {
    expectError(
      [
        {
          kind: 'action',
          id: 'a1',
          tool: 'refund',
          args: { orderId: { value: 'ord_1', origin: 'user' } },
        },
      ],
      'badNode',
    );
  });

  it('rejects a claim whose support is not an array', () => {
    expectError([{ kind: 'claim', id: 'c1', text: 'x', support: 'o1' }], 'badNode');
  });

  it('rejects a bad option rather than silently using the default', () => {
    let caught: unknown = null;
    try {
      verifyTrajectory([], { maxTransformDepth: 0 });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(GroundingError);
    expect((caught as GroundingError).code).toBe('badOption');
  });
});
