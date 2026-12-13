import { describe, expect, it } from 'vitest';
import {
  DEFAULT_POLICY,
  mergePolicy,
  PolicyValidationError,
  validateGlobalDefaultsPatch,
  validateGroupOverrides,
} from '../../src/domain/policy';

describe('policy domain', () => {
  it('validates group overrides strictly', () => {
    const valid = validateGroupOverrides({
      challenge_timeout: 120,
      challenge_timeout_action: 'ban',
      challenge_failed_action: 'kick',
      challenge_type: 'math',
      enable_global_blacklist: false,
      enable_ip_reputation: true,
      block_guest_bots: false,
    });
    expect(valid.challenge_timeout).toBe(120);
    expect(valid.challenge_type).toBe('math');

    const merged = mergePolicy(DEFAULT_POLICY, valid);
    expect(merged.challenge_timeout).toBe(120);
    expect(merged.delete_passed_challenge).toBe(DEFAULT_POLICY.delete_passed_challenge);

    expect(() =>
      validateGroupOverrides({
        ...valid,
        extra_field: true,
      }),
    ).toThrow(PolicyValidationError);

    expect(() =>
      validateGroupOverrides({
        ...valid,
        challenge_timeout: 0,
      }),
    ).toThrow(PolicyValidationError);

    expect(() =>
      validateGroupOverrides({
        ...valid,
        challenge_type: 'invalid',
      }),
    ).toThrow(PolicyValidationError);
  });

  it('patches global defaults safely', () => {
    const patched = validateGlobalDefaultsPatch(
      { challenge_timeout: 90, global_timeout_user_blacklist_remove: 1800 },
      DEFAULT_POLICY,
    );
    expect(patched.challenge_timeout).toBe(90);
    expect(patched.global_timeout_user_blacklist_remove).toBe(1800);
    expect(patched.challenge_type).toBe('recaptcha');
  });
});
