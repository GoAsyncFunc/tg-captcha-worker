export type ChallengeType = 'math' | 'recaptcha';
export type FailedAction = 'kick' | 'ban';
export type ChallengeKind = 'math' | 'turnstile' | 'auto_kick';
export type RecaptchaLogAction = 'PageVisit' | 'Failed' | 'Passed' | 'Blocked';
export type IpRuleKind = 'cidr' | 'asn';

export interface GroupPolicy {
  challenge_timeout: number;
  challenge_timeout_action: FailedAction;
  challenge_failed_action: FailedAction;
  challenge_type: ChallengeType;
  delete_passed_challenge: boolean;
  delete_passed_challenge_interval: number;
  delete_failed_challenge: boolean;
  delete_failed_challenge_interval: number;
  enable_global_blacklist: boolean;
  enable_ip_reputation: boolean;
  block_guest_bots: boolean;
  global_timeout_user_blacklist_remove: number;
}

export interface GroupOverrides {
  challenge_timeout: number;
  challenge_timeout_action: FailedAction;
  challenge_failed_action: FailedAction;
  challenge_type: ChallengeType;
  enable_global_blacklist: boolean;
  enable_ip_reputation: boolean;
  block_guest_bots: boolean;
}

export interface ChallengeSession {
  key: string;
  kind: ChallengeKind;
  chatId: number;
  userId: number;
  chatTitle: string;
  messageId: number | null;
  answer: number | null;
  turnstileId: string | null;
  joinRequest: boolean;
  username: string | null;
  firstName: string | null;
  lastName: string | null;
  expiresAt: number;
}

export interface BlacklistRecord {
  userId: number;
  lastAttempt: number;
  attemptCount: number;
  createdAt: number;
  updatedAt: number;
}

export interface IpBlockRecord {
  id: number;
  kind: IpRuleKind;
  value: string;
  note: string;
  createdBy: number | null;
  createdAt: number;
  hits: number;
  lastHitAt: number | null;
}

export interface RecaptchaLogRecord {
  id: number;
  groupId: number;
  userId: number;
  challengeId: string;
  ipAddr: string;
  asn: number | null;
  asOrg: string | null;
  location: string | null;
  userAgent: string;
  action: RecaptchaLogAction;
  createdAt: number;
  updatedAt: number;
}

export interface MemberRights {
  isAdmin: boolean;
  canDeleteMessages: boolean;
  canRestrictMembers: boolean;
  canConfigure: boolean;
}
