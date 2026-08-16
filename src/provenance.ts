/**
 * What a node can actually produce, and whether a declared transform holds.
 *
 * This is where the provenance boundary is enforced. `exactValuesOf` and
 * `groundTextOf` return nothing for a thought, so a derivation whose only
 * inputs are thoughts has no values to work from and is refuted no matter how
 * confidently the agent restated the number. There is no path through this
 * file where agent authored text becomes a value.
 */

import {
  type DerivationNode,
  type FindingCode,
  type ObservationNode,
  type TrajectoryNode,
} from './types.js';
import { asNumber, buildIndex, indexContains, tokenize, tokensEqual, trimEdges } from './text.js';
import { type Graph } from './graph.js';

export interface DerivationCheck {
  status: 'verified' | 'refuted' | 'unchecked';
  /** Set when the status is not `verified`. */
  code: FindingCode | null;
  message: string;
  /** Transform hops between this value and the observations underneath it. */
  depth: number;
}

/** Pieces beyond this count make a concat tiling meaningless rather than expensive. */
const MAX_CONCAT_PIECES = 512;

/**
 * Values a node states exactly. Observations state their whole payload and
 * each declared field; derivations state their computed value. Everything else
 * states nothing, which is the boundary in one line.
 */
export function exactValuesOf(node: TrajectoryNode): string[] {
  if (node.kind === 'observation') {
    return [node.content.trim(), ...Object.values(node.fields ?? {})];
  }
  if (node.kind === 'derivation') return [node.value];
  return [];
}

/** Text a node contributes as ground. Agent authored nodes contribute none. */
export function groundTextOf(node: TrajectoryNode): string {
  if (node.kind === 'observation') {
    return [node.content, ...Object.values(node.fields ?? {})].join('\n');
  }
  if (node.kind === 'derivation') return node.value;
  return '';
}

/**
 * Text a node contributes as agent output. Used only to detect a value the
 * agent wrote out and then read back in, never as support.
 */
export function agentTextOf(node: TrajectoryNode): string {
  switch (node.kind) {
    case 'thought':
      return node.text;
    case 'claim':
      return node.text;
    case 'derivation':
      return node.value;
    case 'action':
      return Object.values(node.args)
        .map((arg) => arg.value)
        .join('\n');
    case 'observation':
      // An observation relaying another observation is not contamination: the
      // content still originated outside the agent.
      return '';
  }
}

/** Inputs that can carry a value. Thoughts, claims and actions are skipped here. */
function groundedInputs(graph: Graph, from: readonly string[]): TrajectoryNode[] {
  const out: TrajectoryNode[] = [];
  for (const id of from) {
    const entry = graph.byId.get(id);
    if (entry === undefined) continue;
    if (entry.node.kind === 'observation' || entry.node.kind === 'derivation') out.push(entry.node);
  }
  return out;
}

/** Whether a derivation's computed value is the value being asked about. */
export function derivationYields(derivation: DerivationNode, value: string): boolean {
  const left = derivation.value.trim();
  const right = value.trim();
  return left === right || tokensEqual(trimEdges(left), trimEdges(right));
}

/**
 * Which of an observation's `echoOf` sources the value came from.
 *
 * A non empty result means the value in this observation is the agent's own
 * text handed back to it. The file read really happened, so the node is a
 * genuine observation, but for this particular value the round trip proves
 * nothing about the world.
 */
export function contaminationFor(
  graph: Graph,
  observation: ObservationNode,
  value: string,
): string[] {
  const sources: string[] = [];
  for (const ref of observation.echoOf ?? []) {
    const entry = graph.byId.get(ref);
    if (entry === undefined) continue;
    const text = agentTextOf(entry.node);
    if (text.length > 0 && indexContains(buildIndex(text), value)) sources.push(ref);
  }
  return sources;
}

export interface CheckContext {
  graph: Graph;
  maxTransformDepth: number;
  memo: Map<string, DerivationCheck>;
  /** Guards against re-entering a derivation while it is being checked. */
  active: Set<string>;
}

export function makeCheckContext(graph: Graph, maxTransformDepth: number): CheckContext {
  return { graph, maxTransformDepth, memo: new Map(), active: new Set() };
}

/**
 * Check one derivation, recursively.
 *
 * The three way result is the point. "Could not check" and "checked and it is
 * false" are different answers and a caller needs to tell them apart: the
 * first is a modelling gap to close, the second is an agent that produced a
 * number its own stated inputs do not produce.
 */
export function checkDerivation(context: CheckContext, derivation: DerivationNode): DerivationCheck {
  const cached = context.memo.get(derivation.id);
  if (cached !== undefined) return cached;
  if (context.active.has(derivation.id)) {
    // Ordering makes cycles impossible, so reaching here means the graph was
    // mutated between validation and checking. Refuse rather than recurse.
    return {
      status: 'unchecked',
      code: 'ambiguousTransformInput',
      message: `The derivation "${derivation.id}" was reached while it was already being checked, which means its inputs form a loop. A value that depends on itself has no base in any observation. Rebuild the trajectory so every derivation cites only earlier steps.`,
      depth: 0,
    };
  }
  context.active.add(derivation.id);
  const result = runCheck(context, derivation);
  context.active.delete(derivation.id);
  context.memo.set(derivation.id, result);
  return result;
}

function runCheck(context: CheckContext, derivation: DerivationNode): DerivationCheck {
  const inputs = groundedInputs(context.graph, derivation.from);

  if (inputs.length === 0) {
    return {
      status: 'refuted',
      code: 'transformRefuted',
      message: `The derivation "${derivation.id}" produced ${JSON.stringify(derivation.value)} from inputs that carry no observed value: every id it cites is a thought, a claim or an action. Reasoning about a number is not the same as reading one, so this value has no source outside the agent. Cite the observation the value came from, or accept that it was invented.`,
      depth: 1,
    };
  }

  let depth = 1;
  for (const input of inputs) {
    if (input.kind !== 'derivation') continue;
    const inner = checkDerivation(context, input);
    depth = Math.max(depth, inner.depth + 1);
    if (inner.status === 'refuted') {
      return {
        status: 'refuted',
        code: 'transformRefuted',
        message: `The derivation "${derivation.id}" builds on "${input.id}", which does not hold. ${inner.message}`,
        depth,
      };
    }
    if (inner.status === 'unchecked') {
      return {
        status: 'unchecked',
        code: inner.code ?? 'ambiguousTransformInput',
        message: `The derivation "${derivation.id}" builds on "${input.id}", which could not be checked. ${inner.message}`,
        depth,
      };
    }
  }

  if (depth > context.maxTransformDepth) {
    return {
      status: 'unchecked',
      code: 'transformDepthExceeded',
      message: `The derivation "${derivation.id}" sits ${depth} transforms above the nearest observation, past the configured limit of ${context.maxTransformDepth}. Each hop is another place a value can drift from what was actually seen, so a chain this long is reported rather than trusted. Shorten the chain, or raise maxTransformDepth once you have satisfied yourself the intermediate steps are sound.`,
      depth,
    };
  }

  switch (derivation.op) {
    case 'copy':
      return withDepth(checkCopy(derivation, inputs), depth);
    case 'extract':
      return withDepth(checkExtract(derivation, inputs), depth);
    case 'concat':
      return withDepth(checkConcat(derivation, inputs), depth);
    case 'sum':
      return withDepth(checkSum(derivation, inputs), depth);
    case 'opaque':
      return {
        status: 'unchecked',
        code: 'opaqueTransform',
        message: `The derivation "${derivation.id}" is declared opaque, so the value ${JSON.stringify(derivation.value)} was not checked against its inputs. Its inputs do reach real observations, but nothing here proves the value follows from them, and an unchecked transform is the cheapest place to introduce an invented value. Express the step as copy, extract, concat or sum if you can, or pass allowOpaqueOps to accept it deliberately.`,
        depth,
      };
  }
}

function withDepth(check: Omit<DerivationCheck, 'depth'>, depth: number): DerivationCheck {
  return { ...check, depth };
}

function checkCopy(
  derivation: DerivationNode,
  inputs: TrajectoryNode[],
): Omit<DerivationCheck, 'depth'> {
  for (const input of inputs) {
    for (const candidate of exactValuesOf(input)) {
      if (candidate === derivation.value || tokensEqual(candidate, derivation.value)) {
        return { status: 'verified', code: null, message: `Copied verbatim from "${input.id}".` };
      }
    }
  }
  return {
    status: 'refuted',
    code: 'transformRefuted',
    message: `The derivation "${derivation.id}" is declared a copy, but ${JSON.stringify(derivation.value)} is not equal to any value its inputs state. A copy that is not equal to its source is an edit, and an edited identifier is the failure this module exists to catch. Use extract if the value sits inside a larger payload, or correct the value.`,
  };
}

function checkExtract(
  derivation: DerivationNode,
  inputs: TrajectoryNode[],
): Omit<DerivationCheck, 'depth'> {
  for (const input of inputs) {
    const text = groundTextOf(input);
    if (text.length > 0 && indexContains(buildIndex(text), derivation.value)) {
      return { status: 'verified', code: null, message: `Found as a whole token inside "${input.id}".` };
    }
  }
  return {
    status: 'refuted',
    code: 'transformRefuted',
    message: `The derivation "${derivation.id}" is declared an extraction, but ${JSON.stringify(derivation.value)} does not appear as a whole token in any input. Note that a match halfway through a longer token does not count: reading "77" out of "1779" is not extraction, it is coincidence. Point the derivation at the input that really contains the value.`,
  };
}

function checkConcat(
  derivation: DerivationNode,
  inputs: TrajectoryNode[],
): Omit<DerivationCheck, 'depth'> {
  const pieces = new Set<string>();
  for (const input of inputs) {
    for (const value of exactValuesOf(input)) if (value.length > 0) pieces.add(value);
    if (input.kind === 'observation') {
      for (const token of tokenize(groundTextOf(input))) if (token.length > 0) pieces.add(token);
    }
  }
  if (pieces.size === 0 || pieces.size > MAX_CONCAT_PIECES) {
    return {
      status: 'unchecked',
      code: 'ambiguousTransformInput',
      message: `The derivation "${derivation.id}" concatenates inputs that offer ${pieces.size} candidate pieces, which is too ${pieces.size === 0 ? 'few' : 'many'} to decide anything. With that many candidates almost any string can be tiled, so a passing check would mean nothing. Insert extract derivations naming the exact pieces, then concatenate those.`,
    };
  }

  const separator = derivation.separator ?? '';
  if (separator.length > 0) {
    const parts = derivation.value.split(separator);
    const missing = parts.filter(
      (part) => part.length > 0 && ![...pieces].some((piece) => tokensEqual(piece, part)),
    );
    if (missing.length === 0) {
      return { status: 'verified', code: null, message: `Every part is stated by an input.` };
    }
    return {
      status: 'refuted',
      code: 'transformRefuted',
      message: `The derivation "${derivation.id}" concatenates ${JSON.stringify(derivation.value)}, but the part or parts ${missing.map((m) => JSON.stringify(m)).join(', ')} appear in none of its inputs. A real prefix joined to an invented suffix reads as grounded to anything that only checks the beginning of the string. Correct the value, or cite the input the missing part came from.`,
    };
  }

  if (tileable(derivation.value, pieces)) {
    return { status: 'verified', code: null, message: `Tiled from values the inputs state.` };
  }
  return {
    status: 'refuted',
    code: 'transformRefuted',
    message: `The derivation "${derivation.id}" concatenates ${JSON.stringify(derivation.value)}, but the value cannot be assembled end to end from anything its inputs state. Some part of it was introduced by the agent. Correct the value, or declare a separator so the check can report exactly which part is missing.`,
  };
}

/**
 * Whether `value` can be covered left to right by repeated pieces.
 *
 * Dynamic programming over positions rather than backtracking over
 * permutations, so a payload with hundreds of tokens stays linear. Pieces may
 * repeat: an agent joining the same delimiter twice is doing nothing wrong.
 */
function tileable(value: string, pieces: Set<string>): boolean {
  if (value.length === 0) return false;
  const reachable = new Array<boolean>(value.length + 1).fill(false);
  reachable[0] = true;
  for (let at = 0; at < value.length; at += 1) {
    if (reachable[at] !== true) continue;
    for (const piece of pieces) {
      if (piece.length === 0) continue;
      if (value.startsWith(piece, at)) reachable[at + piece.length] = true;
    }
  }
  return reachable[value.length] === true;
}

function checkSum(
  derivation: DerivationNode,
  inputs: TrajectoryNode[],
): Omit<DerivationCheck, 'depth'> {
  const target = asNumber(derivation.value.trim());
  if (target === null) {
    return {
      status: 'refuted',
      code: 'transformRefuted',
      message: `The derivation "${derivation.id}" is declared a sum, but ${JSON.stringify(derivation.value)} is not a number. A sum that does not produce a number cannot have been computed the way the trajectory says it was. Use a different op, or correct the value.`,
    };
  }

  let total = 0;
  for (const input of inputs) {
    const contribution = soleNumberOf(input);
    if (contribution === null) {
      return {
        status: 'unchecked',
        code: 'ambiguousTransformInput',
        message: `The derivation "${derivation.id}" sums "${input.id}", but that input does not offer exactly one number: it offers ${countNumbers(input)}. Picking one of several numbers out of a payload is a guess, and a guess that happens to make the arithmetic work would report a wrong total as grounded. Insert an extract derivation naming the number you meant, then sum those.`,
      };
    }
    total += contribution;
  }

  const tolerance = 1e-9 * Math.max(1, Math.abs(target));
  if (Math.abs(total - target) <= tolerance) {
    return { status: 'verified', code: null, message: `The inputs add up to ${target}.` };
  }
  return {
    status: 'refuted',
    code: 'transformRefuted',
    message: `The derivation "${derivation.id}" claims a sum of ${target}, but its inputs add up to ${total}. The value was not computed from the inputs the trajectory names, so either the arithmetic is wrong or the value came from somewhere the trajectory does not admit to. Correct the value or the input list.`,
  };
}

/** The single unambiguous number an input offers, or null when there is not exactly one. */
function soleNumberOf(input: TrajectoryNode): number | null {
  const numbers = numbersOf(input);
  return numbers.size === 1 ? ([...numbers][0] as number) : null;
}

function countNumbers(input: TrajectoryNode): string {
  const size = numbersOf(input).size;
  return size === 0 ? 'none' : `${size} distinct numbers`;
}

function numbersOf(input: TrajectoryNode): Set<number> {
  if (input.kind === 'derivation') {
    const value = asNumber(input.value.trim());
    return value === null ? new Set() : new Set([value]);
  }
  if (input.kind !== 'observation') return new Set();

  // Declared fields win over the raw payload. A caller who bothered to pull a
  // field out has told us which number matters, and falling through to the
  // payload would reintroduce the ambiguity they just resolved.
  const fieldNumbers = new Set<number>();
  for (const value of Object.values(input.fields ?? {})) {
    const parsed = asNumber(value.trim());
    if (parsed !== null) fieldNumbers.add(parsed);
  }
  if (fieldNumbers.size > 0) return fieldNumbers;

  const contentNumbers = new Set<number>();
  for (const token of tokenize(input.content)) {
    const parsed = asNumber(token);
    if (parsed !== null) contentNumbers.add(parsed);
  }
  return contentNumbers;
}
