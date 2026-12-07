/**
 * Minimal protobuf codec for Feishu's long-connection transport frame
 * (`pbbp2.proto`, proto2). Written by hand so the plugin needs no protobuf
 * runtime and no native build step.
 *
 * The schema, recovered from the official `lark-oapi` wheel this transport is
 * pinned against:
 *
 *   message Header { required string key = 1; required string value = 2; }
 *   message Frame {
 *     required uint64 SeqID          = 1;
 *     required uint64 LogID          = 2;
 *     required int32  service        = 3;
 *     required int32  method         = 4;  // 0 = CONTROL, 1 = DATA
 *     repeated Header headers        = 5;
 *     optional string payload_encoding = 6;
 *     optional string payload_type     = 7;
 *     optional bytes  payload          = 8;
 *     optional string LogIDNew         = 9;
 *   }
 *
 * Only the wire types this schema uses are implemented. Unknown fields are
 * skipped by wire type, so a newer server adding a field cannot break decoding.
 *
 * @module lib/feishu/protobuf
 */

/** Control frame: ping/pong and connection-config updates. */
export const FRAME_METHOD_CONTROL = 0;
/** Data frame: event delivery. */
export const FRAME_METHOD_DATA = 1;

const WIRE_VARINT = 0;
const WIRE_LENGTH_DELIMITED = 2;

/** Growable byte sink with the two varint encodings protobuf needs. */
class Writer {
  #bytes = new Uint8Array(1024);
  #length = 0;

  #ensure(extra) {
    if (this.#length + extra <= this.#bytes.length) return;
    let size = this.#bytes.length * 2;
    while (size < this.#length + extra) size *= 2;
    const next = new Uint8Array(size);
    next.set(this.#bytes.subarray(0, this.#length));
    this.#bytes = next;
  }

  /** Write an unsigned 32-bit varint. */
  uint32(value) {
    this.#ensure(5);
    let next = value >>> 0;
    while (next > 0x7f) {
      this.#bytes[this.#length++] = (next & 0x7f) | 0x80;
      next >>>= 7;
    }
    this.#bytes[this.#length++] = next;
    return this;
  }

  /** Write an unsigned 64-bit varint from a non-negative safe integer. */
  uint64(value) {
    this.#ensure(10);
    let next = BigInt(value);
    while (next > 0x7fn) {
      this.#bytes[this.#length++] = Number(next & 0x7fn) | 0x80;
      next >>= 7n;
    }
    this.#bytes[this.#length++] = Number(next);
    return this;
  }

  /** Write a length-delimited field header plus its bytes. */
  bytes(fieldNumber, payload) {
    this.uint32((fieldNumber << 3) | WIRE_LENGTH_DELIMITED);
    this.uint32(payload.length);
    this.#ensure(payload.length);
    this.#bytes.set(payload, this.#length);
    this.#length += payload.length;
    return this;
  }

  /** Write a length-delimited UTF-8 string field. */
  string(fieldNumber, value) {
    return this.bytes(fieldNumber, new TextEncoder().encode(value));
  }

  /** Write a varint field. */
  varint(fieldNumber, value) {
    this.uint32(fieldNumber << 3);
    return this.uint64(value);
  }

  /** The written bytes, trimmed to length. */
  finish() {
    return this.#bytes.slice(0, this.#length);
  }
}

/** Bounded cursor over a protobuf message body. */
class Reader {
  #view;
  #offset = 0;

  constructor(bytes) {
    this.#view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  }

  get done() {
    return this.#offset >= this.#view.length;
  }

  /** Read an unsigned varint as a bigint (protobuf allows 10-byte encodings). */
  varint() {
    let result = 0n;
    let shift = 0n;
    for (let index = 0; index < 10; index += 1) {
      if (this.#offset >= this.#view.length) throw new RangeError('Truncated varint');
      const byte = this.#view[this.#offset++];
      result |= BigInt(byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) return result;
      shift += 7n;
    }
    throw new RangeError('Varint exceeds 10 bytes');
  }

  /** Read a length-delimited slice. */
  bytes() {
    const length = Number(this.varint());
    if (!Number.isSafeInteger(length) || length < 0) throw new RangeError('Invalid field length');
    const end = this.#offset + length;
    if (end > this.#view.length) throw new RangeError('Truncated field');
    const slice = this.#view.subarray(this.#offset, end);
    this.#offset = end;
    return slice;
  }

  /** Skip one field of the given wire type. */
  skip(wireType) {
    switch (wireType) {
      case WIRE_VARINT: this.varint(); return;
      case WIRE_LENGTH_DELIMITED: this.bytes(); return;
      case 5: // 32-bit
        this.#offset += 4;
        if (this.#offset > this.#view.length) throw new RangeError('Truncated fixed32');
        return;
      case 1: // 64-bit
        this.#offset += 8;
        if (this.#offset > this.#view.length) throw new RangeError('Truncated fixed64');
        return;
      default:
        throw new RangeError(`Unsupported protobuf wire type ${String(wireType)}`);
    }
  }
}

const decoder = new TextDecoder('utf-8', { fatal: false });

/**
 * Encode one transport frame.
 * @param {object} frame - frame fields to write.
 * @param {number} frame.method - {@link FRAME_METHOD_CONTROL} or {@link FRAME_METHOD_DATA}.
 * @param {number} frame.service - service id carried by the connection URL.
 * @param {Array<[string, string]>} frame.headers - ordered header key/value pairs.
 * @param {number} [frame.seqId] - sequence id; 0 for control frames.
 * @param {number} [frame.logId] - log id; an ACK must echo the received value.
 * @param {Uint8Array} [frame.payload] - raw payload bytes.
 * @returns {Uint8Array} the encoded frame.
 */
export function encodeFrame({ method, service, headers, seqId = 0, logId = 0, payload }) {
  const writer = new Writer();
  writer.varint(1, seqId);
  writer.varint(2, logId);
  writer.varint(3, service);
  writer.varint(4, method);
  for (const [key, value] of headers) {
    const header = new Writer().string(1, key).string(2, value).finish();
    writer.bytes(5, header);
  }
  if (payload !== undefined && payload.length > 0) writer.bytes(8, payload);
  return writer.finish();
}

/**
 * Decode one transport frame.
 * @param {Uint8Array|ArrayBuffer} bytes - received frame bytes.
 * @returns {{seqId: number, logId: number, service: number, method: number, headers: Map<string, string>, payload: Uint8Array}} the decoded frame.
 */
export function decodeFrame(bytes) {
  const reader = new Reader(bytes);
  const frame = { seqId: 0, logId: 0, service: 0, method: 0, headers: new Map(), payload: new Uint8Array(0) };
  while (!reader.done) {
    const tag = Number(reader.varint());
    const fieldNumber = tag >>> 3;
    const wireType = tag & 0x7;
    switch (fieldNumber) {
      case 1: frame.seqId = Number(reader.varint()); break;
      case 2: frame.logId = Number(reader.varint()); break;
      case 3: frame.service = Number(reader.varint()); break;
      case 4: frame.method = Number(reader.varint()); break;
      case 5: {
        const header = new Reader(reader.bytes());
        let key = '';
        let value = '';
        while (!header.done) {
          const headerTag = Number(header.varint());
          const headerField = headerTag >>> 3;
          const headerWire = headerTag & 0x7;
          if (headerField === 1 && headerWire === WIRE_LENGTH_DELIMITED) key = decoder.decode(header.bytes());
          else if (headerField === 2 && headerWire === WIRE_LENGTH_DELIMITED) value = decoder.decode(header.bytes());
          else header.skip(headerWire);
        }
        // Later duplicates win, matching the SDK's linear scan for a value.
        frame.headers.set(key, value);
        break;
      }
      case 8: frame.payload = reader.bytes(); break;
      default: reader.skip(wireType);
    }
  }
  return frame;
}

/**
 * Build the control-frame header list for one message type.
 * @param {'ping'|'pong'} type - control message type.
 * @returns {Array<[string, string]>} the headers.
 */
export function controlHeaders(type) {
  return [['type', type]];
}
