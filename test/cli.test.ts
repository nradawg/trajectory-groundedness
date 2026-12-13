import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { runCli } from '../src/cli.js';

const examplePath = fileURLToPath(new URL('../examples/refund.anthropic.json', import.meta.url));

function run(argv: string[], stdin = ''): { status: number; out: string; err: string } {
  let out = '';
  let err = '';
  const status = runCli(argv, {
    read: (file) => (file === undefined ? stdin : readFileSync(file, 'utf8')),
    out: (text) => (out += text),
    err: (text) => (err += text),
  });
  return { status, out, err };
}

describe('command line', () => {
  it('exits 1 and prints the report when a value is not grounded', () => {
    const result = run([examplePath]);
    expect(result.status).toBe(1);
    const report = JSON.parse(result.out);
    expect(report.format).toBe('anthropic');
    expect(report.ok).toBe(false);
    expect(report.counts.roundTripped).toBe(2);
    expect(result.err).toContain('roundTripped');
  });

  it('exits 0 for a transcript that holds up, read from standard input', () => {
    const transcript = [
      { role: 'user', content: 'Refund ord_1001.' },
      { role: 'assistant', tool_calls: [{ id: 'a', function: { name: 'refund', arguments: '{"id":"ord_1001"}' } }] },
      { role: 'tool', tool_call_id: 'a', content: 'ok' },
    ];
    const result = run([], JSON.stringify(transcript));
    expect(result.status).toBe(0);
    expect(JSON.parse(result.out).format).toBe('openai');
    expect(result.err).toBe('');
  });

  it('accepts hand written nodes', () => {
    const nodes = [
      { kind: 'observation', id: 'o1', source: 'user', content: 'ord_1' },
      { kind: 'action', id: 'a1', tool: 't', args: { id: { value: 'ord_1', from: ['o1'] } } },
    ];
    const result = run([], JSON.stringify(nodes));
    expect(result.status).toBe(0);
    expect(JSON.parse(result.out).format).toBe('nodes');
  });

  it('prints the converted nodes on request', () => {
    const result = run(['--nodes', '--claims', 'none', examplePath]);
    expect(result.status).toBe(0);
    const nodes = JSON.parse(result.out);
    expect(nodes.some((node: { kind: string }) => node.kind === 'claim')).toBe(false);
  });

  it('exits 2, not 1, when the input cannot be read', () => {
    expect(run([], 'not json').status).toBe(2);
    expect(run([], '{"messages": 5}').status).toBe(2);
    expect(run(['--format', 'xml']).status).toBe(2);
    expect(run(['--wat']).status).toBe(2);
    const dangling = [{ kind: 'claim', id: 'c1', text: 'x 1', support: ['missing'] }];
    const result = run(['--format', 'nodes'], JSON.stringify(dangling));
    expect(result.status).toBe(2);
    expect(result.err).toContain('missing');
  });

  it('switches echo marking off with a flag', () => {
    const result = run(['--no-echo', examplePath]);
    expect(JSON.parse(result.out).counts.roundTripped).toBe(0);
  });
});
