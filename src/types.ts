/**
 * trajectory-groundedness: check that every claim an agent makes, and every
 * argument it hands to a tool, traces back to something the agent actually
 * observed.
 *
 * The obvious implementation asks whether the value appears in the context
 * window. That question has the wrong scope. A context window contains the
 * agent's own thoughts, so a fabricated order number that the agent restated
 * three times while reasoning appears three times in context and scores as
 * maximally grounded. Confidence rises with repetition, which is exactly
 * backwards: repetition of an unsupported value is the signature of the
 * failure, not evidence against it.
 *
 * Narrowing the search to observation text is necessary but not sufficient,
 * because grounding is not a property of strings:
 *
 *   A value two transformations away from an observation IS grounded even
 *   though it appears nowhere in the observation text. Sum the quantity
 *   field of two search results and the total is real, but no observation
 *   contains it.
 *
 *   A value that merely RESEMBLES an observation is NOT grounded. The
 *   observation says "ord_88412" and the agent passes "ord_88413" to the
 *   refund tool. A substring search finds no exact hit and reports the
 *   argument ungrounded, which is correct but uninformative. What the
 *   caller needs to know is that a real identifier was almost, but not
 *   quite, reproduced.
 *
 * So this module does not match text against a window. It walks provenance
 * edges through the trajectory graph, resolves what each node's declared
 * sources can actually produce, and checks the transform at every hop.
 * Thoughts are nodes in that graph and they carry no values, which is where
 * the boundary is enforced: one function, one line, no exceptions.
 */

/** Every node kind that can appear in a trajectory. */
export type NodeKind = 'observation' | 'thought' | 'derivation' | 'claim' | 'action';

/**
 * Content that entered the trajectory from outside the agent. This is the
 * only kind of node that carries ground truth.
 *
 * The user's instruction is an observation with `source: 'user'`. Model it
 * that way rather than leaving tool arguments that quote the user unsourced.
 */
export interface ObservationNode {
  kind: 'observation';
  id: string;
  /** Where the bytes came from, for example 'tool:search', 'user', 'file:/etc/hosts'. */
  source: string;
  /** The raw payload as text. Matched token by token, never by naive substring. */
  content: string;
  /**
   * Values the caller already pulled out of the payload. Compared exactly, so
   * they are the precise way to make a field checkable when the raw content is
   * noisy enough that token matching would be ambiguous.
   */
  fields?: Record<string, string>;
  /**
   * Node ids whose text this observation echoes back to the agent. Set this
   * whenever the agent caused the content: a file it wrote and then read, a
   * record it created and then fetched, a document it drafted and then
   * retrieved. The read really happened, so the node is a genuine
   * observation, but for any value that the agent itself put there the round
   * trip carries no information about the world.
   */
  echoOf?: string[];
}

/** Agent reasoning. Carries no values, by construction. */
export interface ThoughtNode {
  kind: 'thought';
  id: string;
  text: string;
}

/**
 * Transformations this module can check. Anything else must be declared
 * `opaque`, which is reported rather than accepted, so that an unverifiable
 * step is visible instead of silently trusted.
 */
export type DerivationOp = 'copy' | 'extract' | 'concat' | 'sum' | 'opaque';

/**
 * A value the agent computed from earlier nodes. `from` is the agent's own
 * account of where the value came from, so it is treated as a claim to be
 * checked, never as an answer.
 */
export interface DerivationNode {
  kind: 'derivation';
  id: string;
  op: DerivationOp;
  /** Node ids this value was computed from. May include thoughts, which contribute nothing. */
  from: string[];
  value: string;
  /** For `concat` only. Defaults to the empty string, which triggers a tiling check. */
  separator?: string;
  /** Free text for humans. Never read during verification. */
  note?: string;
}

/** An assertion the agent makes. Only the values inside it can be checked. */
export interface ClaimNode {
  kind: 'claim';
  id: string;
  text: string;
  /** Node ids the agent says back this claim. */
  support: string[];
  /**
   * The load bearing values in `text`. Omit to have them extracted: quoted
   * strings, and tokens containing a digit, an at sign, or a scheme separator.
   */
  values?: string[];
}

/** One argument of a tool call, with the agent's account of where it came from. */
export interface ActionArg {
  value: string;
  /** Node ids this argument was taken from. Absent means the agent declared nothing. */
  from?: string[];
  /**
   * Set to 'agent' for values the agent legitimately chose itself, such as a
   * page size or a retry count. Reported separately and never counted as
   * grounded, because an escape hatch that disappears from the report is an
   * escape hatch that gets abused.
   */
  origin?: 'agent';
}

/** A tool call. Every argument is checked independently. */
export interface ActionNode {
  kind: 'action';
  id: string;
  tool: string;
  args: Record<string, ActionArg>;
}

export type TrajectoryNode =
  | ObservationNode
  | ThoughtNode
  | DerivationNode
  | ClaimNode
  | ActionNode;

/**
 * The verdict for one checked value.
 *
 * `grounded`      the value appears verbatim in an observation that the
 *                 declared provenance actually reaches.
 * `derived`       no verbatim match, but a fully checked transform chain from
 *                 real observations produces exactly this value.
 * `roundTripped`  the only observation carrying the value is one the agent
 *                 caused, and the agent's own text is where the value came
 *                 from. The read happened, the grounding did not.
 * `misattributed` some observation does contain the value, but not one the
 *                 declared provenance reaches. The trajectory's account of
 *                 where the value came from is wrong, and this module will
 *                 not guess which of the two stories is true.
 * `nearMiss`      the value closely resembles a real observed identifier
 *                 without equalling it.
 * `fabricated`    nothing outside the agent supports the value.
 * `unverifiable`  the check could not be run: an opaque transform, an
 *                 ambiguous input, a claim with no checkable value, or a
 *                 value the caller declared the agent chose.
 */
export type Verdict =
  | 'grounded'
  | 'derived'
  | 'roundTripped'
  | 'misattributed'
  | 'nearMiss'
  | 'fabricated'
  | 'unverifiable';

/** Machine readable reason behind a verdict. `detail` says the same thing in prose. */
export type FindingCode =
  | 'verbatimInProvenance'
  | 'derivedThroughTransforms'
  | 'transformRefuted'
  | 'opaqueTransform'
  | 'ambiguousTransformInput'
  | 'transformDepthExceeded'
  | 'echoedThroughEnvironment'
  | 'matchesUnrelatedObservation'
  | 'resemblesObservedValue'
  | 'onlyInThoughts'
  | 'noSupportAnywhere'
  | 'noCheckableValue'
  | 'declaredAgentChoice';

export interface Finding {
  /** The claim or action node this value belongs to. */
  nodeId: string;
  /** Present when the value is a tool argument. */
  argName?: string;
  value: string;
  verdict: Verdict;
  code: FindingCode;
  /** True when this finding makes the report fail under the active options. */
  failed: boolean;
  /** Observation ids that genuinely support the value. */
  supportedBy: string[];
  /** Observations containing the value that the declared provenance does not reach. */
  matchedOutsideProvenance: string[];
  /** Observed identifiers the value resembles without equalling. */
  resembles: string[];
  /** Number of transform hops between the value and its nearest observation. */
  transformDepth: number;
  /**
   * Thought nodes restating the value. These never contribute support. The
   * count is reported because it measures how far an unsupported value has
   * been laundered into the context, and it can only make a verdict worse.
   */
  echoedInThoughts: string[];
  /** Full sentences: what happened, why it matters, what to do about it. */
  detail: string;
}

export interface TrajectoryReport {
  ok: boolean;
  findings: Finding[];
  /** The subset of `findings` where `failed` is true. */
  failures: Finding[];
  /** Arguments the caller declared the agent chose. Always surfaced, never hidden. */
  agentChosen: Finding[];
  /** For each claim and action, the observation ids its declared provenance reaches. */
  observationRoots: Record<string, string[]>;
  counts: Record<Verdict, number>;
}

export interface VerifyOptions {
  /**
   * Accept derivations declared `opaque`. Off by default: an unchecked
   * transform is the easiest place to launder a fabricated value, so the
   * caller has to say out loud that they are accepting one.
   */
  allowOpaqueOps?: boolean;
  /** Accept arguments marked `origin: 'agent'`. On by default. */
  allowAgentChosen?: boolean;
  /** Accept claims that contain no checkable value. Off by default. */
  allowUnverifiableClaims?: boolean;
  /** Refuse transform chains longer than this. Default 8. */
  maxTransformDepth?: number;
  /**
   * Edit distance at which a value counts as resembling an observed
   * identifier. Default 1. Set to 0 to turn near miss detection off.
   */
  nearMissDistance?: number;
  /** Values shorter than this are not checked. Default 1, which checks everything. */
  minValueLength?: number;
}

export type GroundingErrorCode =
  | 'badNode'
  | 'duplicateId'
  | 'unknownRef'
  | 'forwardRef'
  | 'selfRef'
  | 'badOption';

/** Thrown for structural problems that make the trajectory unreadable. */
export class GroundingError extends Error {
  constructor(
    message: string,
    readonly code: GroundingErrorCode,
  ) {
    super(message);
    this.name = 'GroundingError';
  }
}
