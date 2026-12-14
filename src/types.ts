export type ChallengeType = 'math' | 'recaptcha' | 'channel' | 'choice';
export type FailedAction = 'kick' | 'ban';
export type ChallengeKind = 'math' | 'turnstile' | 'channel' | 'choice' | 'auto_kick';
export type GuestBotMode = 'block_all' | 'filter_only' | 'off';
export type RecaptchaLogAction = 'PageVisit' | 'Failed' | 'Passed' | 'Blocked';
export type IpRuleKind = 'cidr' | 'asn';
export type SampleKind = 'text' | 'domain' | 'photo';
export type SampleStatus = 'pending' | 'active' | 'disabled';
export type CaseVerdict = 'advertisement' | 'normal';
export type AppealStatus = 'pending' | 'approved' | 'rejected';

export interface AdSampleRecord {
  id: number;
  kind: SampleKind;
  value: string;
  label: string;
  status: SampleStatus;
  createdBy: number | null;
  createdAt: number;
  reviewedAt: number | null;
  hits: number;
}

export interface ReviewCaseRecord {
  id: number;
  verdict: CaseVerdict;
  textRedacted: string;
  compact: string;
  sourceChatId: number | null;
  createdBy: number | null;
  createdAt: number;
}

export interface FederationGroupState {
  chatId: number;
  status: 'pending' | 'retrying' | 'success' | 'failed' | 'cancelled' | 'skipped';
  owned: boolean;
  error?: string;
  undoStatus?: 'pending' | 'success' | 'failed' | 'skipped';
  undoError?: string;
}

export interface FederationCaseRecord {
  id: string;
  userId: number;
  sourceChatId: number;
  sampleIds: number[];
  reason: string;
  messageExcerpt: string;
  reversed: boolean;
  groups: FederationGroupState[];
  createdAt: number;
  updatedAt: number;
}

export interface AppealRecord {
  id: string;
  userId: number;
  chatId: number;
  banAction: string;
  reasonText: string;
  status: AppealStatus;
  handledBy: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface AdminAuditRecord {
  id: number;
  actorId: number;
  operation: string;
  target: string;
  diff: Record<string, unknown>;
  status: string;
  createdAt: number;
}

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
