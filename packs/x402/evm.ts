// packs/x402/evm.ts
//
// Ethereum cryptography for x402's "exact" scheme, backed by audited
// @noble/curves (constant-time secp256k1, RFC 6979, low-s) and @noble/hashes:
//
//   keccak256            Keccak-256 (0x01 Ethereum padding)
//   secp256k1 signing    RFC 6979 deterministic nonces (HMAC-SHA256), low-s
//                        (EIP-2), 65-byte r||s||v with v = 27 + parity
//   recovery             used to check every signature against the wallet
//                        address before it leaves the daemon
//   addresses            EIP-55 checksums
//   EIP-712              the EIP-3009 TransferWithAuthorization digest
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { keccak_256 } from "@noble/hashes/sha3.js";

// ---------------------------------------------------------------------------
// keccak256

export function keccak256(data: Uint8Array): Uint8Array {
  return keccak_256(data);
}

// ---------------------------------------------------------------------------
// bytes helpers

export const toHex = (b: Uint8Array) => Buffer.from(b).toString("hex");

export function fromHex(hex: string): Uint8Array {
  const h = hex.startsWith("0x") || hex.startsWith("0X") ? hex.slice(2) : hex;
  if (h.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(h)) throw new Error("not a hex string");
  return new Uint8Array(Buffer.from(h, "hex"));
}

const bytesToBig = (b: Uint8Array) => (b.length === 0 ? 0n : BigInt(`0x${toHex(b)}`));

function bigToBytes(n: bigint, len = 32): Uint8Array {
  if (n < 0n) throw new Error("negative");
  const hex = n.toString(16).padStart(len * 2, "0");
  if (hex.length > len * 2) throw new Error("number too large");
  return fromHex(hex);
}

const concat = (...parts: Uint8Array[]) => new Uint8Array(Buffer.concat(parts));

// ---------------------------------------------------------------------------
// secp256k1

const N = secp256k1.Point.CURVE().n;

function assertPrivateKey(key: Uint8Array): void {
  if (key.length !== 32) throw new Error("a private key is 32 bytes");
  if (!secp256k1.utils.isValidSecretKey(key)) {
    throw new Error("the private key is out of range");
  }
}

/** The 64-byte uncompressed public key (x || y, no 0x04 prefix). */
export function publicKey(key: Uint8Array): Uint8Array {
  assertPrivateKey(key);
  return new Uint8Array(secp256k1.getPublicKey(key, false).subarray(1));
}

export interface Signature {
  r: bigint;
  s: bigint;
  /** 0 or 1: the parity of R.y after low-s normalisation. */
  recovery: 0 | 1;
}

/** Sign a 32-byte digest (no hashing here). Deterministic RFC 6979, low-s, constant-time. */
export function signDigest(digest: Uint8Array, key: Uint8Array): Signature {
  if (digest.length !== 32) throw new Error("a digest is 32 bytes");
  assertPrivateKey(key);
  const rec = secp256k1.sign(digest, key, { prehash: false, lowS: true, format: "recovered" });
  const recovery = rec[0];
  if (recovery !== 0 && recovery !== 1) {
    throw new Error("signature recovery id out of Ethereum range");
  }
  const r = bytesToBig(rec.subarray(1, 33));
  const s = bytesToBig(rec.subarray(33, 65));
  return { r, s, recovery };
}

/** The 64-byte public key that made `sig` over `digest`, or null. */
export function recoverPublicKey(digest: Uint8Array, sig: Signature): Uint8Array | null {
  if (digest.length !== 32) return null;
  const { r, s, recovery } = sig;
  if (r <= 0n || r >= N || s <= 0n || s >= N || (recovery !== 0 && recovery !== 1)) {
    return null;
  }
  try {
    const rec = concat(Uint8Array.of(recovery), bigToBytes(r), bigToBytes(s));
    const compressed = secp256k1.recoverPublicKey(rec, digest, { prehash: false });
    return new Uint8Array(secp256k1.Point.fromBytes(compressed).toBytes(false).subarray(1));
  } catch {
    return null;
  }
}

/** 65 bytes r || s || v, v = 27 + recovery, as 0x-hex (what EIP-3009 takes). */
export function signatureHex(sig: Signature): string {
  return `0x${toHex(concat(bigToBytes(sig.r), bigToBytes(sig.s), Uint8Array.of(27 + sig.recovery)))}`;
}

// ---------------------------------------------------------------------------
// addresses

/** EIP-55 checksummed form of a 20-byte address (any case in). */
export function checksumAddress(address: string): string {
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) throw new Error(`not an address: ${address}`);
  const lower = address.slice(2).toLowerCase();
  const hash = toHex(keccak256(new TextEncoder().encode(lower)));
  let out = "0x";
  for (let i = 0; i < 40; i++) {
    const ch = lower[i] as string;
    out += Number.parseInt(hash[i] as string, 16) >= 8 ? ch.toUpperCase() : ch;
  }
  return out;
}

/** True for a 0x + 40 hex address that is all lower, all upper or a valid EIP-55 mix. */
export function isAddress(address: string): boolean {
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) return false;
  const body = address.slice(2);
  if (body === body.toLowerCase() || body === body.toUpperCase()) return true;
  return checksumAddress(address) === address;
}

export function addressOfPublicKey(pub: Uint8Array): string {
  if (pub.length !== 64) throw new Error("a public key is 64 bytes");
  return checksumAddress(`0x${toHex(keccak256(pub).subarray(12))}`);
}

export const addressOf = (key: Uint8Array) => addressOfPublicKey(publicKey(key));

/** A private key from 0x-hex (64 hex digits), checked to be in range. */
export function parsePrivateKey(text: string): Uint8Array {
  const t = text.trim();
  if (!/^(0x)?[0-9a-fA-F]{64}$/.test(t)) {
    throw new Error("the wallet key must be 64 hex digits (optionally starting with 0x)");
  }
  const key = fromHex(t);
  assertPrivateKey(key);
  return key;
}

// ---------------------------------------------------------------------------
// EIP-712 for EIP-3009 TransferWithAuthorization

const utf8 = (s: string) => new TextEncoder().encode(s);
const DOMAIN_TYPEHASH = keccak256(
  utf8("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
);
const TRANSFER_TYPEHASH = keccak256(
  utf8(
    "TransferWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce)",
  ),
);

const addressWord = (a: string) => bigToBytes(BigInt(a));
const uintWord = (v: bigint | string | number) => {
  const n = BigInt(v);
  if (n < 0n || n >= 1n << 256n) throw new Error("uint256 out of range");
  return bigToBytes(n);
};

export interface Eip712Domain {
  name: string;
  version: string;
  chainId: bigint | number;
  verifyingContract: string;
}

export interface TransferAuthorization {
  from: string;
  to: string;
  value: string;
  validAfter: string;
  validBefore: string;
  /** 0x + 64 hex */
  nonce: string;
}

export function domainSeparator(d: Eip712Domain): Uint8Array {
  return keccak256(
    concat(
      DOMAIN_TYPEHASH,
      keccak256(utf8(d.name)),
      keccak256(utf8(d.version)),
      uintWord(d.chainId),
      addressWord(d.verifyingContract),
    ),
  );
}

export function transferDigest(domain: Eip712Domain, a: TransferAuthorization): Uint8Array {
  const nonce = fromHex(a.nonce);
  if (nonce.length !== 32) throw new Error("the nonce is 32 bytes");
  const struct = keccak256(
    concat(
      TRANSFER_TYPEHASH,
      addressWord(a.from),
      addressWord(a.to),
      uintWord(a.value),
      uintWord(a.validAfter),
      uintWord(a.validBefore),
      nonce,
    ),
  );
  return keccak256(concat(Uint8Array.of(0x19, 0x01), domainSeparator(domain), struct));
}

/**
 * Sign a TransferWithAuthorization and check, by recovery, that the signature
 * belongs to `a.from` before returning it.
 */
export function signTransfer(
  domain: Eip712Domain,
  a: TransferAuthorization,
  key: Uint8Array,
): string {
  const digest = transferDigest(domain, a);
  const sig = signDigest(digest, key);
  const pub = recoverPublicKey(digest, sig);
  if (!pub || addressOfPublicKey(pub).toLowerCase() !== a.from.toLowerCase()) {
    throw new Error("the payment signature did not verify against the wallet address");
  }
  return signatureHex(sig);
}
