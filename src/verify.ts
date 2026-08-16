/**
 * Turning the graph into verdicts.
 *
 * The precedence order below is the whole answer to the hard part, so it is
 * written out once here and followed exactly:
 *
 *   1. The value appears verbatim in an observation the declared provenance
 *      reaches, and the agent did not put it there.            grounded
 *   2. A fully checked transform chain over real observations
 *      produces exactly this value.                            derived
 *   3. A transform in the declared provenance claims this value
 *      and was disproved.                                      fabricated
 *   4. A transform in the declared provenance claims this value
 *      and could not be checked.                               unverifiable
 *   5. The only observation carrying it is one the agent wrote. roundTripped
 *   6. Some other observation carries it, but not one the
 *      declared provenance reaches.                            misattributed
 *   7. It closely resembles a real observed identifier.         nearMiss
 *   8. It appears only in the agent's own reasoning.            fabricated
 *   9. Nothing anywhere carries it.                             fabricated
 *
 * Note where step 8 sits. Thought text is consulted last and only to explain a
 * failure, never to justify a pass. The count of thought echoes is reported
 * because it measures how far an invented value has been laundered into the
 * context, and a larger count can only make the report worse.
 */

import {
  GroundingError,
  type Finding,
  type FindingCode,
  type ObservationNode,
  type TrajectoryNode,
  type TrajectoryReport,
  type Verdict,
  type VerifyOptions,
} from './types.js';
import {
  buildGraph,
  closureOf,
  derivationsIn,
  observationsBefore,
  observationsIn,
  thoughtsBefore,
  type Graph,
} from './graph.js';
import { buildIndex, findNearMisses, indexContains, isIdentifierLike, type TokenIndex } from './text.js';
import { extractValues } from './text.js';
import {
  checkDerivation,
  contaminationFor,
  derivationYields,
  makeCheckContext,
  type CheckContext,
  type DerivationCheck,
} from './provenance.js';

/** Beyond this many observed identifiers, near miss search stops adding value. */
const MAX_NEAR_MISS_CANDIDATES = 20000;

interface ResolvedOptions {
  allowOpaqueOps: boolean;
  allowAgentChosen: boolean;
  allowUnverifiableClaims: boolean;
  maxTransformDepth: number;
  nearMissDistance: number;
  minValueLength: number;
}

function resolveOptions(options: VerifyOptions): ResolvedOptions {
  const positiveInt = (value: number | undefined, fallback: number, name: string, min: number): number => {
    if (value === undefined) return fallback;
    if (!Number.isInteger(value) || value < min) {
      throw new GroundingError(
        `The option ${name} was set to ${JSON.stringify(value)}, which is not an integer of at least ${min}. This option changes how strict the check is, so a value that cannot be applied has to be reported instead of quietly replaced by the default. Pass an integer of at least ${min}, or leave the option unset.`,
        'badOption',
      );
    }
    return value;
  };
  return {
    allowOpaqueOps: options.allowOpaqueOps ?? false,
    allowAgentChosen: options.allowAgentChosen ?? true,
    allowUnverifiableClaims: options.allowUnverifiableClaims ?? false,
    maxTransformDepth: positiveInt(options.maxTransformDepth, 8, 'maxTransformDepth', 1),
    nearMissDistance: positiveInt(options.nearMissDistance, 1, 'nearMissDistance', 0),
    minValueLength: positiveInt(options.minValueLength, 1, 'minValueLength', 1),
  };
}

interface Assessment {
  verdict: Verdict;
  code: FindingCode;
  supportedBy: string[];
  matchedOutsideProvenance: string[];
  resembles: string[];
  transformDepth: number;
  detail: string;
}

interface Session {
  graph: Graph;
  options: ResolvedOptions;
  check: CheckContext;
  thoughtIndexes: Map<string, TokenIndex>;
}

export function verify(nodes: TrajectoryNode[], options: VerifyOptions = {}): TrajectoryReport {
  const resolved = resolveOptions(options);
  const graph = buildGraph(nodes);
  const session: Session = {
    graph,
    options: resolved,
    check: makeCheckContext(graph, resolved.maxTransformDepth),
    thoughtIndexes: new Map(),
  };

  const findings: Finding[] = [];
  const observationRoots: Record<string, string[]> = {};

  graph.nodes.forEach((node, position) => {
    if (node.kind === 'claim') {
      observationRoots[node.id] = rootsFor(graph, node.support);
      const values = (node.values ?? extractValues(node.text)).filter(
        (value) => value.trim().length >= resolved.minValueLength,
      );
      if (values.length === 0) {
        findings.push(noCheckableValueFinding(node.id, node.text, resolved));
        return;
      }
      for (const value of values) {
        findings.push(assessValue(session, node.id, undefined, value, node.support, position));
      }
      return;
    }

    if (node.kind === 'action') {
      const cited: string[] = [];
      for (const arg of Object.values(node.args)) cited.push(...(arg.from ?? []));
      observationRoots[node.id] = rootsFor(graph, cited);
      for (const [argName, arg] of Object.entries(node.args)) {
        if (arg.value.trim().length < resolved.minValueLength) continue;
        if (arg.origin === 'agent') {
          findings.push(agentChosenFinding(session, node, argName, position));
          continue;
        }
        findings.push(
          assessValue(session, node.id, argName, arg.value, arg.from ?? [], position),
        );
      }
    }
  });

  const counts: Record<Verdict, number> = {
    grounded: 0,
    derived: 0,
    roundTripped: 0,
    misattributed: 0,
    nearMiss: 0,
    fabricated: 0,
    unverifiable: 0,
  };
  for (const finding of findings) counts[finding.verdict] += 1;

  const failures = findings.filter((finding) => finding.failed);
  const agentChosen = findings.filter((finding) => finding.code === 'declaredAgentChoice');
  return { ok: failures.length === 0, findings, failures, agentChosen, observationRoots, counts };
}

function rootsFor(graph: Graph, declared: readonly string[]): string[] {
  return observationsIn(graph, closureOf(graph, declared))
    .map((observation) => observation.id)
    .sort();
}

function failedFor(code: FindingCode, verdict: Verdict, options: ResolvedOptions): boolean {
  if (verdict === 'grounded' || verdict === 'derived') return false;
  if (code === 'opaqueTransform') return !options.allowOpaqueOps;
  if (code === 'declaredAgentChoice') return !options.allowAgentChosen;
  if (code === 'noCheckableValue') return !options.allowUnverifiableClaims;
  return true;
}

function finish(
  session: Session,
  nodeId: string,
  argName: string | undefined,
  value: string,
  echoedInThoughts: string[],
  assessment: Assessment,
): Finding {
  const finding: Finding = {
    nodeId,
    value,
    verdict: assessment.verdict,
    code: assessment.code,
    failed: failedFor(assessment.code, assessment.verdict, session.options),
    supportedBy: assessment.supportedBy,
    matchedOutsideProvenance: assessment.matchedOutsideProvenance,
    resembles: assessment.resembles,
    transformDepth: assessment.transformDepth,
    echoedInThoughts,
    detail: assessment.detail,
  };
  if (argName !== undefined) finding.argName = argName;
  return finding;
}

function noCheckableValueFinding(
  nodeId: string,
  text: string,
  options: ResolvedOptions,
): Finding {
  return {
    nodeId,
    value: text,
    verdict: 'unverifiable',
    code: 'noCheckableValue',
    failed: failedFor('noCheckableValue', 'unverifiable', options),
    supportedBy: [],
    matchedOutsideProvenance: [],
    resembles: [],
    transformDepth: 0,
    echoedInThoughts: [],
    detail: `The claim "${nodeId}" contains no identifier, number, quoted string or address, so there is nothing here this module can trace to an observation. Reporting it as passing would be the same false confidence in a quieter shape: the claim would count towards a green report while nothing about it was actually checked. Name the load bearing values in the claim's values field, or pass allowUnverifiableClaims to accept prose that carries no checkable value.`,
  };
}

function agentChosenFinding(
  session: Session,
  node: Extract<TrajectoryNode, { kind: 'action' }>,
  argName: string,
  position: number,
): Finding {
  const arg = node.args[argName];
  const value = arg === undefined ? '' : arg.value;
  const priorObservations = observationsBefore(session.graph, position);
  const matched = priorObservations
    .filter((observation) => indexContains(session.graph.indexOf(observation.id), value))
    .map((observation) => observation.id);
  return {
    nodeId: node.id,
    argName,
    value,
    verdict: 'unverifiable',
    code: 'declaredAgentChoice',
    failed: failedFor('declaredAgentChoice', 'unverifiable', session.options),
    supportedBy: [],
    matchedOutsideProvenance: matched,
    resembles: [],
    transformDepth: 0,
    echoedInThoughts: thoughtEchoes(session, value, position),
    detail: `The argument "${argName}" of the call to ${node.tool} is declared as a value the agent chose itself, so it is reported rather than traced. Constants like a page size or a retry count genuinely do originate with the agent, and forcing callers to invent provenance for them would teach the encoding to lie. It is still listed here, and in report.agentChosen, because an escape hatch that disappears from the report is an escape hatch that gets used for identifiers.`,
  };
}

function thoughtEchoes(session: Session, value: string, position: number): string[] {
  const hits: string[] = [];
  for (const thought of thoughtsBefore(session.graph, position)) {
    let index = session.thoughtIndexes.get(thought.id);
    if (index === undefined) {
      index = buildIndex(thought.text);
      session.thoughtIndexes.set(thought.id, index);
    }
    if (indexContains(index, value)) hits.push(thought.id);
  }
  return hits;
}

function assessValue(
  session: Session,
  nodeId: string,
  argName: string | undefined,
  value: string,
  declared: readonly string[],
  position: number,
): Finding {
  const { graph } = session;
  const closure = closureOf(graph, declared);
  const provenanceObservations = observationsIn(graph, closure);
  const priorObservations = observationsBefore(graph, position);
  const echoed = thoughtEchoes(session, value, position);
  const where = argName === undefined ? `claim "${nodeId}"` : `argument "${argName}" of action "${nodeId}"`;

  const clean: string[] = [];
  const contaminated: { id: string; sources: string[] }[] = [];
  for (const observation of provenanceObservations) {
    if (!indexContains(graph.indexOf(observation.id), value)) continue;
    const sources = contaminationFor(graph, observation, value);
    if (sources.length === 0) clean.push(observation.id);
    else contaminated.push({ id: observation.id, sources });
  }

  if (clean.length > 0) {
    return finish(session, nodeId, argName, value, echoed, {
      verdict: 'grounded',
      code: 'verbatimInProvenance',
      supportedBy: clean.sort(),
      matchedOutsideProvenance: [],
      resembles: [],
      transformDepth: 0,
      detail: `The ${where} carries ${JSON.stringify(value)}, which appears as a whole token in ${clean.join(', ')}, and the declared provenance reaches ${clean.length === 1 ? 'that observation' : 'those observations'}. ${echoed.length > 0 ? `It is also restated in ${echoed.length} thought node${echoed.length === 1 ? '' : 's'}, which contributed nothing to this verdict.` : ''}`.trim(),
    });
  }

  const best = bestDerivation(session, closure, value);
  if (best !== null) {
    const supporting = rootsFor(graph, [best.id]);
    if (best.check.status === 'verified') {
      return finish(session, nodeId, argName, value, echoed, {
        verdict: 'derived',
        code: 'derivedThroughTransforms',
        supportedBy: supporting,
        matchedOutsideProvenance: [],
        resembles: [],
        transformDepth: best.check.depth,
        detail: `The ${where} carries ${JSON.stringify(value)}, which appears in no observation, and it does not need to: derivation "${best.id}" produces it through ${best.check.depth} checked transform${best.check.depth === 1 ? '' : 's'} over ${supporting.length === 0 ? 'no observation' : supporting.join(', ')}. ${best.check.message}`,
      });
    }
    if (best.check.status === 'refuted') {
      return finish(session, nodeId, argName, value, echoed, {
        verdict: 'fabricated',
        code: 'transformRefuted',
        supportedBy: [],
        matchedOutsideProvenance: outsideMatches(session, priorObservations, closure, value),
        resembles: [],
        transformDepth: best.check.depth,
        detail: `The ${where} carries ${JSON.stringify(value)} and cites derivation "${best.id}" for it, but that transform was checked and does not hold. ${best.check.message}`,
      });
    }
    return finish(session, nodeId, argName, value, echoed, {
      verdict: 'unverifiable',
      code: best.check.code ?? 'ambiguousTransformInput',
      supportedBy: supporting,
      matchedOutsideProvenance: outsideMatches(session, priorObservations, closure, value),
      resembles: [],
      transformDepth: best.check.depth,
      detail: `The ${where} carries ${JSON.stringify(value)} and cites derivation "${best.id}" for it. ${best.check.message}`,
    });
  }

  if (contaminated.length > 0) {
    const first = contaminated[0] as { id: string; sources: string[] };
    return finish(session, nodeId, argName, value, echoed, {
      verdict: 'roundTripped',
      code: 'echoedThroughEnvironment',
      supportedBy: [],
      matchedOutsideProvenance: contaminated.map((entry) => entry.id).sort(),
      resembles: [],
      transformDepth: 0,
      detail: `The ${where} carries ${JSON.stringify(value)}, and the only observation in its provenance that contains it is "${first.id}", which is marked as echoing back ${first.sources.join(', ')}. The read happened, so the observation is real, but this particular value is the agent's own text handed back to it, and a round trip through the environment is not evidence about the world. Cite an independent observation, or accept that nothing outside the agent has confirmed this value.`,
    });
  }

  const outside = outsideMatches(session, priorObservations, closure, value);
  if (outside.length > 0) {
    return finish(session, nodeId, argName, value, echoed, {
      verdict: 'misattributed',
      code: 'matchesUnrelatedObservation',
      supportedBy: [],
      matchedOutsideProvenance: outside,
      resembles: [],
      transformDepth: 0,
      detail: `The ${where} carries ${JSON.stringify(value)}, which does appear in ${outside.join(', ')}, but the declared provenance does not reach ${outside.length === 1 ? 'that observation' : 'any of those observations'}. Either the citation is wrong or the value was arrived at some other way and happens to collide with something real, and this module will not guess which. Cite the observation the value actually came from, then run the check again.`,
    });
  }

  const resembles = nearMisses(session, priorObservations, value);
  if (resembles.length > 0) {
    return finish(session, nodeId, argName, value, echoed, {
      verdict: 'nearMiss',
      code: 'resemblesObservedValue',
      supportedBy: [],
      matchedOutsideProvenance: [],
      resembles,
      transformDepth: 0,
      detail: `The ${where} carries ${JSON.stringify(value)}, which nothing observed contains, but which is one small edit away from ${resembles.map((r) => JSON.stringify(r)).join(', ')}. A value that resembles a real identifier is more dangerous than one that does not, because it will pass a human skim and it will be accepted by any system that only checks the shape. Confirm the identifier against the observation before acting on it.`,
    });
  }

  if (echoed.length > 0) {
    return finish(session, nodeId, argName, value, echoed, {
      verdict: 'fabricated',
      code: 'onlyInThoughts',
      supportedBy: [],
      matchedOutsideProvenance: [],
      resembles: [],
      transformDepth: 0,
      detail: `The ${where} carries ${JSON.stringify(value)}, which appears nowhere outside the agent and is restated in ${echoed.length} thought node${echoed.length === 1 ? '' : 's'} (${echoed.join(', ')}). Those restatements are the reason a plain search of the context would call this grounded, and they are counted here for the opposite reason: the more often an unsupported value has been repeated, the further it has been laundered into the conversation. Nothing outside the agent has ever said it.`,
    });
  }

  return finish(session, nodeId, argName, value, echoed, {
    verdict: 'fabricated',
    code: 'noSupportAnywhere',
    supportedBy: [],
    matchedOutsideProvenance: [],
    resembles: [],
    transformDepth: 0,
    detail: `The ${where} carries ${JSON.stringify(value)}, and no observation anywhere in the trajectory contains it, no checked transform produces it, and nothing it resembles was observed either. There is no account of where this value came from. Add the observation it came from, or treat the step as invented.`,
  });
}

interface BestDerivation {
  id: string;
  check: DerivationCheck;
}

/**
 * The most informative derivation in provenance that claims this value.
 *
 * Verified wins, then refuted, then unchecked. Refuted outranks unchecked on
 * purpose: "this transform was tested and it is false" tells the caller more
 * than "this other transform could not be tested", and a report that led with
 * the softer answer would bury the harder one.
 */
function bestDerivation(session: Session, closure: Set<string>, value: string): BestDerivation | null {
  let refuted: BestDerivation | null = null;
  let unchecked: BestDerivation | null = null;
  for (const derivation of derivationsIn(session.graph, closure)) {
    if (!derivationYields(derivation, value)) continue;
    const check = checkDerivation(session.check, derivation);
    if (check.status === 'verified') return { id: derivation.id, check };
    if (check.status === 'refuted' && refuted === null) refuted = { id: derivation.id, check };
    if (check.status === 'unchecked' && unchecked === null) unchecked = { id: derivation.id, check };
  }
  return refuted ?? unchecked;
}

function outsideMatches(
  session: Session,
  priorObservations: ObservationNode[],
  closure: Set<string>,
  value: string,
): string[] {
  return priorObservations
    .filter(
      (observation) =>
        !closure.has(observation.id) && indexContains(session.graph.indexOf(observation.id), value),
    )
    .map((observation) => observation.id)
    .sort();
}

function nearMisses(
  session: Session,
  priorObservations: ObservationNode[],
  value: string,
): string[] {
  const limit = session.options.nearMissDistance;
  if (limit <= 0) return [];
  const candidates = new Set<string>();
  for (const observation of priorObservations) {
    for (const token of session.graph.indexOf(observation.id).all) {
      if (!isIdentifierLike(token)) continue;
      candidates.add(token);
      if (candidates.size >= MAX_NEAR_MISS_CANDIDATES) break;
    }
    if (candidates.size >= MAX_NEAR_MISS_CANDIDATES) break;
  }
  return findNearMisses(value, candidates, limit);
}
