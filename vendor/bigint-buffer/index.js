'use strict';
// Pure-JS bigint <-> Buffer conversion with the same API as bigint-buffer. Reads only within the
// buffer it's given, so there is no native overflow.

function toBigIntBE(buf) {
  const hex = Buffer.from(buf).toString('hex');
  return hex.length === 0 ? 0n : BigInt('0x' + hex);
}

function toBigIntLE(buf) {
  return toBigIntBE(Buffer.from(buf).reverse());
}

function toBufferBE(num, width) {
  if (!Number.isInteger(width) || width < 0) throw new RangeError('width must be a non-negative integer');
  const hex = BigInt.asUintN(width * 8, BigInt(num)).toString(16).padStart(width * 2, '0');
  return Buffer.from(hex, 'hex');
}

function toBufferLE(num, width) {
  return toBufferBE(num, width).reverse();
}

module.exports = { toBigIntLE, toBigIntBE, toBufferLE, toBufferBE };
