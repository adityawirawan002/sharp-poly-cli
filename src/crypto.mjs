/**
 * Zero-dependency Ethereum Keccak-256, secp256k1 ECDSA (RFC 6979 low-S),
 * EIP-712 ClobAuth + Polymarket CLOB V2 Order signer, and L2 HMAC-SHA256 signer.
 *
 * 100% local & non-custodial: private keys never leave this process.
 */
import { createHmac } from "node:crypto";

const MASK64 = 0xffffffffffffffffn;

const KECCAK_RC = [
  0x0000000000000001n, 0x0000000000008082n, 0x800000000000808an, 0x8000000080008000n,
  0x000000000000808bn, 0x0000000080000001n, 0x8000000080008081n, 0x8000000000008009n,
  0x000000000000008an, 0x0000000000000088n, 0x0000000080008009n, 0x000000008000000an,
  0x000000008000808bn, 0x800000000000008bn, 0x8000000000008089n, 0x8000000000008003n,
  0x8000000000008002n, 0x8000000000000080n, 0x000000000000800an, 0x800000008000000an,
  0x8000000080008081n, 0x8000000000008080n, 0x0000000080000001n, 0x8000000080008008n
];

const KECCAK_RHO = [
  [0n, 36n, 3n, 41n, 18n],
  [1n, 44n, 10n, 45n, 2n],
  [62n, 6n, 43n, 15n, 61n],
  [28n, 55n, 25n, 21n, 56n],
  [27n, 20n, 39n, 8n, 14n]
];

function rot64(x, n) {
  if (n === 0n) return x & MASK64;
  return ((x << n) | (x >> (64n - n))) & MASK64;
}

export function keccak256(input) {
  const data = typeof input === "string" ? Buffer.from(input, "utf8") : Buffer.from(input);
  const rate = 136;
  const rem = data.length % rate;
  const padLen = rem === rate - 1 ? rate : rate - rem;
  const padded = Buffer.alloc(data.length + padLen);
  data.copy(padded);
  padded[data.length] = 0x01;
  padded[padded.length - 1] |= 0x80;

  const S = Array.from({ length: 5 }, () => new BigUint64Array(5));
  const B = Array.from({ length: 5 }, () => new BigUint64Array(5));
  const C = new BigUint64Array(5);
  const D = new BigUint64Array(5);

  for (let off = 0; off < padded.length; off += rate) {
    for (let i = 0; i < 17; i += 1) {
      S[i % 5][Math.floor(i / 5)] ^= padded.readBigUInt64LE(off + i * 8);
    }
    for (let r = 0; r < 24; r += 1) {
      for (let x = 0; x < 5; x += 1) {
        C[x] = S[x][0] ^ S[x][1] ^ S[x][2] ^ S[x][3] ^ S[x][4];
      }
      for (let x = 0; x < 5; x += 1) {
        D[x] = C[(x + 4) % 5] ^ rot64(C[(x + 1) % 5], 1n);
      }
      for (let x = 0; x < 5; x += 1) {
        for (let y = 0; y < 5; y += 1) S[x][y] ^= D[x];
      }
      for (let x = 0; x < 5; x += 1) {
        for (let y = 0; y < 5; y += 1) {
          B[y][(2 * x + 3 * y) % 5] = rot64(S[x][y], KECCAK_RHO[x][y]);
        }
      }
      for (let x = 0; x < 5; x += 1) {
        for (let y = 0; y < 5; y += 1) {
          S[x][y] = (B[x][y] ^ ((~B[(x + 1) % 5][y] & MASK64) & B[(x + 2) % 5][y])) & MASK64;
        }
      }
      S[0][0] ^= KECCAK_RC[r];
    }
  }

  const out = Buffer.alloc(32);
  for (let i = 0; i < 4; i += 1) {
    out.writeBigUInt64LE(S[i % 5][Math.floor(i / 5)], i * 8);
  }
  return out;
}

// secp256k1 field and group parameters
const P = 0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2fn;
const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const HALF_N = N >> 1n;
const G = [
  0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n,
  0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8n
];

function mod(a, m) {
  const r = a % m;
  return r >= 0n ? r : r + m;
}

function modPow(base, exp, m) {
  let res = 1n;
  let b = mod(base, m);
  let e = exp;
  while (e > 0n) {
    if (e & 1n) res = (res * b) % m;
    b = (b * b) % m;
    e >>= 1n;
  }
  return res;
}

function modInv(a, m) {
  return modPow(a, m - 2n, m);
}

function pointAdd(p1, p2) {
  if (!p1) return p2;
  if (!p2) return p1;
  const [x1, y1] = p1;
  const [x2, y2] = p2;
  let lam;
  if (x1 === x2) {
    if (mod(y1 + y2, P) === 0n) return null;
    lam = mod(3n * x1 * x1 * modInv(2n * y1, P), P);
  } else {
    lam = mod((y2 - y1) * modInv(mod(x2 - x1, P), P), P);
  }
  const x3 = mod(lam * lam - x1 - x2, P);
  const y3 = mod(lam * (x1 - x3) - y1, P);
  return [x3, y3];
}

function pointMul(k, pt = G) {
  let res = null;
  let cur = pt;
  let n = mod(k, N);
  while (n > 0n) {
    if (n & 1n) res = pointAdd(res, cur);
    cur = pointAdd(cur, cur);
    n >>= 1n;
  }
  return res;
}

function bigIntToBytes32(val) {
  return Buffer.from(val.toString(16).padStart(64, "0"), "hex");
}

function parsePrivateKey(privateKeyHex) {
  const clean = String(privateKeyHex || "").trim().replace(/^0x/i, "");
  if (!/^[0-9a-fA-F]{64}$/.test(clean)) {
    throw new Error("Invalid EVM private key: expected 64 hex characters (optionally prefixed with 0x).");
  }
  const priv = BigInt("0x" + clean);
  if (priv <= 0n || priv >= N) throw new Error("Private key out of secp256k1 range.");
  return priv;
}

export function toChecksumAddress(address) {
  const lower = String(address || "").trim().replace(/^0x/i, "").toLowerCase();
  if (!/^[0-9a-f]{40}$/.test(lower)) throw new Error(`Invalid EVM address: ${address}`);
  const hash = keccak256(lower).toString("hex");
  let out = "0x";
  for (let i = 0; i < 40; i += 1) {
    out += parseInt(hash[i], 16) >= 8 ? lower[i].toUpperCase() : lower[i];
  }
  return out;
}

export function privateKeyToAddress(privateKeyHex) {
  const priv = parsePrivateKey(privateKeyHex);
  const [px, py] = pointMul(priv);
  const pub = Buffer.concat([bigIntToBytes32(px), bigIntToBytes32(py)]);
  return toChecksumAddress("0x" + keccak256(pub).subarray(-20).toString("hex"));
}

function hmacSha256Buf(key, data) {
  return createHmac("sha256", key).update(data).digest();
}

function rfc6979K(priv, hash32) {
  const x = bigIntToBytes32(priv);
  let v = Buffer.alloc(32, 0x01);
  let k = Buffer.alloc(32, 0x00);
  k = hmacSha256Buf(k, Buffer.concat([v, Buffer.from([0x00]), x, hash32]));
  v = hmacSha256Buf(k, v);
  k = hmacSha256Buf(k, Buffer.concat([v, Buffer.from([0x01]), x, hash32]));
  v = hmacSha256Buf(k, v);
  while (true) {
    v = hmacSha256Buf(k, v);
    const cand = BigInt("0x" + v.toString("hex"));
    if (cand >= 1n && cand < N) return cand;
    k = hmacSha256Buf(k, Buffer.concat([v, Buffer.from([0x00])]));
    v = hmacSha256Buf(k, v);
  }
}

export function signDigest(privateKeyHex, digest32) {
  const priv = parsePrivateKey(privateKeyHex);
  const h = Buffer.from(digest32);
  if (h.length !== 32) throw new Error("Expected 32-byte digest.");
  const z = BigInt("0x" + h.toString("hex"));
  const k = rfc6979K(priv, h);
  const [rx, ry] = pointMul(k);
  const r = mod(rx, N);
  let s = mod(modInv(k, N) * (z + r * priv), N);
  let rec = Number(ry & 1n);
  if (s > HALF_N) {
    s = N - s;
    rec ^= 1;
  }
  const v = 27 + rec;
  return "0x" + bigIntToBytes32(r).toString("hex") + bigIntToBytes32(s).toString("hex") + v.toString(16).padStart(2, "0");
}

export function ecrecoverAddress(digest32, signatureHex) {
  const clean = String(signatureHex || "").replace(/^0x/i, "");
  if (clean.length !== 130) throw new Error("Expected 65-byte hex signature.");
  const r = BigInt("0x" + clean.slice(0, 64));
  const s = BigInt("0x" + clean.slice(64, 128));
  const vRaw = parseInt(clean.slice(128, 130), 16);
  const rec = vRaw >= 27 ? vRaw - 27 : vRaw;
  const z = mod(BigInt("0x" + Buffer.from(digest32).toString("hex")), N);
  const ySq = mod(modPow(r, 3n, P) + 7n, P);
  let y = modPow(ySq, (P + 1n) >> 2n, P);
  if (Number(y & 1n) !== (rec & 1)) y = P - y;
  const rInv = modInv(r, N);
  const Q = pointAdd(pointMul(mod(s * rInv, N), [r, y]), pointMul(mod(mod(-z, N) * rInv, N), G));
  if (!Q) throw new Error("Point recovery failed.");
  const pub = Buffer.concat([bigIntToBytes32(Q[0]), bigIntToBytes32(Q[1])]);
  return toChecksumAddress("0x" + keccak256(pub).subarray(-20).toString("hex"));
}

function encodeAddressWord(address) {
  const clean = String(address || "").replace(/^0x/i, "").toLowerCase();
  if (!/^[0-9a-f]{40}$/.test(clean)) throw new Error(`Invalid address: ${address}`);
  return Buffer.concat([Buffer.alloc(12), Buffer.from(clean, "hex")]);
}

function encodeUint256Word(value) {
  const n = BigInt(value);
  if (n < 0n) throw new Error("uint256 cannot be negative");
  return bigIntToBytes32(n);
}

function encodeBytes32Word(hex) {
  const clean = String(hex || "").replace(/^0x/i, "").toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(clean)) throw new Error(`Invalid bytes32: ${hex}`);
  return Buffer.from(clean, "hex");
}

const CLOB_AUTH_DOMAIN_TYPE = keccak256("EIP712Domain(string name,string version,uint256 chainId)");
const CLOB_AUTH_TYPE = keccak256("ClobAuth(address address,string timestamp,uint256 nonce,string message)");
const EXCHANGE_DOMAIN_TYPE = keccak256(
  "EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"
);
const CLOB_V2_ORDER_TYPE = keccak256(
  "Order(uint256 salt,address maker,address signer,uint256 tokenId,uint256 makerAmount,uint256 takerAmount,uint8 side,uint8 signatureType,uint256 timestamp,bytes32 metadata,bytes32 builder)"
);

export function clobAuthDigest({ address, timestamp, nonce = 0, chainId = 137 }) {
  const domainSep = keccak256(
    Buffer.concat([
      CLOB_AUTH_DOMAIN_TYPE,
      keccak256("ClobAuthDomain"),
      keccak256("1"),
      encodeUint256Word(chainId)
    ])
  );
  const structHash = keccak256(
    Buffer.concat([
      CLOB_AUTH_TYPE,
      encodeAddressWord(address),
      keccak256(String(timestamp)),
      encodeUint256Word(nonce),
      keccak256("This message attests that I control the given wallet")
    ])
  );
  return keccak256(Buffer.concat([Buffer.from([0x19, 0x01]), domainSep, structHash]));
}

export function signClobAuth(privateKeyHex, { timestamp, nonce = 0, chainId = 137 }) {
  const address = privateKeyToAddress(privateKeyHex);
  const digest = clobAuthDigest({ address, timestamp, nonce, chainId });
  return { address, signature: signDigest(privateKeyHex, digest), timestamp: String(timestamp), nonce: String(nonce) };
}

export function clobV2OrderDigest(domain, order) {
  const domainSep = keccak256(
    Buffer.concat([
      EXCHANGE_DOMAIN_TYPE,
      keccak256(domain.name || "Polymarket CTF Exchange"),
      keccak256(String(domain.version)),
      encodeUint256Word(domain.chainId ?? 137),
      encodeAddressWord(domain.verifyingContract)
    ])
  );
  const sideInt = typeof order.side === "number" ? order.side : String(order.side).toUpperCase() === "SELL" ? 1 : 0;
  const structHash = keccak256(
    Buffer.concat([
      CLOB_V2_ORDER_TYPE,
      encodeUint256Word(order.salt),
      encodeAddressWord(order.maker),
      encodeAddressWord(order.signer),
      encodeUint256Word(order.tokenId),
      encodeUint256Word(order.makerAmount),
      encodeUint256Word(order.takerAmount),
      encodeUint256Word(sideInt),
      encodeUint256Word(order.signatureType),
      encodeUint256Word(order.timestamp),
      encodeBytes32Word(order.metadata),
      encodeBytes32Word(order.builder)
    ])
  );
  return keccak256(Buffer.concat([Buffer.from([0x19, 0x01]), domainSep, structHash]));
}

export function signClobV2Order(privateKeyHex, domain, order) {
  const digest = clobV2OrderDigest(domain, order);
  return signDigest(privateKeyHex, digest);
}

export function signPolymarketL2Hmac(secretBase64, timestamp, method, path, bodyStr = "") {
  const normalized = String(secretBase64 || "").replace(/-/g, "+").replace(/_/g, "/");
  const pad = normalized.length % 4 ? "=".repeat(4 - (normalized.length % 4)) : "";
  const key = Buffer.from(normalized + pad, "base64");
  const msg = `${timestamp}${String(method).toUpperCase()}${path}${bodyStr}`;
  return createHmac("sha256", key)
    .update(msg)
    .digest("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
}
