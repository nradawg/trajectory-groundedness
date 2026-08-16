# trajectory-groundedness

Check that every claim an agent makes, and every argument it hands to a tool, traces back to something the agent actually observed.

```ts
import { verifyTrajectory } from 'trajectory-groundedness';

const report = verifyTrajectory([
  { kind: 'observation', id: 'o1', source: 'tool:search', content: '{"item":"widget","qty":3}', fields: { qty: '3' } },
  { kind: 'observation', id: 'o2', source: 'tool:search', content: '{"item":"gizmo","qty":4}', fields: { qty: '4' } },
  { kind: 'thought',     id: 't1', text: 'Three plus four is seven.' },
  { kind: 'derivation',  id: 'd1', op: 'extract', from: ['o1'], value: '3' },
  { kind: 'derivation',  id: 'd2', op: 'extract', from: ['o2'], value: '4' },
  { kind: 'derivation',  id: 'd3', op: 'sum',     from: ['d1', 'd2'], value: '7' },
  { kind: 'claim',       id: 'c1', text: 'The order contains 7 units.', support: ['d3'] },
]);

report.ok;                       // true
report.findings[0].verdict;      // 'derived'
report.findings[0].transformDepth;   // 2
report.findings[0].supportedBy;      // ['o1', 'o2']
```

`report.failures` holds the findings that failed, each with a `detail` string that says what happened, why it matters, and what to do about it.

## Asking whether the value appears in context is one line and wrong

The obvious grounding check searches the context window for the value. The scope is the problem: a context window contains the agent's own reasoning.

```
observation: {"results": []}
thought:     "The order must be ord_77341."
thought:     "Confirming ord_77341 before the refund."
thought:     "ord_77341 it is."
action:      issue_refund(orderId="ord_77341")
```

`ord_77341` occurs three times in the context, so a context search reports the refund argument as grounded, and each restatement makes the value look better supported than the last. Confidence rises with repetition. That is exactly backwards: repeating an unsupported value is the signature of the failure, not evidence against it.

This module reports that argument as `fabricated` with code `onlyInThoughts`, and it still counts the three thoughts. Not as support: as a measure of how far the value has been laundered into the conversation. The number can only make a verdict worse.

The naive check is exported as `appearsAnywhereInContext` so the difference can be measured rather than asserted. It is token aware rather than a plain substring search, so it is the strongest version of the wrong idea, and it still returns `true` here.

## Restricting the search to observations breaks the other half

The obvious fix is to search only observation text. Run it on the code sample at the top of this file and it reports the total as ungrounded, because `7` appears in neither search result. The agent did the arithmetic correctly and got marked down for it.

```ts
appearsAnywhereInContext(steps, '7', 'observations');   // false, and wrong
```

Both scopes are wrong because grounding is not a property of strings. A value two transformations away from an observation is grounded and matches nothing. A value that merely resembles an observation is not grounded and almost matches. No amount of adjusting what text you search fixes either case.

## So walk the edges instead

Every node declares where its value came from, and that declaration is treated as a claim to be checked rather than as an answer. References must point at earlier positions, which makes provenance a directed acyclic graph and makes cycles impossible without a separate check.

Two nodes carry values. Observations carry their payload and their declared fields. Derivations carry what they computed. Thoughts, claims and actions carry nothing, and that is where the boundary lives: `exactValuesOf` and `groundTextOf` in `src/provenance.ts` return an empty result for agent authored nodes, so there is no path in the module where the agent's own text becomes ground. A derivation whose inputs are all thoughts has nothing to work from and is refuted outright, no matter how confidently the number was restated.

Verdicts are assigned by a single precedence order, written out at the top of `src/verify.ts`:

| Verdict | Meaning |
| --- | --- |
| `grounded` | Appears verbatim in an observation the declared provenance reaches. |
| `derived` | No verbatim match, but a fully checked transform chain produces exactly this value. |
| `roundTripped` | The only observation carrying it is one the agent wrote. |
| `misattributed` | Some observation carries it, but not one the citation reaches. |
| `nearMiss` | One small edit away from a real observed identifier. |
| `fabricated` | Nothing outside the agent supports it. |
| `unverifiable` | The check could not be run, and the report says so. |

## The transforms are checked, not trusted

`copy`, `extract`, `concat` and `sum` are verified against their inputs. Anything else has to be declared `opaque`, which is reported rather than accepted, because an unchecked transform is the cheapest place in a trajectory to launder an invented value.

The check is three valued, and the third value matters. "Could not check" and "checked and it is false" are different answers:

- A `sum` whose inputs add to 7 while the node claims 9 is **refuted**. The report says the value was not computed from the inputs the trajectory names.
- A `sum` over an observation containing both `qty 3` and `price 5` is **unchecked**, with code `ambiguousTransformInput`. Picking one of two numbers is a guess, and a guess that happens to make the arithmetic work would report a wrong total as grounded. The message tells the caller to insert an `extract` derivation naming the number they meant.

`concat` catches the specific attack of joining a real prefix to an invented suffix. With a separator it names the missing part; without one it tiles the value from whatever the inputs state, using dynamic programming over positions rather than backtracking over permutations, so a payload with hundreds of tokens stays linear.

`extract` refuses a match that lands halfway through a longer token. Reading `77` out of `1779` is not extraction, it is coincidence, and every text comparison in the module goes through the token matcher in `src/text.ts` for that reason. That matcher also compares numbers by value, so an observation writing `1,234` supports a claim of `1234`, and it declines to do so when the token has a leading zero, because `007` and `7` are the same number and different identifiers.

## Two failures a graph walk alone still misses

**The value the agent wrote and then read back.** The agent writes `ACCT-4412` to a file, reads the file, and cites the read. The read really happened, so the node is a genuine observation, and a provenance walk that stops at "does this trace to an observation" says yes. Mark the observation with `echoOf: ['a1']` and the value is reported as `roundTripped` instead: for anything the agent itself put there, a trip through the environment is not evidence about the world. Values that the agent derived from a real observation before writing them out are unaffected, because `derived` is settled before the round trip check runs.

**The value that almost matches.** The observation says `ord_88412` and the argument says `ord_88413`. Exact matching correctly finds no support, and then reports it the same way it reports a value with no relationship to anything, which loses the part a reviewer needs. Near miss detection runs over observed identifiers only (four characters or longer, containing a digit) so ordinary English words are left alone, and it catches transpositions explicitly, since Levenshtein rates a swapped pair of digits as two edits and a swapped pair of digits is the single most common way a real identifier turns into a fake one.

## It refuses instead of guessing

A citation that does not resolve, a reference pointing forward in time, two nodes sharing an id, an unsupported op: all of these throw `GroundingError` rather than producing a report. A trajectory whose edges do not resolve cannot be scored, and returning a page of `fabricated` verdicts would hide a data problem behind a grounding answer.

Inside a report, three things are refused rather than passed:

- A claim containing no identifier, number, quoted string or address gets `noCheckableValue`. Counting it as passing would be the same false confidence in a quieter shape. Name the load bearing values in the claim's `values` field, or pass `allowUnverifiableClaims`.
- A value that matches an observation the citation does not reach gets `misattributed`. Either the citation is wrong or the value was arrived at some other way and collides with something real, and the module will not pick.
- An argument with no `from` at all is not free to match whatever it likes. Absent provenance is not a licence to search.

Arguments the agent legitimately chose itself, such as a page size, are declared with `origin: 'agent'`. They are accepted by default, because forcing callers to invent provenance for a constant teaches the encoding to lie, and they are always listed in `report.agentChosen`, because an escape hatch that disappears from the report is an escape hatch that gets used for identifiers.

## Known limitations

**Provenance is declared, not inferred.** This module checks whether the trajectory's own account of where a value came from holds up. It cannot tell you about a value whose provenance was never recorded, and the quality of the answer is bounded by the quality of the encoding. Building the nodes is the caller's job and it is the part that takes work.

**Propositions are not checked, only the values inside them.** A claim reading "the refund was denied because the order shipped" is scored on its identifiers and numbers. Whether the causal statement follows from the observations is an entailment question this module does not touch.

**`opaque` covers a lot.** Anything that is not a copy, an extraction, a concatenation or a sum has to be declared opaque, which means the report can only say the inputs were real. Averages, differences, date arithmetic and JSON reshaping all land here today.

**Token splitting is deliberately generous, and that costs precision.** Two passes run over every observation so that both `https://example.com/a` and a value buried in JSON survive as whole tokens. The cost is fragments: a payload containing `1,234` yields the tokens `1,234`, `1` and `234`, so a claim of `234` against that payload matches. Use `fields` when a value needs to be compared exactly.

**Near miss detection has a floor.** Identifiers shorter than four characters, or containing no digit, are not compared, so `ord_a` against `ord_b` reads as `fabricated` rather than `nearMiss`. Raising the sensitivity instead would flag every English plural.

**`roundTripped` depends on `echoOf` being set.** The module cannot work out on its own that a file the agent read is a file the agent wrote. If the caller does not mark the edge, the round trip is scored as an ordinary observation.

## Test

```bash
npm install
npm test   # 85 tests: laundering through thoughts, transform chains, misattribution, round trips, near misses, malformed input
```

## License

MIT
