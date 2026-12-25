import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import zlib from 'node:zlib';

// Minimal Cursor Connect/protobuf client for driving the real engine binary
// over HTTP (issue #62 batch 3). It encodes only the wire fields needed for a
// text user message Run plus KV acknowledgements, cancellation and the
// Connect frame envelope, and decodes the server messages the nightly
// scenarios assert on (text deltas, turn end, appended messages, summaries,
// KV blob requests and the end-stream terminal frame).

export const COMPRESSED_FLAG = 0x01;
export const END_STREAM_FLAG = 0x02;

// ---- protobuf primitives -------------------------------------------------

export function encodeVarint(value) {
  let remaining = BigInt(value);
  if (remaining < 0n) throw new Error('negative varints are not supported');
  const bytes = [];
  do {
    let byte = Number(remaining & 0x7fn);
    remaining >>= 7n;
    if (remaining > 0n) byte |= 0x80;
    bytes.push(byte);
  } while (remaining > 0n);
  return Buffer.from(bytes);
}

function tag(field, wire) {
  return encodeVarint((field << 3) | wire);
}

function fieldVarint(field, value) {
  return Buffer.concat([tag(field, 0), encodeVarint(value)]);
}

function fieldBytes(field, value) {
  const buffer = Buffer.isBuffer(value) ? value : Buffer.from(value);
  return Buffer.concat([tag(field, 2), encodeVarint(buffer.length), buffer]);
}

function fieldString(field, value) {
  return fieldBytes(field, Buffer.from(String(value), 'utf8'));
}

export function parseFields(buffer) {
  const fields = [];
  let offset = 0;
  while (offset < buffer.length) {
    const [rawTag, afterTag] = readVarint(buffer, offset);
    offset = afterTag;
    const field = Number(rawTag >> 3n);
    const wire = Number(rawTag & 7n);
    if (wire === 0) {
      const [value, after] = readVarint(buffer, offset);
      fields.push({field, wire, value});
      offset = after;
    } else if (wire === 1) {
      fields.push({field, wire, value: buffer.subarray(offset, offset + 8)});
      offset += 8;
    } else if (wire === 2) {
      const [length, after] = readVarint(buffer, offset);
      const end = after + Number(length);
      fields.push({field, wire, value: buffer.subarray(after, end)});
      offset = end;
    } else if (wire === 5) {
      fields.push({field, wire, value: buffer.subarray(offset, offset + 4)});
      offset += 4;
    } else {
      throw new Error(`unsupported protobuf wire type ${wire}`);
    }
  }
  return fields;
}

function readVarint(buffer, offset) {
  let result = 0n;
  let shift = 0n;
  let position = offset;
  while (position < buffer.length) {
    const byte = buffer[position];
    position += 1;
    result |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return [result, position];
    shift += 7n;
  }
  throw new Error('truncated varint');
}

function bytesField(fields, field) {
  return fields.find((entry) => entry.field === field && entry.wire === 2)?.value ?? null;
}

function varintField(fields, field) {
  return fields.find((entry) => entry.field === field && entry.wire === 0)?.value ?? null;
}

// ---- message encoders ----------------------------------------------------

export function encodeUserMessage({text, messageId, mode = 1}) {
  // UserMessage: text = 1, message_id = 2, mode = 4 (AGENT_MODE_AGENT = 1)
  return Buffer.concat([fieldString(1, text), fieldString(2, messageId), fieldVarint(4, mode)]);
}

export function encodeUserMessageAction({text, messageId}) {
  // UserMessageAction: user_message = 1, request_context = 2 (empty default)
  return Buffer.concat([
    fieldBytes(1, encodeUserMessage({text, messageId})),
    fieldBytes(2, Buffer.alloc(0)),
  ]);
}

export function encodeRequestedModel({modelId}) {
  // RequestedModel: model_id = 1
  return fieldString(1, modelId);
}

export function encodeRunRequest({conversationId, runId, messageId, text, modelId}) {
  // AgentRunRequest: action = 2, conversation_id = 5, requested_model = 9, run_id = 25
  const action = fieldBytes(1, encodeUserMessageAction({text, messageId}));
  return Buffer.concat([
    fieldBytes(2, action),
    fieldString(5, conversationId),
    fieldBytes(9, encodeRequestedModel({modelId})),
    fieldString(25, runId),
  ]);
}

export function encodeClientRunMessage(options) {
  // AgentClientMessage: run_request = 1
  return fieldBytes(1, encodeRunRequest(options));
}

export function encodeClientCancelMessage() {
  // ConversationAction: cancel_action = 3 (CancelAction {})
  return fieldBytes(4, fieldBytes(3, Buffer.alloc(0)));
}

export function encodeKvSetBlobAck(id) {
  // KvClientMessage: id = 1, set_blob_result = 3 (SetBlobResult {})
  return fieldBytes(3, Buffer.concat([fieldVarint(1, id), fieldBytes(3, Buffer.alloc(0))]));
}

export function encodeKvGetBlobMiss(id) {
  // KvClientMessage: id = 1, get_blob_result = 2 (GetBlobResult {} = no data)
  return fieldBytes(3, Buffer.concat([fieldVarint(1, id), fieldBytes(2, Buffer.alloc(0))]));
}

export function encodeBidiRequestId(requestId) {
  return fieldString(1, requestId);
}

export function encodeBidiAppendRequest({requestId, appendSeqno, dataBinary}) {
  // BidiAppendRequest: data = 1, request_id = 2, append_seqno = 3, data_binary = 4
  return Buffer.concat([
    fieldBytes(2, encodeBidiRequestId(requestId)),
    fieldVarint(3, appendSeqno),
    fieldBytes(4, dataBinary),
  ]);
}

export function connectEnvelope(payload, flags = 0) {
  const header = Buffer.alloc(5);
  header[0] = flags;
  header.writeUInt32BE(payload.length, 1);
  return Buffer.concat([header, payload]);
}

// ---- message decoders ----------------------------------------------------

export function decodeServerMessage(payload) {
  const top = parseFields(payload);
  for (const entry of top) {
    if (entry.field === 1 && entry.wire === 2) {
      // InteractionUpdate
      const update = parseFields(entry.value);
      for (const item of update) {
        if (item.field === 1 && item.wire === 2) {
          const delta = parseFields(item.value);
          return {type: 'text', text: bytesField(delta, 1)?.toString('utf8') ?? ''};
        }
        if (item.field === 14) return {type: 'turn_ended'};
        if (item.field === 6 && item.wire === 2) {
          const userBytes = bytesField(parseFields(item.value), 1);
          if (userBytes) {
            const user = parseFields(userBytes);
            return {
              type: 'user_appended',
              messageId: bytesField(user, 2)?.toString('utf8') ?? '',
              text: bytesField(user, 1)?.toString('utf8') ?? ''
            };
          }
        }
        if (item.field === 9 && item.wire === 2) {
          return {type: 'summary', summary: bytesField(parseFields(item.value), 1)?.toString('utf8') ?? ''};
        }
        if (item.field === 10) return {type: 'summary_started'};
        if (item.field === 11) return {type: 'summary_completed'};
      }
      return {type: 'interaction_update'};
    }
    if (entry.field === 4 && entry.wire === 2) {
      // KvServerMessage
      const kv = parseFields(entry.value);
      const id = Number(varintField(kv, 1) ?? 0n);
      const set = kv.some((item) => item.field === 3 && item.wire === 2);
      const get = kv.some((item) => item.field === 2 && item.wire === 2);
      return {type: 'kv', id, kind: set ? 'set' : (get ? 'get' : 'unknown')};
    }
    if (entry.field === 2 && entry.wire === 2) return {type: 'exec'};
    if (entry.field === 3 && entry.wire === 2) return {type: 'checkpoint'};
  }
  return {type: 'unknown'};
}

// ---- HTTP helpers --------------------------------------------------------

function sendRequest(url, {method = 'POST', headers = {}, body} = {}) {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const transport = target.protocol === 'https:' ? https : http;
    const requestHeaders = {...headers};
    if (body !== undefined) requestHeaders['content-length'] = Buffer.byteLength(body);
    const req = transport.request(
      target,
      {method, headers: requestHeaders},
      (res) => resolve({req, res})
    );
    req.on('error', reject);
    req.end(body);
  });
}

async function readBody(res) {
  const chunks = [];
  for await (const chunk of res) chunks.push(chunk);
  return Buffer.concat(chunks);
}

/**
 * Computes the engine's `model_hash` for a default OpenAI Responses model
 * configured from a loopback gateway (same formula as
 * `model/configuration.rs::model_hash`: sha256(request_url, model_id, api_key,
 * openai_endpoint) joined by newlines, first 8 bytes hex).
 */
export function modelHash({gateway, modelId, apiKey}) {
  const base = String(gateway).replace(/\/+$/, '');
  const url = new URL(base);
  const basePath = url.pathname.replace(/\/+$/, '');
  const suffix = /\/v\d+$/.test(basePath) ? '/responses' : '/v1/responses';
  const requestUrl = `${url.origin}${basePath}${suffix}`;
  return crypto
    .createHash('sha256')
    .update(`${requestUrl}\n${modelId}\n${apiKey}\n/v1/responses`)
    .digest('hex')
    .slice(0, 16);
}

/**
 * Starts one text Run against the engine backend (`ready` event `backend`).
 * Resolves after the terminal end-stream frame with the accumulated text,
 * parsed terminal error, HTTP version and a few event counters.
 */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function startRun({
  backend,
  modelId,
  conversationId,
  runId,
  messageId,
  text,
  timeoutMs = 60000,
  reconnectAfterMs = 0,
  reconnectDelayMs = 100,
  dropAfterMs = 0,
  cancelAfterMs = 0
}) {
  const appendUrl = new URL('/aiserver.v1.BidiService/BidiAppend', backend).toString();
  const runUrl = new URL('/agent.v1.AgentService/RunSSE', backend).toString();
  const protoHeaders = {'content-type': 'application/proto'};

  const clientMessage = encodeClientRunMessage({
    conversationId,
    runId,
    messageId,
    text,
    modelId
  });
  const first = await sendRequest(appendUrl, {
    headers: protoHeaders,
    body: connectEnvelope(
      encodeBidiAppendRequest({requestId: runId, appendSeqno: 0, dataBinary: clientMessage})
    )
  });
  if (first.res.statusCode !== 200) {
    const body = await readBody(first.res);
    throw new Error(`BidiAppend failed: HTTP ${first.res.statusCode} ${body.toString('utf8')}`);
  }
  await readBody(first.res);

  const openRunStream = async () => {
    const {res} = await sendRequest(runUrl, {
      headers: protoHeaders,
      body: connectEnvelope(encodeBidiRequestId(runId))
    });
    if (res.statusCode !== 200) {
      const body = await readBody(res);
      throw new Error(`RunSSE failed: HTTP ${res.statusCode} ${body.toString('utf8')}`);
    }
    return res;
  };

  let res = await openRunStream();
  const outcome = {
    httpVersion: res.httpVersion,
    status: res.statusCode,
    headers: res.headers,
    text: '',
    terminal: null,
    error: null,
    errorCode: null,
    turnEnded: false,
    appended: [],
    summary: '',
    summaryStarted: 0,
    summaryCompleted: 0,
    sawExec: false,
    kvMessages: 0,
    frames: 0,
    reconnects: 0,
    dropped: false,
    cancelSentAt: 0,
    endedAt: 0,
    cancelError: null
  };
  let compression = String(res.headers['connect-content-encoding'] || 'gzip').toLowerCase();
  let buffer = Buffer.alloc(0);
  let seqno = 1;
  let ended = false;

  const appendMessage = async (message) => {
    const response = await sendRequest(appendUrl, {
      headers: protoHeaders,
      body: connectEnvelope(
        encodeBidiAppendRequest({requestId: runId, appendSeqno: seqno, dataBinary: message})
      )
    });
    seqno += 1;
    if (response.res.statusCode !== 200) {
      const body = await readBody(response.res);
      throw new Error(`BidiAppend ack failed: HTTP ${response.res.statusCode} ${body.toString('utf8')}`);
    }
    await readBody(response.res);
  };

  const takeFrame = () => {
    if (buffer.length < 5) return null;
    const flags = buffer[0];
    const length = buffer.readUInt32BE(1);
    if (buffer.length < 5 + length) return null;
    let payload = buffer.subarray(5, 5 + length);
    buffer = buffer.subarray(5 + length);
    if (flags & COMPRESSED_FLAG) {
      if (compression === 'identity' || compression === '') payload = Buffer.from(payload);
      else payload = zlib.gunzipSync(payload);
    }
    return {flags, payload};
  };

  const handleFrames = async () => {
    let frame;
    while ((frame = takeFrame())) {
      outcome.frames += 1;
      if (frame.flags & END_STREAM_FLAG) {
        const payloadText = frame.payload.toString('utf8');
        try {
          outcome.terminal = payloadText ? JSON.parse(payloadText) : {};
        } catch {
          outcome.terminal = {raw: payloadText};
        }
        outcome.error = outcome.terminal?.error ?? null;
        outcome.errorCode = outcome.error?.code ?? null;
        outcome.endedAt = Date.now();
        ended = true;
        return;
      }
      const message = decodeServerMessage(frame.payload);
      if (message.type === 'text') {
        outcome.text += message.text;
      } else if (message.type === 'turn_ended') {
        outcome.turnEnded = true;
      } else if (message.type === 'user_appended') {
        outcome.appended.push(message.messageId);
      } else if (message.type === 'summary') {
        outcome.summary += message.summary;
      } else if (message.type === 'summary_started') {
        outcome.summaryStarted += 1;
      } else if (message.type === 'summary_completed') {
        outcome.summaryCompleted += 1;
      } else if (message.type === 'kv') {
        outcome.kvMessages += 1;
        if (message.kind === 'set') await appendMessage(encodeKvSetBlobAck(message.id));
        else if (message.kind === 'get') await appendMessage(encodeKvGetBlobMiss(message.id));
      } else if (message.type === 'exec') {
        outcome.sawExec = true;
      }
    }
  };

  const readStream = async (stream, {stopAfterMs = 0, reconnecting = false} = {}) => {
    buffer = Buffer.alloc(0);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      stream.destroy(new Error(`RunSSE timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    const stopTimer = stopAfterMs
      ? setTimeout(() => {
          stream.destroy();
        }, stopAfterMs)
      : null;
    try {
      for await (const chunk of stream) {
        buffer = Buffer.concat([buffer, chunk]);
        await handleFrames();
        if (ended) break;
      }
    } catch (error) {
      if (timedOut || !(reconnecting && stopAfterMs)) throw error;
    } finally {
      clearTimeout(timer);
      if (stopTimer) clearTimeout(stopTimer);
    }
  };

  let cancelTimer = null;
  if (cancelAfterMs > 0) {
    cancelTimer = setTimeout(async () => {
      outcome.cancelSentAt = Date.now();
      try {
        await appendMessage(encodeClientCancelMessage());
      } catch (error) {
        outcome.cancelError = String(error?.message || error);
      }
    }, cancelAfterMs);
  }
  try {
    const initialStop = reconnectAfterMs || dropAfterMs;
    await readStream(res, {stopAfterMs: initialStop, reconnecting: initialStop > 0});
  } finally {
    if (cancelTimer) clearTimeout(cancelTimer);
  }
  if (dropAfterMs > 0 && !ended) {
    outcome.dropped = true;
    return outcome;
  }
  if (reconnectAfterMs > 0 && !ended) {
    // Simulates a client reconnect (for example after an SSH tunnel drop):
    // drop the stream and subscribe to the same run id again. The engine
    // replays the run output from the beginning and keeps the single provider
    // call running in the background.
    outcome.reconnects += 1;
    await sleep(reconnectDelayMs);
    res = await openRunStream();
    compression = String(res.headers['connect-content-encoding'] || 'gzip').toLowerCase();
    outcome.httpVersion = res.httpVersion;
    outcome.text = '';
    outcome.appended = [];
    outcome.summary = '';
    outcome.summaryStarted = 0;
    outcome.summaryCompleted = 0;
    outcome.kvMessages = 0;
    outcome.turnEnded = false;
    await readStream(res);
  }
  if (!ended) {
    throw new Error(`RunSSE closed without an end-stream frame (text=${JSON.stringify(outcome.text)})`);
  }
  return outcome;
}

/** Sends a cancel action to an existing run request id. */
export async function cancelRun({backend, runId, seqno = 1}) {
  const response = await sendRequest(new URL('/aiserver.v1.BidiService/BidiAppend', backend).toString(), {
    headers: {'content-type': 'application/proto'},
    body: connectEnvelope(
      encodeBidiAppendRequest({
        requestId: runId,
        appendSeqno: seqno,
        dataBinary: encodeClientCancelMessage()
      })
    )
  });
  const body = await readBody(response.res);
  if (response.res.statusCode !== 200) {
    throw new Error(`cancel append failed: HTTP ${response.res.statusCode} ${body.toString('utf8')}`);
  }
}

/**
 * Plain HTTP request used by the three-way comparison and by probes; returns
 * status, HTTP version, headers and body text.
 */
export async function httpRequest(url, {method = 'GET', headers = {}, body} = {}) {
  const started = Date.now();
  const response = await sendRequest(url, {method, headers, body});
  const buffer = await readBody(response.res);
  return {
    status: response.res.statusCode,
    httpVersion: response.res.httpVersion,
    headers: response.res.headers,
    body: buffer.toString('utf8'),
    durationMs: Date.now() - started
  };
}
