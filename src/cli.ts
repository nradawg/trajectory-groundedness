/**
 * JSON in, JSON out, for running the check in CI.
 *
 * The exit status is the answer: 0 when every value is accounted for, 1 when
 * the report has failures, 2 when the input could not be read at all. The
 * last two are kept apart on purpose, because a pipeline that treats a
 * malformed transcript as an ungrounded one hides a data problem behind a
 * grounding answer.
 */

import { readFileSync } from 'node:fs';
import { fromAnthropicMessages, fromOpenAIMessages, looksLikeOpenAI, type AdapterOptions } from './adapters.js';
import { verify } from './verify.js';
import type { TrajectoryNode, VerifyOptions } from './types.js';

export const USAGE = `Usage: trajectory-groundedness [options] [file]

Reads a transcript as JSON from the file, or from standard input, and prints
the report as JSON. Exits 0 when nothing failed, 1 when the report has
failures, 2 when the input could not be read.

  --format <auto|anthropic|openai|nodes>   input shape, default auto
  --claims <final|all|none>                assistant text to check, default final
  --no-echo                                do not treat tool results as echoes of their call
  --allow-opaque                           accept derivations declared opaque
  --allow-unverifiable-claims              accept claims with no checkable value
  --nodes                                  print the converted nodes instead of the report
  --help                                   show this text
`;

export interface CliIo {
  /** Returns the input text. Called with the file argument, or undefined for standard input. */
  read: (file: string | undefined) => string;
  out: (text: string) => void;
  err: (text: string) => void;
}

const defaultIo: CliIo = {
  read: (file) => readFileSync(file === undefined || file === '-' ? 0 : file, 'utf8'),
  out: (text) => process.stdout.write(text),
  err: (text) => process.stderr.write(text),
};

function isNodeList(input: unknown): boolean {
  return (
    Array.isArray(input) &&
    input.length > 0 &&
    input.every((entry) => entry !== null && typeof entry === 'object' && typeof entry.kind === 'string')
  );
}

/** Run the command line. Returns the exit status instead of exiting, so it can be tested. */
export function runCli(argv: readonly string[], io: CliIo = defaultIo): number {
  let format = 'auto';
  let printNodes = false;
  let file: string | undefined;
  const adapter: AdapterOptions = {};
  const options: VerifyOptions = {};

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] as string;
    if (arg === '--help' || arg === '-h') {
      io.out(USAGE);
      return 0;
    }
    if (arg === '--format' || arg === '--claims') {
      const value = argv[i + 1];
      i += 1;
      const allowed = arg === '--format' ? ['auto', 'anthropic', 'openai', 'nodes'] : ['final', 'all', 'none'];
      if (value === undefined || !allowed.includes(value)) {
        io.err(`${arg} must be one of ${allowed.join(', ')}.\n`);
        return 2;
      }
      if (arg === '--format') format = value;
      else adapter.claims = value as AdapterOptions['claims'];
    } else if (arg === '--no-echo') adapter.echoToolResults = false;
    else if (arg === '--allow-opaque') options.allowOpaqueOps = true;
    else if (arg === '--allow-unverifiable-claims') options.allowUnverifiableClaims = true;
    else if (arg === '--nodes') printNodes = true;
    else if (arg.startsWith('--')) {
      io.err(`Unknown option ${arg}.\n\n${USAGE}`);
      return 2;
    } else if (file === undefined) file = arg;
    else {
      io.err(`Only one input file can be checked per run, and both ${file} and ${arg} were given.\n`);
      return 2;
    }
  }

  try {
    const input: unknown = JSON.parse(io.read(file));
    if (format === 'auto') {
      format = isNodeList(input) ? 'nodes' : looksLikeOpenAI(input) ? 'openai' : 'anthropic';
    }
    const nodes =
      format === 'nodes'
        ? (input as TrajectoryNode[])
        : format === 'openai'
          ? fromOpenAIMessages(input, adapter)
          : fromAnthropicMessages(input, adapter);
    if (printNodes) {
      io.out(`${JSON.stringify(nodes, null, 2)}\n`);
      return 0;
    }
    const report = verify(nodes, options);
    io.out(`${JSON.stringify({ format, ...report }, null, 2)}\n`);
    for (const failure of report.failures) {
      io.err(`${failure.verdict} (${failure.code}): ${failure.detail}\n`);
    }
    return report.ok ? 0 : 1;
  } catch (error) {
    io.err(`The input could not be checked. ${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }
}
