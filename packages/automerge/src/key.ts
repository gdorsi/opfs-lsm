import type { StorageKey } from "@automerge/automerge-repo";

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { ignoreBOM: true, fatal: true });

export function encodeKey(key: StorageKey): Uint8Array {
  const parts: Uint8Array[] = [];
  let total = 0;
  for (const segment of key) {
    if (!segment.isWellFormed()) {
      throw new Error("lone surrogate in storage key segment");
    }
    const bytes = textEncoder.encode(segment);
    // A segment too long for its two length bytes makes a key over kv's 8 KiB, which kv refuses.
    const frame = new Uint8Array(2 + bytes.byteLength);
    frame[0] = bytes.byteLength >> 8;
    frame[1] = bytes.byteLength & 0xff;
    frame.set(bytes, 2);
    parts.push(frame);
    total += frame.byteLength;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

export function decodeKey(bytes: Uint8Array): StorageKey {
  const key: string[] = [];
  let offset = 0;
  while (offset < bytes.byteLength) {
    const length = (bytes[offset]! << 8) | bytes[offset + 1]!;
    offset += 2;
    key.push(textDecoder.decode(bytes.subarray(offset, offset + length)));
    offset += length;
  }
  return key;
}
