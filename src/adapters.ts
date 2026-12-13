/**
 * Adapters from the transcripts people already have to the nodes this module
 * checks.
 *
 * A chat transcript records what was said and which tools were called. It does
 * not record where any argument came from, so an adapter has to state a
 * provenance for every value, and the only statement it can make without
 * guessing is the widest honest one: an argument may have come from anything
 * that entered the conversation from outside before the call was made. That is
 * what these adapters declare, and three things still follow from it that a
 * search over the context window gets wrong:
 *
 *   Assistant text and thinking become thoughts, so an identifier the model
 *   restated while reasoning is never its own evidence.
 *
 *   Every tool result is marked as an echo of the call that produced it, so an
 *   invented identifier does not become real because the tool repeated it in a
 *   "not found" message.
 *
 *   An argument one edit away from an observed identifier is reported as a
 *   near miss, naming the identifier it resembles.
 *
 * What does not follow is `derived`. A transcript carries no derivation edges,
 * so a total the model computed correctly appears in no observation and is
 * reported as unsupported. Add derivation nodes by hand for those values, or
 * declare the argument with `classifyArg`.
 */

import { GroundingError, type ActionArg, type TrajectoryNode } from './types.js';
import { extractValues } from './text.js';

/** How one tool argument should be handled. */
export type ArgHandling = 'trace' | 'agent' | 'skip';

export interface AdapterOptions {
  /**
   * Which assistant text is checked as a claim. `final` checks the text after
   * the last tool call or tool result, `all` checks every assistant text
   * block, `none` checks tool arguments only. Text that is not checked is
   * still recorded as a thought. Default `final`.
   */
  claims?: 'final' | 'all' | 'none';
  /**
   * Decide how one argument is handled. Return `trace` to check the whole
   * value, `agent` to declare it as chosen by the agent, `skip` to leave it
   * out, or nothing to keep the default. `path` is the position of the value
   * inside the tool input, for example `filters.ids[0]`.
   */
  classifyArg?: (arg: { tool: string; path: string; value: string }) => ArgHandling | undefined;
  /**
   * Mark each tool result as an echo of the call that produced it, so a value
   * the agent passed in and got back is not counted as observed. On by
   * default. Turn it off when tools legitimately confirm values the agent
   * proposed, such as a booking tool returning the slot it was asked for.
   */
  echoToolResults?: boolean;
  /** A system prompt held outside the message list, as in the Anthropic API. */
  system?: unknown;
}

type Loose = Record<string, unknown>;

function isObject(value: unknown): value is Loose {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function bad(message: string): never {
  throw new GroundingError(message, 'badNode');
}

function isCheckable(token: string): boolean {
  return /\d/.test(token) || token.includes('@') || token.includes('://');
}

interface Leaf {
  path: string;
  value: string;
  numeric: boolean;
}

/** Every string and number inside a tool input, with the path that reaches it. */
function flatten(value: unknown, path: string, out: Leaf[]): void {
  if (typeof value === 'string') {
    if (value.trim().length > 0) out.push({ path: path || 'input', value, numeric: false });
  } else if (typeof value === 'number' && Number.isFinite(value)) {
    out.push({ path: path || 'input', value: String(value), numeric: true });
  } else if (Array.isArray(value)) {
    value.forEach((item, index) => flatten(item, `${path}[${index}]`, out));
  } else if (isObject(value)) {
    for (const [key, item] of Object.entries(value)) {
      flatten(item, path.length === 0 ? key : `${path}.${key}`, out);
    }
  }
  // Booleans and nulls carry nothing that could be traced to an observation.
}

/** Tool result or message content of any documented shape, as plain text. */
function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (content === undefined || content === null) return '';
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const part of content) {
      if (typeof part === 'string') parts.push(part);
      else if (isObject(part) && typeof part.text === 'string') parts.push(part.text);
      else if (isObject(part) && (part.type === 'image' || part.type === 'image_url')) continue;
      else parts.push(JSON.stringify(part));
    }
    return parts.join('\n');
  }
  return JSON.stringify(content);
}

class Builder {
  readonly nodes: TrajectoryNode[] = [];
  private readonly observed: string[] = [];
  private readonly calls = new Map<string, { id: string; tool: string }>();
  private readonly spoken: number[] = [];
  private lastExternal = -1;

  constructor(private readonly options: AdapterOptions) {}

  observe(id: string, source: string, content: string, echoOf?: string): void {
    if (content.trim().length === 0 && echoOf === undefined) return;
    this.nodes.push(
      echoOf === undefined
        ? { kind: 'observation', id, source, content }
        : { kind: 'observation', id, source, content, echoOf: [echoOf] },
    );
    this.observed.push(id);
    this.lastExternal = this.nodes.length - 1;
  }

  think(id: string, text: string): void {
    if (text.trim().length > 0) this.nodes.push({ kind: 'thought', id, text });
  }

  /** Assistant text. Recorded as a thought until `finish` decides which ones are claims. */
  say(id: string, text: string): void {
    if (text.trim().length === 0) return;
    this.spoken.push(this.nodes.length);
    // `support` is filled now, while "everything observed so far" is still known.
    this.nodes.push({ kind: 'claim', id, text, support: [...this.observed] });
  }

  act(id: string, callId: unknown, tool: unknown, input: unknown): void {
    const name = typeof tool === 'string' && tool.length > 0 ? tool : 'unknown';
    const leaves: Leaf[] = [];
    flatten(input, '', leaves);
    const args: Record<string, ActionArg> = {};
    const from = [...this.observed];
    for (const leaf of leaves) {
      const choice = this.options.classifyArg?.({ tool: name, path: leaf.path, value: leaf.value });
      if (choice === 'skip') continue;
      if (choice === 'agent') {
        args[leaf.path] = { value: leaf.value, origin: 'agent' };
        continue;
      }
      const single = !/\s/.test(leaf.value.trim());
      if (choice === 'trace' || leaf.numeric || (single && isCheckable(leaf.value))) {
        args[leaf.path] = { value: leaf.value, from };
        continue;
      }
      // Prose is the agent's own wording, so only the checkable values inside
      // it are traced. Prose with none is declared, and so stays in the report.
      const inside = single ? [] : extractValues(leaf.value).filter(isCheckable);
      if (inside.length === 0) {
        args[leaf.path] = { value: leaf.value, origin: 'agent' };
        continue;
      }
      inside.forEach((value, index) => {
        args[`${leaf.path}#${index + 1}`] = { value, from };
      });
    }
    this.nodes.push({ kind: 'action', id, tool: name, args });
    if (typeof callId === 'string' && callId.length > 0) this.calls.set(callId, { id, tool: name });
    this.lastExternal = this.nodes.length - 1;
  }

  result(id: string, callId: unknown, content: unknown, fallbackTool?: unknown): void {
    const call = typeof callId === 'string' ? this.calls.get(callId) : undefined;
    const tool = call?.tool ?? (typeof fallbackTool === 'string' ? fallbackTool : 'unknown');
    const echo = call !== undefined && this.options.echoToolResults !== false ? call.id : undefined;
    this.observe(id, `tool:${tool}`, textOf(content), echo);
  }

  finish(): TrajectoryNode[] {
    const mode = this.options.claims ?? 'final';
    if (mode !== 'final' && mode !== 'all' && mode !== 'none') {
      throw new GroundingError(
        `The option claims was set to ${JSON.stringify(mode)}, which is not one of final, all or none. This option decides which assistant text is checked, so a value that cannot be applied has to be reported instead of quietly replaced by the default. Pass one of the three, or leave the option unset.`,
        'badOption',
      );
    }
    for (const index of this.spoken) {
      const node = this.nodes[index];
      if (node === undefined || node.kind !== 'claim') continue;
      const checked = mode === 'all' || (mode === 'final' && index > this.lastExternal);
      // Text with nothing checkable in it would only add a noCheckableValue
      // failure for every "Done.", so it stays a thought.
      if (!checked || extractValues(node.text).length === 0) {
        this.nodes[index] = { kind: 'thought', id: node.id, text: node.text };
      }
    }
    return this.nodes;
  }
}

function messagesOf(input: unknown, options: AdapterOptions, api: string): { messages: Loose[]; system: unknown } {
  const list = isObject(input) ? input.messages ?? input.input : input;
  const system = options.system ?? (isObject(input) ? input.system ?? input.instructions : undefined);
  if (!Array.isArray(list)) {
    bad(
      `The ${api} transcript must be an array of messages, or a request body holding one. The order of the messages is what decides which observations an argument could have drawn on, so nothing can be checked without it. Pass the messages array, oldest first.`,
    );
  }
  list.forEach((message, index) => {
    if (!isObject(message)) {
      bad(
        `The ${api} transcript entry at position ${index} is not an object. An unreadable message could be a tool result carrying real ground truth, and dropping it would mark honest values as fabricated. Remove it or replace it with a message object.`,
      );
    }
  });
  return { messages: list as Loose[], system };
}

/**
 * Convert an Anthropic Messages API transcript into trajectory nodes.
 *
 * Accepts the `messages` array or a whole request body with `system`. User
 * text, the system prompt and every tool result become observations. `tool_use`
 * blocks, including server and MCP tool calls, become actions. Thinking and
 * assistant text become thoughts, except the text chosen by `options.claims`.
 * Node ids name the message and block they came from, such as `call:m3.1`.
 */
export function fromAnthropicMessages(input: unknown, options: AdapterOptions = {}): TrajectoryNode[] {
  const { messages, system } = messagesOf(input, options, 'Anthropic');
  const builder = new Builder(options);
  builder.observe('system', 'system', textOf(system));

  messages.forEach((message, m) => {
    const assistant = message.role === 'assistant';
    const blocks: unknown[] = Array.isArray(message.content)
      ? message.content
      : [{ type: 'text', text: textOf(message.content) }];
    blocks.forEach((block, b) => {
      const at = `m${m}.${b}`;
      if (!isObject(block)) return;
      const type = typeof block.type === 'string' ? block.type : '';
      if (type === 'text') {
        if (assistant) builder.say(`text:${at}`, textOf(block.text));
        else builder.observe(`${String(message.role)}:${at}`, String(message.role), textOf(block.text));
      } else if (type === 'thinking') {
        builder.think(`thinking:${at}`, textOf(block.thinking));
      } else if (type.endsWith('tool_use')) {
        builder.act(`call:${at}`, block.id, block.name, block.input);
      } else if (type.endsWith('tool_result')) {
        builder.result(`result:${at}`, block.tool_use_id, block.content);
      } else if (!assistant && type !== 'image') {
        // Documents and other attachments arrived from outside the agent.
        builder.observe(`${String(message.role)}:${at}`, String(message.role), JSON.stringify(block));
      }
    });
  });
  return builder.finish();
}

function parseArguments(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw;
  try {
    return JSON.parse(raw);
  } catch {
    // Arguments that are not JSON are still what the tool received.
    return { arguments: raw };
  }
}

/**
 * Convert an OpenAI transcript into trajectory nodes.
 *
 * Accepts Chat Completions messages (`tool_calls` on assistant messages,
 * `role: 'tool'` results) and Responses API items (`function_call`,
 * `function_call_output`), or a request body holding either. System, developer
 * and user messages and every tool result become observations.
 */
export function fromOpenAIMessages(input: unknown, options: AdapterOptions = {}): TrajectoryNode[] {
  const { messages, system } = messagesOf(input, options, 'OpenAI');
  const builder = new Builder(options);
  builder.observe('system', 'system', textOf(system));

  messages.forEach((message, m) => {
    const at = `m${m}`;
    if (message.type === 'function_call') {
      builder.act(`call:${at}`, message.call_id, message.name, parseArguments(message.arguments));
      return;
    }
    if (message.type === 'function_call_output') {
      builder.result(`result:${at}`, message.call_id, message.output);
      return;
    }
    const role = message.role;
    if (role === 'assistant') {
      builder.say(`text:${at}`, textOf(message.content));
      const calls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
      calls.forEach((call: unknown, c) => {
        if (!isObject(call)) return;
        const fn = isObject(call.function) ? call.function : call;
        builder.act(`call:${at}.${c}`, call.id, fn.name, parseArguments(fn.arguments));
      });
    } else if (role === 'tool' || role === 'function') {
      builder.result(`result:${at}`, message.tool_call_id, message.content, message.name);
    } else if (typeof role === 'string') {
      const source = role === 'developer' ? 'system' : role;
      builder.observe(`${source}:${at}`, source, textOf(message.content));
    }
  });
  return builder.finish();
}

/**
 * Whether a transcript uses OpenAI conventions. Plain text conversations read
 * the same either way, so only the tool calling shapes are consulted.
 */
export function looksLikeOpenAI(input: unknown): boolean {
  const list = isObject(input) ? input.messages ?? input.input : input;
  if (!Array.isArray(list)) return false;
  return list.some(
    (message) =>
      isObject(message) &&
      (message.role === 'tool' ||
        message.role === 'function' ||
        message.role === 'developer' ||
        Array.isArray(message.tool_calls) ||
        message.type === 'function_call' ||
        message.type === 'function_call_output'),
  );
}
