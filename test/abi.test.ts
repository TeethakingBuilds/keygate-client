import { Keypair, nativeToScVal, xdr } from '@stellar/stellar-sdk';
import { describe, expect, it } from 'vitest';

import {
  asBool,
  asBytes,
  asMap,
  asOption,
  asString,
  asU32,
  asU64,
  contractErrorCode,
  decodeAddresses,
  decodeBreakerConfig,
  decodeBreakerState,
  decodeBridgeReceipt,
  decodeGrant,
  decodePaymentReceipt,
  decodePaymentRemaining,
  decodePaymentUsage,
  decodeProposal,
  decodeRule,
  decodeSpendingPolicy,
  decodeStringVec,
  decodeTriples,
  decodeU64Vec,
  encodeArgs,
  isNone,
  toScVal,
} from '../src/abi.js';
import {
  addressArg,
  boolArg,
  bytesArg,
  i128Arg,
  mapArg,
  stringArg,
  symbolArg,
  u32Arg,
  u64Arg,
  vecArg,
  type AbiArg,
} from '../src/types.js';
import { decodeBreakerOutcome, type BreakerOutcome } from '../src/index.js';

const CONTRACT = Keypair.random().publicKey();
const ACCOUNT = Keypair.random().publicKey();

/** Builds a value the way a contract would return it, so tests read like the ABI. */
const str = (value: string): xdr.ScVal => toScVal(stringArg(value));
const addr = (value: string): xdr.ScVal => toScVal(addressArg(value));
const u = (value: bigint | number): xdr.ScVal => toScVal(u64Arg(BigInt(value)));
const sml = (value: number): xdr.ScVal => toScVal(u32Arg(value));
const big = (value: bigint): xdr.ScVal => toScVal(i128Arg(value));
const flag = (value: boolean): xdr.ScVal => toScVal(boolArg(value));
const vec = (...items: (xdr.ScVal | AbiArg)[]): xdr.ScVal =>
  xdr.ScVal.scvVec(items.map((item) => (xdr.ScVal.is(item) ? item : toScVal(item))));
const symbolValue = (value: string): xdr.ScVal => toScVal(symbolArg(value));

function entry(key: string, value: xdr.ScVal): xdr.ScMapEntry {
  // A map entry is a plain `{ key, val }` object in this SDK.
  return new xdr.ScMapEntry({ key: symbolValue(key), val: value });
}

function mapOf(...entries: xdr.ScMapEntry[]): xdr.ScVal {
  return xdr.ScVal.scvMap(entries);
}

/** Pushes a value through its own XDR so decoders see what the node will send. */
function overTheWire(value: xdr.ScVal): xdr.ScVal {
  return xdr.ScVal.fromXDR(value.toXDR('base64'), 'base64');
}

describe('toScVal', () => {
  it('lifts every argument kind to the Soroban type the contract declares', () => {
    expect(toScVal(stringArg('vault:main')).type).toBe('scvString');
    expect(toScVal(symbolArg('withdraw')).type).toBe('scvSymbol');
    expect(toScVal(boolArg(true)).type).toBe('scvBool');
    expect(toScVal(u32Arg(1)).type).toBe('scvU32');
    expect(toScVal(u64Arg(1_000n)).type).toBe('scvU64');
    expect(toScVal(i128Arg(1_000n)).type).toBe('scvI128');
    expect(toScVal(bytesArg(new Uint8Array([1, 2, 3]))).type).toBe('scvBytes');
    expect(toScVal(vecArg([stringArg('a')])).type).toBe('scvVec');
  });

  it('turns a strkey into an address rather than a string', () => {
    // `nativeToScVal('G…')` yields an `scvString`, which a contract expecting
    // `Address` rejects at the host layer — the trap this module exists to remove.
    expect(toScVal(addressArg(ACCOUNT)).type).toBe('scvAddress');
    expect(nativeToScVal(ACCOUNT).type).toBe('scvString');
  });

  it('refuses an address that is not a strkey', () => {
    expect(() => toScVal(addressArg('not-an-address'))).toThrow();
  });

  it('encodes nested vectors', () => {
    const encoded = toScVal(vecArg([addressArg(ACCOUNT), addressArg(CONTRACT)]));
    expect(overTheWire(encoded).value).toHaveLength(2);
    expect(decodeAddresses(overTheWire(encoded))).toEqual([ACCOUNT, CONTRACT]);
  });

  it('encodes the argument list of a call in order', () => {
    const args = encodeArgs([stringArg('vault:main'), u64Arg(60n), boolArg(false)]);
    expect(args.map((arg) => arg.type)).toEqual(['scvString', 'scvU64', 'scvBool']);
  });

  it('bounds every integer tag by the type it names', () => {
    expect(() => u32Arg(-1)).toThrow(RangeError);
    expect(() => u32Arg(1.5)).toThrow(RangeError);
    expect(() => u32Arg(2 ** 32)).toThrow(RangeError);
    expect(() => u64Arg(-1n)).toThrow(RangeError);
    expect(() => u64Arg(2n ** 64n)).toThrow(RangeError);
    expect(() => i128Arg(-(2n ** 127n) - 1n)).toThrow(RangeError);
    expect(() => i128Arg(2n ** 127n)).toThrow(RangeError);
  });

  it('lifts a struct to a symbol-keyed map in field order', () => {
    const encoded = toScVal(
      mapArg([
        ['destination_domain', u32Arg(6)],
        ['amount', i128Arg(10_000_000n)],
      ]),
    );
    expect(encoded.type).toBe('scvMap');
    const fields = asMap(overTheWire(encoded), 'intent');
    expect([...fields.keys()]).toEqual(['destination_domain', 'amount']);
    expect(asU32(fields.get('destination_domain') as xdr.ScVal, 'domain')).toBe(6);
  });
});

describe('scalar decoders', () => {
  it('reads scalars that came over the wire', () => {
    expect(asString(overTheWire(str('vault:main')), 'x')).toBe('vault:main');
    expect(asBool(overTheWire(flag(false)), 'x')).toBe(false);
    expect(asU32(overTheWire(sml(7)), 'x')).toBe(7);
    expect(asU64(overTheWire(u(123_456_789_012n)), 'x')).toBe(123_456_789_012n);
    expect(asString(str(''), 'x')).toBe('');
  });

  it('reads the whole u128 range, which js-xdr hands back as two halves', () => {
    const max = overTheWire(nativeToScVal(2n ** 128n - 1n, { type: 'u128' }));
    expect(decodeBreakerConfig(mapOf(entry('limit', max), entry('window', u(1)))).limit).toBe(
      2n ** 128n - 1n,
    );
  });

  it('reads a negative i128', () => {
    const negative = overTheWire(nativeToScVal(-1_100n, { type: 'i128' }));
    const state = mapOf(
      entry('used', negative),
      entry('window_start', u(0)),
      entry('tripped', flag(false)),
    );
    expect(decodeBreakerState(overTheWire(state)).used).toBe(-1_100n);
  });

  it('says what it wanted when it gets something else', () => {
    expect(() => asString(sml(1), 'grant.resource')).toThrow(
      'grant.resource: expected string, got scvU32',
    );
    expect(() => asU64(str('1'), 'ttl')).toThrow('ttl: expected u64, got scvString');
    expect(() => asBool(str('1'), 'paused')).toThrow('paused: expected bool, got scvString');
    expect(() => addr('nope')).toThrow();
  });
});

describe('struct decoders', () => {
  const grantMap = mapOf(
    entry('id', u(7)),
    entry('resource', str('vault:main')),
    entry('action', str('withdraw')),
    entry('holder', addr(ACCOUNT)),
    entry('issuer', addr(CONTRACT)),
    entry('expires_at', u(1_800_000_600)),
  );

  it('decodes a Grant', () => {
    expect(decodeGrant(overTheWire(grantMap))).toEqual({
      id: 7,
      resource: 'vault:main',
      action: 'withdraw',
      holder: ACCOUNT,
      issuer: CONTRACT,
      expiresAt: 1_800_000_600,
    });
  });

  it('names the missing field instead of returning undefined', () => {
    const incomplete = mapOf(
      entry('id', u(1)),
      entry('resource', str('vault:main')),
      entry('action', str('withdraw')),
      entry('holder', addr(ACCOUNT)),
      entry('issuer', addr(CONTRACT)),
    );
    expect(() => decodeGrant(incomplete)).toThrow("grant: missing field 'expires_at'");
  });

  it('names the field whose type moved', () => {
    const wrong = mapOf(
      entry('id', u(1)),
      entry('resource', sml(1)),
      entry('action', str('withdraw')),
      entry('holder', addr(ACCOUNT)),
      entry('issuer', addr(CONTRACT)),
      entry('expires_at', u(1)),
    );
    expect(() => decodeGrant(wrong, 'grant')).toThrow('grant.resource: expected string');
  });

  it('rejects a struct where a scalar was expected', () => {
    expect(() => asMap(str('x'), 'rule')).toThrow('rule: expected map, got scvString');
  });

  it('decodes a Rule through the Effect discriminant table', () => {
    const rule = (effect: number) =>
      mapOf(
        entry('id', u(3)),
        entry('resource', str('vault:main')),
        entry('action', str('withdraw')),
        entry('effect', sml(effect)),
      );
    expect(decodeRule(rule(0)).effect).toBe('allow');
    expect(decodeRule(rule(1)).effect).toBe('deny');
    expect(() => decodeRule(rule(2))).toThrow('not an Effect discriminant: 2');
  });

  it('decodes a breaker state', () => {
    const state = mapOf(
      entry('window_start', u(1_800_000_000)),
      entry('used', big(400n)),
      entry('tripped', flag(true)),
    );
    expect(decodeBreakerState(overTheWire(state))).toEqual({
      windowStart: 1_800_000_000,
      used: 400n,
      tripped: true,
    });
  });

  it('keeps a proposal’s relayed arguments raw, because only the caller can type them', () => {
    const proposal = mapOf(
      entry('id', u(2)),
      entry('target', addr(CONTRACT)),
      entry('func', symbolValue('pause')),
      entry('args', vec()),
      entry('approvals', vec(addr(ACCOUNT))),
      entry('executed', flag(false)),
      entry('proposed_at', u(1_800_000_000)),
    );
    const decoded = decodeProposal(overTheWire(proposal));
    expect(decoded.approvals).toEqual([ACCOUNT]);
    expect(decoded.func).toBe('pause');
    expect(decoded.executed).toBe(false);
    // Raw, so the caller can decode a relayed `pause()` with no arguments as-is.
    expect(decoded.args.map((arg) => arg.type)).toEqual([]);
  });

  it('decodes the list-shaped reads', () => {
    expect(decodeU64Vec(overTheWire(vec(u(1), u(2))))).toEqual([1, 2]);
    expect(decodeStringVec(vec(str('vault:main')))).toEqual(['vault:main']);
    expect(
      decodeTriples(
        vec(mapOf(entry('resource', str('vault:main')), entry('action', str('withdraw')))),
      ),
    ).toEqual([{ resource: 'vault:main', action: 'withdraw' }]);
  });
});

describe('decodeBreakerOutcome', () => {
  const outcomes: [string, BreakerOutcome][] = [
    ['Charged', 'charged'],
    ['Breached', 'breached'],
  ];

  it.each(outcomes)(
    'decodes the %s symbol variant through the package root',
    (variant, outcome) => {
      expect(decodeBreakerOutcome(overTheWire(vec(symbolValue(variant))))).toBe(outcome);
    },
  );

  const context = 'response.breaker';
  const singletonError = `${context}: expected singleton vec containing an outcome variant`;
  const errorValue = xdr.ScVal.scvError(xdr.ScError.sceContract(4));

  it.each([
    {
      name: 'an unknown variant',
      value: vec(symbolValue('Unknown')),
      message: `${context}: unknown breaker outcome variant 'Unknown'`,
    },
    {
      name: 'a lowercase charged variant',
      value: vec(symbolValue('charged')),
      message: `${context}: unknown breaker outcome variant 'charged'`,
    },
    {
      name: 'a lowercase breached variant',
      value: vec(symbolValue('breached')),
      message: `${context}: unknown breaker outcome variant 'breached'`,
    },
    { name: 'an empty vector', value: vec(), message: singletonError },
    {
      name: 'a multi-element vector',
      value: vec(symbolValue('Charged'), symbolValue('Breached')),
      message: singletonError,
    },
    { name: 'a null vector', value: xdr.ScVal.scvVec(null), message: singletonError },
    {
      name: 'a numeric root',
      value: sml(0),
      message: `${context}: expected vec, got scvU32`,
    },
    {
      name: 'a bare symbol root',
      value: symbolValue('Charged'),
      message: `${context}: expected vec, got scvSymbol`,
    },
    {
      name: 'a string root',
      value: str('Breached'),
      message: `${context}: expected vec, got scvString`,
    },
    {
      name: 'a map root',
      value: mapOf(),
      message: `${context}: expected vec, got scvMap`,
    },
    {
      name: 'a contract error root',
      value: errorValue,
      message: `${context}: expected vec, got scvError`,
    },
    {
      name: 'a numeric element',
      value: vec(sml(1)),
      message: `${context}[0]: expected symbol, got scvU32`,
    },
    {
      name: 'a string element',
      value: vec(str('Charged')),
      message: `${context}[0]: expected symbol, got scvString`,
    },
    {
      name: 'a vector element',
      value: vec(vec(symbolValue('Charged'))),
      message: `${context}[0]: expected symbol, got scvVec`,
    },
    {
      name: 'a contract error element',
      value: vec(errorValue),
      message: `${context}[0]: expected symbol, got scvError`,
    },
  ])('rejects $name with a contextual TypeError', ({ value, message }) => {
    const received = overTheWire(value);
    const decode = () => decodeBreakerOutcome(received, context);
    expect(decode).toThrow(TypeError);
    expect(decode).toThrow(message);
  });

  it('defaults the error context to the enforcing call', () => {
    expect(() => decodeBreakerOutcome(overTheWire(vec(symbolValue('Unknown'))))).toThrow(
      "breaker.enforce: unknown breaker outcome variant 'Unknown'",
    );
  });
});

describe('Option results', () => {
  const grantMap = mapOf(
    entry('id', u(1)),
    entry('resource', str('vault:main')),
    entry('action', str('withdraw')),
    entry('holder', addr(ACCOUNT)),
    entry('issuer', addr(CONTRACT)),
    entry('expires_at', u(2)),
  );

  it('reads Soroban’s None marker as absent', () => {
    const none = xdr.ScVal.scvLedgerKeyContractInstance();
    expect(isNone(none)).toBe(true);
    expect(asOption(none, 'core.grant', decodeGrant)).toBeNull();
  });

  it('reads a present option', () => {
    expect(isNone(grantMap)).toBe(false);
    expect(asOption(grantMap, 'core.grant', decodeGrant)?.id).toBe(1);
  });
});

describe('contractErrorCode', () => {
  it('reads the u32 a #[contracterror] variant became', () => {
    const error = overTheWire(xdr.ScVal.scvError(xdr.ScError.sceContract(4)));
    expect(contractErrorCode(error)).toBe(4);
  });

  it('is undefined for a value that is not a contract error', () => {
    expect(contractErrorCode(flag(true))).toBeUndefined();
    expect(
      contractErrorCode(
        xdr.ScVal.scvError(xdr.ScError.sceWasmVm(xdr.ScErrorCode.scecInternalError)),
      ),
    ).toBeUndefined();
  });
});

describe('payments decoding', () => {
  const reference = new Uint8Array(32).fill(7);

  it('lifts bytes to scvBytes and reads them back', () => {
    const value = toScVal(bytesArg(reference));
    expect(value.type).toBe('scvBytes');
    expect(asBytes(overTheWire(value), 'bytes')).toEqual(reference);
    expect(() => asBytes(toScVal(stringArg('x')), 'bytes')).toThrow(/expected bytes/);
  });

  it('decodes a Usage struct field by field', () => {
    const usage = mapOf(
      entry('day_bucket', u(12n)),
      entry('day_used', big(10_000_000n)),
      entry('month_bucket', u(2n)),
      entry('month_used', big(20_000_000n)),
    );
    expect(decodePaymentUsage(overTheWire(usage))).toEqual({
      dayBucket: 12,
      dayUsed: 10_000_000n,
      monthBucket: 2,
      monthUsed: 20_000_000n,
    });
    expect(() => decodePaymentUsage(mapOf(entry('day_bucket', u(12n))))).toThrow(
      /missing field 'day_used'/,
    );
  });

  it('decodes a PaymentReceipt struct field by field', () => {
    const receipt = mapOf(
      entry('reference', toScVal(bytesArg(reference))),
      entry('from', addr(ACCOUNT)),
      entry('to', addr(CONTRACT)),
      entry('amount', big(10_000_000n)),
      entry('timestamp', u(1_795_630_238n)),
    );
    expect(decodePaymentReceipt(overTheWire(receipt))).toEqual({
      reference,
      from: ACCOUNT,
      to: CONTRACT,
      amount: 10_000_000n,
      timestamp: 1_795_630_238,
    });
  });

  it('decodes a BridgeReceipt struct field by field', () => {
    const mintRecipient = new Uint8Array(32).fill(3);
    const receipt = mapOf(
      entry('reference', toScVal(bytesArg(reference))),
      entry('from', addr(ACCOUNT)),
      entry('destination_domain', sml(6)),
      entry('mint_recipient', toScVal(bytesArg(mintRecipient))),
      entry('amount', big(10_000_000n)),
      entry('max_fee', big(524_720n)),
      entry('timestamp', u(1_795_630_238n)),
    );
    expect(decodeBridgeReceipt(overTheWire(receipt))).toEqual({
      reference,
      from: ACCOUNT,
      destinationDomain: 6,
      mintRecipient,
      amount: 10_000_000n,
      maxFee: 524_720n,
      timestamp: 1_795_630_238,
    });
    expect(() =>
      decodeBridgeReceipt(mapOf(entry('reference', toScVal(bytesArg(reference))))),
    ).toThrow(/missing field 'from'/);
  });

  it('decodes a remaining pair as (daily, monthly)', () => {
    const remaining = vec(big(90_000_000n), big(980_000_000n));
    expect(decodePaymentRemaining(overTheWire(remaining))).toEqual({
      daily: 90_000_000n,
      monthly: 980_000_000n,
    });
    expect(() => decodePaymentRemaining(vec(big(1n)))).toThrow(
      /expected a \(daily, monthly\) pair/,
    );
  });

  it('decodes a SpendingPolicy struct field by field', () => {
    const policy = mapOf(
      entry('daily_limit', big(100_000_000n)),
      entry('monthly_limit', big(1_000_000_000n)),
      entry('approval_above', big(100_000_000n)),
      entry('approvers', vec(addr(ACCOUNT))),
      entry('approval_threshold', sml(0)),
      entry('allowlist_only', flag(false)),
    );
    expect(decodeSpendingPolicy(overTheWire(policy))).toEqual({
      dailyLimit: 100_000_000n,
      monthlyLimit: 1_000_000_000n,
      approvalAbove: 100_000_000n,
      approvers: [ACCOUNT],
      approvalThreshold: 0,
      allowlistOnly: false,
    });
  });
});
