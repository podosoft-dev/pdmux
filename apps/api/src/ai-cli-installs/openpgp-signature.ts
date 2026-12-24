import { createHash, createPublicKey, timingSafeEqual, verify } from "node:crypto";

/**
 * Whether a detached OpenPGP signature of a file was made by one known RSA key.
 *
 * ⚠ ONLY WHAT THE ONE PINNED KEY NEEDS, and everything else is "no": a version 4 RSA signature over the bytes of a
 * file (type 0) with SHA-256 or SHA-512, by the primary key. No key ring, no web of trust, no expiry of the key: the
 * key is part of the product, so a release that leaves it out is how it is given up. RFC 4880 sections 4.2, 5.2 and 12.2.
 */

const RSA = 1;
const HASHES: Readonly<Record<number, string>> = { 8: "sha256", 10: "sha512" };
const PUBLIC_KEY = 6;
const SIGNATURE = 2;
/** Subpackets that change nothing about whether the signature counts: when it was made, and who by. */
const UNDERSTOOD = new Set([2, 16, 33]);

class Unreadable extends Error {}

/** Reads front to back and never past the end. */
class Reader {
  private at = 0;
  constructor(private readonly bytes: Buffer) {}
  get done(): boolean { return this.at >= this.bytes.length; }
  take(length: number): Buffer {
    if (length < 0 || this.at + length > this.bytes.length) throw new Unreadable();
    this.at += length;
    return this.bytes.subarray(this.at - length, this.at);
  }
  number(length: number): number { return this.take(length).readUIntBE(0, length); }
  /** A multiprecision integer: its length in bits, then its bytes. */
  integer(): Buffer { return this.take(Math.ceil(this.number(2) / 8)); }
}

/** The bytes inside `-----BEGIN PGP …-----`. The armour's checksum adds nothing to a signature and is not read. */
function unarmored(text: string, what: string): Buffer {
  const body = new RegExp(`^-----BEGIN PGP ${what}-----\\r?\\n(?:[^\\r\\n]+\\r?\\n)*\\r?\\n([A-Za-z0-9+/=\\r\\n]+?)(?:\\r?\\n=[A-Za-z0-9+/]{4})?\\r?\\n-----END PGP ${what}-----\\s*$`).exec(text)?.[1];
  if (body === undefined) throw new Unreadable();
  return Buffer.from(body, "base64");
}

function packets(bytes: Buffer): { tag: number; body: Buffer }[] {
  const reader = new Reader(bytes);
  const found: { tag: number; body: Buffer }[] = [];
  while (!reader.done) {
    const head = reader.number(1);
    if ((head & 0x80) === 0) throw new Unreadable();
    const newer = (head & 0x40) !== 0;
    let length: number;
    if (newer) {
      const first = reader.number(1);
      if (first >= 224 && first < 255) throw new Unreadable(); // in parts, which neither a key nor a signature is
      length = first < 192 ? first : first < 224 ? ((first - 192) << 8) + reader.number(1) + 192 : reader.number(4);
    } else {
      if ((head & 3) === 3) throw new Unreadable();
      length = reader.number(1 << (head & 3));
    }
    found.push({ tag: newer ? head & 0x3f : (head >> 2) & 0x0f, body: reader.take(length) });
  }
  return found;
}

/** The primary key of an armored block, once its fingerprint is the one expected. */
function primaryKey(armored: string, fingerprint: string): { n: Buffer; e: Buffer } {
  const first = packets(unarmored(armored, "PUBLIC KEY BLOCK"))[0];
  if (first?.tag !== PUBLIC_KEY) throw new Unreadable();
  const length = Buffer.alloc(2);
  length.writeUInt16BE(first.body.length);
  const actual = createHash("sha1").update(Buffer.from([0x99])).update(length).update(first.body).digest();
  if (!timingSafeEqual(actual, Buffer.from(fingerprint, "hex"))) throw new Unreadable();
  const reader = new Reader(first.body);
  if (reader.number(1) !== 4) throw new Unreadable();
  reader.take(4);
  if (reader.number(1) !== RSA) throw new Unreadable();
  return { n: reader.integer(), e: reader.integer() };
}

function onlyUnderstood(area: Buffer): boolean {
  const reader = new Reader(area);
  while (!reader.done) {
    const first = reader.number(1);
    const length = first < 192 ? first : first < 255 ? ((first - 192) << 8) + reader.number(1) + 192 : reader.number(4);
    if (!UNDERSTOOD.has((reader.take(length)[0] ?? 0) & 0x7f)) return false;
  }
  return true;
}

export function signedBy(key: { armored: string; fingerprint: string }, content: Buffer, armoredSignature: string): boolean {
  try {
    const { n, e } = primaryKey(key.armored, key.fingerprint);
    const [signature, ...more] = packets(unarmored(armoredSignature, "SIGNATURE"));
    if (signature?.tag !== SIGNATURE || more.length > 0) return false;
    const reader = new Reader(signature.body);
    const [version, type, algorithm, hash] = [...reader.take(4)];
    const digest = HASHES[hash ?? 0];
    if (version !== 4 || type !== 0 || algorithm !== RSA || digest === undefined) return false;
    const hashed = reader.take(reader.number(2));
    if (!onlyUnderstood(hashed)) return false;
    reader.take(reader.number(2)); // not covered by the signature, so not read
    reader.take(2);
    const value = reader.integer();
    if (!reader.done || value.length > n.length) return false;
    // What is signed is the file, then the signature's own head, then how long that head is.
    const head = signature.body.subarray(0, 6 + hashed.length);
    const tail = Buffer.from([4, 0xff, 0, 0, 0, 0]);
    tail.writeUInt32BE(head.length, 2);
    const jwk = { kty: "RSA", n: n.toString("base64url"), e: e.toString("base64url") };
    const padded = Buffer.concat([Buffer.alloc(n.length - value.length), value]);
    return verify(digest, Buffer.concat([content, head, tail]), createPublicKey({ key: jwk, format: "jwk" }), padded);
  } catch (error) {
    if (error instanceof Unreadable) return false;
    throw error;
  }
}
