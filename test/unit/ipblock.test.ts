import { describe, expect, it } from 'vitest';
import {
  describeRule,
  IpRuleError,
  lookupAsnViaDoh,
  matchIpBlockRules,
  parseCidr,
  parseIp,
  parseIpBlockRule,
} from '../../src/domain/ipblock';
import type { IpBlockRecord } from '../../src/types';

function makeRule(id: number, kind: 'cidr' | 'asn', value: string): IpBlockRecord {
  return {
    id,
    kind,
    value,
    note: '',
    createdBy: 1,
    createdAt: Date.now(),
    hits: 0,
    lastHitAt: null,
  };
}

describe('ipblock domain', () => {
  it('parses and canonicalizes IPv4 and IPv6 addresses', () => {
    expect(parseIp('108.187.4.79')?.canonical).toBe('108.187.4.79');
    expect(parseIp('2001:0db8:0000:0000:0000:0000:0000:0001')?.canonical).toBe('2001:db8::1');
    expect(parseIp('::ffff:192.0.2.1')?.version).toBe(6);
    expect(parseIp('999.1.1.1')).toBeNull();
    expect(parseIp('01.2.3.4')).toBeNull();
    expect(parseIp('not-an-ip')).toBeNull();
  });

  it('normalizes CIDR rules and enforces minimum prefix lengths', () => {
    expect(parseIpBlockRule('108.187.4.79/24')).toEqual({ kind: 'cidr', value: '108.187.4.0/24' });
    expect(parseIpBlockRule('108.187.4.79')).toEqual({ kind: 'cidr', value: '108.187.4.79/32' });
    expect(parseIpBlockRule('2001:db8:abcd::1/48')).toEqual({ kind: 'cidr', value: '2001:db8:abcd::/48' });
    expect(parseIpBlockRule('AS138995')).toEqual({ kind: 'asn', value: '138995' });
    expect(parseIpBlockRule('as64512')).toEqual({ kind: 'asn', value: '64512' });
    expect(parseIpBlockRule('13335')).toEqual({ kind: 'asn', value: '13335' });

    expect(() => parseIpBlockRule('10.0.0.0/8')).toThrow(IpRuleError);
    expect(() => parseIpBlockRule('10.0.0.0/15')).toThrow(IpRuleError);
    expect(parseIpBlockRule('10.1.0.0/16')).toEqual({ kind: 'cidr', value: '10.1.0.0/16' });

    expect(() => parseIpBlockRule('2001:db8::/31')).toThrow(IpRuleError);
    expect(parseIpBlockRule('2001:db8::/32')).toEqual({ kind: 'cidr', value: '2001:db8::/32' });
    expect(() => parseIpBlockRule('')).toThrow(IpRuleError);
    expect(() => parseIpBlockRule('AS0')).toThrow(IpRuleError);
  });

  it('matches CIDR before ASN and supports IPv6 CIDRs', () => {
    const rules = [
      makeRule(1, 'asn', '138995'),
      makeRule(2, 'cidr', '108.187.4.0/24'),
      makeRule(3, 'cidr', '2001:db8:1::/48'),
    ];

    expect(matchIpBlockRules('108.187.4.99', 138995, rules)?.id).toBe(2);
    expect(matchIpBlockRules('108.187.5.1', 138995, rules)?.id).toBe(1);
    expect(matchIpBlockRules('108.187.5.1', 13335, rules)).toBeNull();
    expect(matchIpBlockRules('2001:db8:1:ffff::42', null, rules)?.id).toBe(3);
    expect(matchIpBlockRules('2001:db8:2::1', null, rules)).toBeNull();
    expect(describeRule(rules[0]!)).toBe('AS138995');
    expect(describeRule(rules[1]!)).toBe('108.187.4.0/24');
    expect(parseCidr('1.2.3.4/33')).toBeNull();
  });

  it('parses Team Cymru DoH TXT responses for ASN lookup', async () => {
    const fakeFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('origin.asn.cymru.com')) {
        return new Response(
          JSON.stringify({ Answer: [{ data: '"13335 | 1.1.1.0/24 | AU | apnic | 2011-08-11"' }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({ Answer: [{ data: '"13335 | US | arin | 2010-07-14 | CLOUDFLARENET, US"' }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };

    const info = await lookupAsnViaDoh('1.1.1.1', fakeFetch);
    expect(info).toEqual({ number: 13335, organization: 'CLOUDFLARENET, US' });
  });
});
