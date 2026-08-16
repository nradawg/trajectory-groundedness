import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { verifyTrajectory, type TrajectoryNode } from '../src/index.js';

const srcDir = fileURLToPath(new URL('../src/', import.meta.url));
const readmePath = fileURLToPath(new URL('../README.md', import.meta.url));

function longDashes(text: string): string[] {
  return text.split('\n').filter((line) => /[–—]/.test(line));
}

describe('house style', () => {
  it('has no long dashes anywhere in the source', () => {
    for (const file of readdirSync(srcDir)) {
      const offenders = longDashes(readFileSync(srcDir + file, 'utf8'));
      expect(offenders, `${file} contains a long dash`).toEqual([]);
    }
  });

  it('has no long dashes in the README', () => {
    expect(longDashes(readFileSync(readmePath, 'utf8'))).toEqual([]);
  });

  it('has no long dashes in any message the module produces', () => {
    const nodes: TrajectoryNode[] = [
      { kind: 'observation', id: 'o1', source: 'tool', content: 'qty 3 and price 5' },
      { kind: 'thought', id: 't1', text: 'the id is ord_9991' },
      { kind: 'derivation', id: 'd1', op: 'opaque', from: ['o1'], value: '42' },
      { kind: 'derivation', id: 'd2', op: 'copy', from: ['t1'], value: 'ord_9991' },
      { kind: 'claim', id: 'c1', text: 'The score is 42.', support: ['d1'] },
      { kind: 'claim', id: 'c2', text: 'Order ord_9991 exists.', support: ['d2'] },
      { kind: 'claim', id: 'c3', text: 'It went fine.', support: ['o1'] },
      {
        kind: 'action',
        id: 'a1',
        tool: 'refund',
        args: { orderId: { value: 'ord_8888', from: ['o1'] }, size: { value: '5', origin: 'agent' } },
      },
    ];
    const report = verifyTrajectory(nodes);
    expect(report.findings.length).toBeGreaterThan(4);
    for (const finding of report.findings) {
      expect(longDashes(finding.detail), finding.code).toEqual([]);
      expect(finding.detail.endsWith('.')).toBe(true);
    }
  });
});
