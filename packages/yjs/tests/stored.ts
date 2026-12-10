import { prefixBound, type Db } from "@opfs-lsm/kv";

/** The kv entries that hold doc `name`'s updates. Their keys start with `y`, the name's UTF-8 length as a u16, then the name. */
export function storedUpdates(db: Db, name: string): Promise<number> {
  const bytes = new TextEncoder().encode(name);
  return db.count(prefixBound(Uint8Array.of(0x79, bytes.byteLength >> 8, bytes.byteLength & 0xff, ...bytes)));
}
