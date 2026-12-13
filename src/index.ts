/**
 * trajectory-groundedness
 *
 * Verify that every claim an agent makes and every argument it hands to a tool
 * traces back to something the agent actually observed.
 *
 *   import { verifyTrajectory } from 'trajectory-groundedness';
 *
 *   const report = verifyTrajectory(steps);
 *   if (!report.ok) for (const failure of report.failures) console.error(failure.detail);
 *
 * The interesting work is in three places: `src/graph.ts` decides which nodes
 * a value's declared provenance can reach, `src/provenance.ts` decides what
 * those nodes can actually produce and whether each transform holds, and
 * `src/verify.ts` applies the precedence order that turns those two answers
 * into a verdict.
 */

export {
  GroundingError,
  type ActionArg,
  type ActionNode,
  type ClaimNode,
  type DerivationNode,
  type DerivationOp,
  type Finding,
  type FindingCode,
  type GroundingErrorCode,
  type NodeKind,
  type ObservationNode,
  type ThoughtNode,
  type TrajectoryNode,
  type TrajectoryReport,
  type Verdict,
  type VerifyOptions,
} from './types.js';

export { extractValues, tokenize } from './text.js';

export {
  fromAnthropicMessages,
  fromOpenAIMessages,
  type AdapterOptions,
  type ArgHandling,
} from './adapters.js';

import { verify } from './verify.js';
import { buildIndex, indexContains } from './text.js';
import type { TrajectoryNode, TrajectoryReport, VerifyOptions } from './types.js';

/**
 * Check a trajectory. Throws `GroundingError` when the trajectory itself is
 * malformed, and returns a report otherwise.
 *
 * Nodes must be in the order they happened, oldest first. Every reference has
 * to point at an earlier position, which is what makes provenance a directed
 * acyclic graph rather than a pile of ids.
 */
export function verifyTrajectory(
  nodes: TrajectoryNode[],
  options: VerifyOptions = {},
): TrajectoryReport {
  return verify(nodes, options);
}

/**
 * The two naive checks this module exists to replace. Exported on purpose,
 * named honestly, and never used by `verifyTrajectory`.
 *
 * Both are token aware rather than plain substring searches, so this is the
 * best version of the wrong idea rather than a straw one, and both are still
 * confidently wrong in opposite directions:
 *
 *   scope 'context' searches everything, including the agent's own thoughts,
 *   so an identifier the agent invented and then restated three times while
 *   reasoning comes back grounded, and each restatement makes it look more
 *   grounded rather than less.
 *
 *   scope 'observations' searches only what came from outside, which fixes
 *   that and breaks the other half: a total correctly computed from two
 *   observed quantities appears in no observation, so a real value comes back
 *   ungrounded and the agent is punished for doing arithmetic.
 *
 * Neither can be fixed by adjusting the scope, because grounding is a property
 * of the provenance edges, not of the strings.
 */
export function appearsAnywhereInContext(
  nodes: TrajectoryNode[],
  value: string,
  scope: 'context' | 'observations' = 'context',
): boolean {
  const parts: string[] = [];
  for (const node of nodes) {
    if (node.kind === 'observation') {
      parts.push(node.content, ...Object.values(node.fields ?? {}));
      continue;
    }
    if (scope === 'observations') continue;
    switch (node.kind) {
      case 'thought':
        parts.push(node.text);
        break;
      case 'derivation':
        parts.push(node.value);
        break;
      case 'claim':
        parts.push(node.text);
        break;
      case 'action':
        for (const arg of Object.values(node.args)) parts.push(arg.value);
        break;
    }
  }
  return indexContains(buildIndex(parts.join('\n')), value);
}
