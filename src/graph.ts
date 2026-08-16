/**
 * Structural validation and provenance reachability.
 *
 * A trajectory is an ordered list, and every reference must point backwards.
 * That single rule does three jobs at once: it rejects a derivation citing a
 * node that had not happened yet, it makes cycles impossible without a
 * separate cycle check, and it gives every node a well defined set of
 * observations that could have reached it.
 */

import {
  GroundingError,
  type ActionNode,
  type ClaimNode,
  type DerivationNode,
  type NodeKind,
  type ObservationNode,
  type ThoughtNode,
  type TrajectoryNode,
} from './types.js';
import { buildIndex, type TokenIndex } from './text.js';

const KINDS: readonly NodeKind[] = ['observation', 'thought', 'derivation', 'claim', 'action'];
const OPS = ['copy', 'extract', 'concat', 'sum', 'opaque'] as const;

export interface Entry {
  node: TrajectoryNode;
  /** Index in the trajectory. References must point at a strictly smaller one. */
  position: number;
}

export interface Graph {
  nodes: TrajectoryNode[];
  byId: Map<string, Entry>;
  /** Observation ids in trajectory order, for scanning what was available before a step. */
  observations: ObservationNode[];
  /** Lazily built token index per observation id, so a long payload is tokenized once. */
  indexOf(id: string): TokenIndex;
}

function fail(message: string, code: GroundingError['code']): never {
  throw new GroundingError(message, code);
}

function describe(kind: NodeKind, id: string): string {
  return `${kind} node "${id}"`;
}

/**
 * Validate shapes, reject duplicate ids, and reject every forward or self
 * reference. This throws rather than producing findings: a trajectory whose
 * edges do not resolve cannot be scored at all, and returning a report full of
 * `fabricated` verdicts would hide a data problem behind a grounding answer.
 */
export function buildGraph(nodes: TrajectoryNode[]): Graph {
  if (!Array.isArray(nodes)) {
    fail(
      'The trajectory must be an array of nodes in the order they happened. Provenance is checked by requiring every reference to point at an earlier position, so an unordered collection cannot be verified. Pass the steps as an array, oldest first.',
      'badNode',
    );
  }

  const byId = new Map<string, Entry>();
  const observations: ObservationNode[] = [];

  nodes.forEach((node, position) => {
    if (node === null || typeof node !== 'object') {
      fail(
        `The trajectory entry at position ${position} is not an object. Every step must be one of the node types this module understands, because an unrecognised step could be an observation carrying real ground truth and treating it as nothing would silently mark honest values as fabricated. Replace it with an observation, thought, derivation, claim or action node.`,
        'badNode',
      );
    }
    const kind = (node as { kind?: unknown }).kind;
    if (typeof kind !== 'string' || !KINDS.includes(kind as NodeKind)) {
      fail(
        `The trajectory entry at position ${position} has kind ${JSON.stringify(kind)}, which is not one of ${KINDS.join(', ')}. The kind decides whether a node can carry ground truth, so guessing it would move the boundary between what the agent observed and what the agent invented. Set an explicit kind.`,
        'badNode',
      );
    }
    const id = (node as { id?: unknown }).id;
    if (typeof id !== 'string' || id.length === 0) {
      fail(
        `The ${kind} node at position ${position} has no id. Ids are how one step cites another, and a step nothing can cite can never be used as provenance. Give every node a unique non empty id.`,
        'badNode',
      );
    }
    if (byId.has(id)) {
      const first = byId.get(id) as Entry;
      fail(
        `Two nodes share the id "${id}": one at position ${first.position} and one at position ${position}. A reference to "${id}" would resolve to either of them, and the two carry different provenance, so every value citing it would be scored against an arbitrary choice. Rename one of them.`,
        'duplicateId',
      );
    }
    validateShape(node, position);
    byId.set(id, { node, position });
    if (node.kind === 'observation') observations.push(node);
  });

  // References are resolved in a second pass so that a node may be defined
  // after the loop reached the node citing it fails for the right reason,
  // namely a forward reference rather than an unknown id.
  for (const [id, entry] of byId) {
    const node = entry.node;
    if (node.kind === 'derivation') {
      for (const ref of node.from) checkRef(byId, id, entry.position, ref, 'from');
    } else if (node.kind === 'claim') {
      for (const ref of node.support) checkRef(byId, id, entry.position, ref, 'support');
    } else if (node.kind === 'action') {
      for (const [argName, arg] of Object.entries(node.args)) {
        for (const ref of arg.from ?? []) {
          checkRef(byId, id, entry.position, ref, `args.${argName}.from`);
        }
      }
    } else if (node.kind === 'observation') {
      for (const ref of node.echoOf ?? []) checkRef(byId, id, entry.position, ref, 'echoOf');
    }
  }

  const indexes = new Map<string, TokenIndex>();
  return {
    nodes,
    byId,
    observations,
    indexOf(observationId: string): TokenIndex {
      const cached = indexes.get(observationId);
      if (cached !== undefined) return cached;
      const entry = byId.get(observationId);
      const text =
        entry !== undefined && entry.node.kind === 'observation'
          ? [entry.node.content, ...Object.values(entry.node.fields ?? {})].join('\n')
          : '';
      const built = buildIndex(text);
      indexes.set(observationId, built);
      return built;
    },
  };
}

function checkRef(
  byId: Map<string, Entry>,
  fromId: string,
  fromPosition: number,
  ref: unknown,
  field: string,
): void {
  if (typeof ref !== 'string' || ref.length === 0) {
    fail(
      `Node "${fromId}" lists ${JSON.stringify(ref)} in ${field}, which is not a node id. Provenance is only meaningful if every edge resolves to a real earlier step, so an unusable edge has to be reported rather than skipped. Use the id of the node the value came from.`,
      'unknownRef',
    );
  }
  if (ref === fromId) {
    fail(
      `Node "${fromId}" cites itself in ${field}. A value cannot be its own source, and accepting the edge would let any invented value declare itself grounded. Cite the observation or derivation the value actually came from.`,
      'selfRef',
    );
  }
  const target = byId.get(ref);
  if (target === undefined) {
    fail(
      `Node "${fromId}" cites "${ref}" in ${field}, but no node has that id. An unresolvable edge means the trajectory's own account of where the value came from cannot be checked, and this module will not fall back to searching the text for it. Add the missing node or correct the id.`,
      'unknownRef',
    );
  }
  if (target.position >= fromPosition) {
    fail(
      `Node "${fromId}" at position ${fromPosition} cites "${ref}" at position ${target.position} in ${field}, which is not earlier. A step cannot draw on information that had not arrived yet, and allowing it would let a later observation retroactively ground an earlier invention. Reorder the trajectory so causes precede effects.`,
      'forwardRef',
    );
  }
}

function validateShape(node: TrajectoryNode, position: number): void {
  switch (node.kind) {
    case 'observation':
      requireString(node, 'content', position);
      requireString(node, 'source', position);
      requireStringMap(node, 'fields', position);
      requireIdArray(node, 'echoOf', position, false);
      return;
    case 'thought':
      requireString(node, 'text', position);
      return;
    case 'derivation':
      requireIdArray(node, 'from', position, true);
      requireString(node, 'value', position);
      if (!OPS.includes(node.op)) {
        fail(
          `The derivation node "${node.id}" declares op ${JSON.stringify(node.op)}, which this module cannot check. The supported ops are ${OPS.join(', ')}. An unrecognised op would have to be trusted blindly, and a transform that is trusted blindly is the cheapest place to launder an invented value. Use one of the supported ops, or declare the step "opaque" so the report says out loud that it was not checked.`,
          'badNode',
        );
      }
      if (node.separator !== undefined && typeof node.separator !== 'string') {
        fail(
          `The derivation node "${node.id}" has a non string separator. The separator decides how a concatenated value is split back apart for checking, so a bad one would make the check meaningless. Pass a string, or leave it unset to have the value tiled from its inputs.`,
          'badNode',
        );
      }
      return;
    case 'claim':
      requireString(node, 'text', position);
      requireIdArray(node, 'support', position, true);
      if (node.values !== undefined) {
        if (!Array.isArray(node.values) || node.values.some((v) => typeof v !== 'string')) {
          fail(
            `The claim node "${node.id}" has a values field that is not an array of strings. Those values are exactly what gets checked, so a malformed list would quietly reduce the claim to nothing being verified. Pass an array of strings or omit the field to have the values extracted from the text.`,
            'badNode',
          );
        }
      }
      return;
    case 'action': {
      if (typeof node.tool !== 'string' || node.tool.length === 0) {
        fail(
          `The action node "${node.id}" has no tool name. The tool name is what makes a finding actionable when an argument turns out to be ungrounded. Set it to the name of the tool that was called.`,
          'badNode',
        );
      }
      if (node.args === null || typeof node.args !== 'object' || Array.isArray(node.args)) {
        fail(
          `The action node "${node.id}" has args that are not an object of argument names to values. Every argument is checked separately and reported by name, so a positional or missing args object would leave the call unverified. Pass an object such as { orderId: { value: "ord_1", from: ["obs_1"] } }.`,
          'badNode',
        );
      }
      for (const [argName, arg] of Object.entries(node.args)) {
        if (arg === null || typeof arg !== 'object' || typeof arg.value !== 'string') {
          fail(
            `The argument "${argName}" of action node "${node.id}" has no string value. An argument whose value cannot be read cannot be traced to an observation, and skipping it would turn an unchecked argument into a passing report. Give it a string value, stringifying structured arguments field by field if needed.`,
            'badNode',
          );
        }
        if (arg.origin !== undefined && arg.origin !== 'agent') {
          fail(
            `The argument "${argName}" of action node "${node.id}" declares origin ${JSON.stringify(arg.origin)}. The only recognised origin is "agent", which marks a value the agent legitimately chose itself such as a page size. Remove the field, or set it to "agent" and accept that the argument will be listed as unverified rather than grounded.`,
            'badNode',
          );
        }
        if (arg.from !== undefined && !Array.isArray(arg.from)) {
          fail(
            `The argument "${argName}" of action node "${node.id}" has a from field that is not an array of node ids. That field is the agent's account of where the argument came from and it is the starting point for the whole provenance walk. Pass an array of ids, or omit it to declare that nothing was cited.`,
            'badNode',
          );
        }
      }
      return;
    }
  }
}

function requireString(node: TrajectoryNode, field: string, position: number): void {
  const value = (node as unknown as Record<string, unknown>)[field];
  if (typeof value !== 'string') {
    fail(
      `The ${describe(node.kind, node.id)} at position ${position} has no string ${field}. That text is what the check reads, so a missing one would score every value against an empty document and report honest values as fabricated. Set ${field} to a string, using an empty string only if the step genuinely produced no text.`,
      'badNode',
    );
  }
}

function requireStringMap(node: TrajectoryNode, field: string, position: number): void {
  const value = (node as unknown as Record<string, unknown>)[field];
  if (value === undefined) return;
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    fail(
      `The ${describe(node.kind, node.id)} at position ${position} has a ${field} that is not an object of names to string values. Fields are compared exactly and are the reliable way to make a value checkable, so a malformed map would silently fall back to token matching over the raw payload. Pass an object of strings.`,
      'badNode',
    );
  }
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (typeof entry !== 'string') {
      fail(
        `The ${describe(node.kind, node.id)} at position ${position} has a non string value for field "${key}". Comparison is textual, so a number or object here would never match anything the agent quoted. Stringify the value before passing it.`,
        'badNode',
      );
    }
  }
}

function requireIdArray(
  node: TrajectoryNode,
  field: string,
  position: number,
  required: boolean,
): void {
  const value = (node as unknown as Record<string, unknown>)[field];
  if (value === undefined && !required) return;
  if (!Array.isArray(value)) {
    fail(
      `The ${describe(node.kind, node.id)} at position ${position} has a ${field} that is not an array of node ids. That array is the agent's declared provenance and it is what gets walked, so treating a missing one as "everything" would make every value grounded by accident. Pass an array, empty if nothing was cited.`,
      'badNode',
    );
  }
}

/**
 * Every node reachable backwards from `startIds` along derivation inputs.
 *
 * Only derivation edges are traversed. A claim's support is deliberately not
 * followed: claims are outputs, and letting one claim inherit another claim's
 * ground would let a chain of restatements carry an invented value further and
 * further from the check that would have caught it. To reuse a claim's ground,
 * cite the observations the claim cited.
 */
export function closureOf(graph: Graph, startIds: readonly string[]): Set<string> {
  const seen = new Set<string>();
  const stack = [...startIds];
  while (stack.length > 0) {
    const id = stack.pop();
    if (id === undefined || seen.has(id)) continue;
    seen.add(id);
    const entry = graph.byId.get(id);
    if (entry === undefined) continue;
    if (entry.node.kind === 'derivation') {
      for (const ref of entry.node.from) if (!seen.has(ref)) stack.push(ref);
    }
  }
  return seen;
}

export function observationsIn(graph: Graph, ids: Iterable<string>): ObservationNode[] {
  const out: ObservationNode[] = [];
  for (const id of ids) {
    const entry = graph.byId.get(id);
    if (entry !== undefined && entry.node.kind === 'observation') out.push(entry.node);
  }
  return out;
}

export function derivationsIn(graph: Graph, ids: Iterable<string>): DerivationNode[] {
  const out: DerivationNode[] = [];
  for (const id of ids) {
    const entry = graph.byId.get(id);
    if (entry !== undefined && entry.node.kind === 'derivation') out.push(entry.node);
  }
  return out;
}

export function thoughtsBefore(graph: Graph, position: number): ThoughtNode[] {
  const out: ThoughtNode[] = [];
  for (const entry of graph.byId.values()) {
    if (entry.position < position && entry.node.kind === 'thought') out.push(entry.node);
  }
  return out;
}

export function observationsBefore(graph: Graph, position: number): ObservationNode[] {
  const out: ObservationNode[] = [];
  for (const observation of graph.observations) {
    const entry = graph.byId.get(observation.id);
    if (entry !== undefined && entry.position < position) out.push(observation);
  }
  return out;
}

export type CitingNode = ClaimNode | ActionNode;
