import type { ChallengeType, FailedAction, GroupOverrides, GroupPolicy } from '../types';

export const DEFAULT_POLICY: GroupPolicy = {
  challenge_timeout: 60,
  challenge_timeout_action: 'kick',
  challenge_failed_action: 'kick',
  challenge_type: 'math',
  delete_passed_challenge: true,
  delete_passed_challenge_interval: 15,
  delete_failed_challenge: true,
  delete_failed_challenge_interval: 15,
  enable_global_blacklist: true,
  enable_ip_reputation: true,
  block_guest_bots: true,
  global_timeout_user_blacklist_remove: 600,
};

const VALID_CHALLENGE_TYPES = new Set<ChallengeType>(['math', 'recaptcha', 'channel', 'choice']);
const VALID_FAILED_ACTIONS = new Set<FailedAction>(['kick', 'ban']);

export class PolicyValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PolicyValidationError';
  }
}

export function validateGroupOverrides(input: unknown): GroupOverrides {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new PolicyValidationError('请求体必须为 JSON 对象');
  }
  const obj = input as Record<string, unknown>;
  const allowedKeys = new Set([
    'challenge_timeout',
    'challenge_timeout_action',
    'challenge_failed_action',
    'challenge_type',
    'enable_global_blacklist',
    'enable_ip_reputation',
    'block_guest_bots',
  ]);
  for (const key of Object.keys(obj)) {
    if (!allowedKeys.has(key)) {
      throw new PolicyValidationError(`未知字段: ${key}`);
    }
  }

  const timeout = obj.challenge_timeout;
  if (typeof timeout !== 'number' || !Number.isInteger(timeout) || timeout <= 0 || timeout > 3600) {
    throw new PolicyValidationError('challenge_timeout 必须为 1 到 3600 的整数');
  }

  const timeoutAction = obj.challenge_timeout_action;
  if (typeof timeoutAction !== 'string' || !VALID_FAILED_ACTIONS.has(timeoutAction as FailedAction)) {
    throw new PolicyValidationError('challenge_timeout_action 必须为 kick 或 ban');
  }

  const failedAction = obj.challenge_failed_action;
  if (typeof failedAction !== 'string' || !VALID_FAILED_ACTIONS.has(failedAction as FailedAction)) {
    throw new PolicyValidationError('challenge_failed_action 必须为 kick 或 ban');
  }

  const challengeType = obj.challenge_type;
  if (typeof challengeType !== 'string' || !VALID_CHALLENGE_TYPES.has(challengeType as ChallengeType)) {
    throw new PolicyValidationError('challenge_type 必须为 math 或 recaptcha');
  }

  const enableGlobalBlacklist = obj.enable_global_blacklist;
  if (typeof enableGlobalBlacklist !== 'boolean') {
    throw new PolicyValidationError('enable_global_blacklist 必须为布尔值');
  }

  const enableIpReputation = obj.enable_ip_reputation ?? true;
  if (typeof enableIpReputation !== 'boolean') {
    throw new PolicyValidationError('enable_ip_reputation 必须为布尔值');
  }

  const blockGuestBots = obj.block_guest_bots ?? true;
  if (typeof blockGuestBots !== 'boolean') {
    throw new PolicyValidationError('block_guest_bots 必须为布尔值');
  }

  return {
    challenge_timeout: timeout,
    challenge_timeout_action: timeoutAction as FailedAction,
    challenge_failed_action: failedAction as FailedAction,
    challenge_type: challengeType as ChallengeType,
    enable_global_blacklist: enableGlobalBlacklist,
    enable_ip_reputation: enableIpReputation,
    block_guest_bots: blockGuestBots,
  };
}

export function validateGlobalDefaultsPatch(input: unknown, base: GroupPolicy): GroupPolicy {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new PolicyValidationError('请求体必须为 JSON 对象');
  }
  const obj = input as Record<string, unknown>;
  const next: GroupPolicy = { ...base };

  if (obj.challenge_timeout !== undefined) {
    if (
      typeof obj.challenge_timeout !== 'number' ||
      !Number.isInteger(obj.challenge_timeout) ||
      obj.challenge_timeout <= 0 ||
      obj.challenge_timeout > 3600
    ) {
      throw new PolicyValidationError('challenge_timeout 必须为 1 到 3600 的整数');
    }
    next.challenge_timeout = obj.challenge_timeout;
  }
  if (obj.challenge_timeout_action !== undefined) {
    if (
      typeof obj.challenge_timeout_action !== 'string' ||
      !VALID_FAILED_ACTIONS.has(obj.challenge_timeout_action as FailedAction)
    ) {
      throw new PolicyValidationError('challenge_timeout_action 必须为 kick 或 ban');
    }
    next.challenge_timeout_action = obj.challenge_timeout_action as FailedAction;
  }
  if (obj.challenge_failed_action !== undefined) {
    if (
      typeof obj.challenge_failed_action !== 'string' ||
      !VALID_FAILED_ACTIONS.has(obj.challenge_failed_action as FailedAction)
    ) {
      throw new PolicyValidationError('challenge_failed_action 必须为 kick 或 ban');
    }
    next.challenge_failed_action = obj.challenge_failed_action as FailedAction;
  }
  if (obj.challenge_type !== undefined) {
    if (
      typeof obj.challenge_type !== 'string' ||
      !VALID_CHALLENGE_TYPES.has(obj.challenge_type as ChallengeType)
    ) {
      throw new PolicyValidationError('challenge_type 必须为 math 或 recaptcha');
    }
    next.challenge_type = obj.challenge_type as ChallengeType;
  }
  for (const boolKey of [
    'delete_passed_challenge',
    'delete_failed_challenge',
    'enable_global_blacklist',
    'enable_ip_reputation',
    'block_guest_bots',
  ] as const) {
    if (obj[boolKey] !== undefined) {
      if (typeof obj[boolKey] !== 'boolean') {
        throw new PolicyValidationError(`${boolKey} 必须为布尔值`);
      }
      next[boolKey] = obj[boolKey];
    }
  }
  for (const intKey of [
    'delete_passed_challenge_interval',
    'delete_failed_challenge_interval',
    'global_timeout_user_blacklist_remove',
  ] as const) {
    if (obj[intKey] !== undefined) {
      const val = obj[intKey];
      if (typeof val !== 'number' || !Number.isInteger(val) || val <= 0 || val > 86400 * 30) {
        throw new PolicyValidationError(`${intKey} 必须为正整数`);
      }
      next[intKey] = val;
    }
  }

  return next;
}

export function mergePolicy(defaults: GroupPolicy, overrides: GroupOverrides | null): GroupPolicy {
  if (!overrides) return { ...defaults };
  return {
    ...defaults,
    challenge_timeout: overrides.challenge_timeout,
    challenge_timeout_action: overrides.challenge_timeout_action,
    challenge_failed_action: overrides.challenge_failed_action,
    challenge_type: overrides.challenge_type,
    enable_global_blacklist: overrides.enable_global_blacklist,
    enable_ip_reputation: overrides.enable_ip_reputation,
    block_guest_bots: overrides.block_guest_bots,
  };
}

export function toOverridesPayload(policy: GroupPolicy): GroupOverrides {
  return {
    challenge_timeout: policy.challenge_timeout,
    challenge_timeout_action: policy.challenge_timeout_action,
    challenge_failed_action: policy.challenge_failed_action,
    challenge_type: policy.challenge_type,
    enable_global_blacklist: policy.enable_global_blacklist,
    enable_ip_reputation: policy.enable_ip_reputation,
    block_guest_bots: policy.block_guest_bots,
  };
}
