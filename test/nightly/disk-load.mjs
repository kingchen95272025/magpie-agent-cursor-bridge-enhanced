// Fixed disk load used by the disk-baseline scenario and the long soak script
// (issue #62 batch 4, E1/E2): small turns, repeated large replies, a context
// compaction trigger and an engine restart, all over the real engine + mock
// gateway. Each turn pushes its scripted reply right before running so the
// same generator works for a single round and for multi-hour loops.

import {textReply} from '../harness/mock-gateway.mjs';
import {runText} from './scenarios/helpers.mjs';

export const LARGE_TEXT_SIZE = 128 * 1024;
const CONTEXT_WINDOW = 20000;

export function largeText(label) {
  return `${label}:` + 'L'.repeat(LARGE_TEXT_SIZE);
}

export function createRoundScript(round) {
  return [
    {name: `r${round}-small-1`, kind: 'small'},
    {name: `r${round}-small-2`, kind: 'small'},
    {name: `r${round}-large-1`, kind: 'large'},
    {name: `r${round}-small-3`, kind: 'small', restart: true},
    {name: `r${round}-anchor`, kind: 'anchor'},
    {name: `r${round}-compact`, kind: 'compaction'},
    {name: `r${round}-large-2`, kind: 'large'},
    {name: `r${round}-small-4`, kind: 'small'}
  ];
}

export async function runTurn(real, gateway, {round, step, index}) {
  const conversationId = 'disk-load-conv';
  const runId = `${step.name}-${index}`;
  let text = `message ${step.name}`;
  if (step.kind === 'large') {
    gateway.pushResponse(textReply(largeText(step.name)));
  } else if (step.kind === 'anchor') {
    // Provider usage above the declared 20K window; the next turn compacts.
    gateway.pushResponse(textReply('anchor answer', {
      usage: {input_tokens: 50000, output_tokens: 20, total_tokens: 50020}
    }));
  } else if (step.kind === 'compaction') {
    gateway.pushResponse(textReply('durable summary for disk load'));
    gateway.pushResponse(textReply('continued after compaction'));
  } else {
    gateway.pushResponse(textReply(`answer ${step.name} ${'s'.repeat(1024)}`));
  }
  if (step.restart) {
    await real.restart('SIGTERM');
  }
  const outcome = await runText(real, {
    runId,
    conversationId,
    messageId: `${step.name}-user-${index}`,
    text,
    timeoutMs: 30000
  });
  if (outcome.errorCode) {
    throw new Error(`disk load turn ${step.name} failed: ${outcome.errorCode} ${JSON.stringify(outcome.terminal)}`);
  }
  return outcome;
}

export async function runRound(real, gateway, {round = 1, startIndex = 0} = {}) {
  const started = Date.now();
  let index = startIndex;
  for (const step of createRoundScript(round)) {
    await runTurn(real, gateway, {round, step, index});
    index += 1;
  }
  return {round, turns: index - startIndex, durationMs: Date.now() - started};
}

export const DISK_LOAD_CONTEXT_WINDOW = CONTEXT_WINDOW;
