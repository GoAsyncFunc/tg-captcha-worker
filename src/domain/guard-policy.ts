import type { GuestBotMode } from '../types';

export const CONTENT_LOCK_TYPES = [
  'link',
  'invite',
  'forward',
  'inline',
  'photo',
  'video',
  'gif',
  'file',
  'audio',
  'sticker',
] as const;

export type ContentLockType = (typeof CONTENT_LOCK_TYPES)[number];

export interface WelcomeButton {
  text: string;
  url: string;
}

export interface ScheduledAnnouncement {
  id: string;
  time: string; // HH:MM (Beijing time UTC+8)
  text: string;
  enabled: boolean;
}

export interface GuardPolicy {
  // Core anti-ad switches
  ad_guard_enabled: boolean;
  cas_enabled: boolean;
  profile_check_enabled: boolean;
  vps_preset_enabled: boolean;
  guest_bot_mode: GuestBotMode;

  // Extended verification option (for 'channel' and 'choice' modes)
  verification_channel: string;

  // Warnings & flood
  warn_threshold: number;
  mute_minutes: number;
  repeat_threshold: number;
  flood_threshold: number;

  // New-member guard window after verification
  new_member_minutes: number;
  new_member_link_guard: boolean;
  new_member_link_minutes: number;
  new_member_media_guard: boolean;
  new_member_media_minutes: number;

  // Content locks
  content_locks: Partial<Record<ContentLockType, boolean>>;

  // Workers AI & OCR
  ai_review_enabled: boolean;
  ai_review_max_per_hour: number;
  ai_group_topic: string;
  ocr_enabled: boolean;
  ocr_max_per_hour: number;

  // Welcome & rules
  welcome_enabled: boolean;
  welcome_message: string;
  welcome_buttons: WelcomeButton[];
  welcome_delete_minutes: number;
  rules_message: string;

  // Quiet hours (Beijing time HH:MM)
  quiet_enabled: boolean;
  quiet_start: string;
  quiet_end: string;
  quiet_notify: boolean;

  // Raid emergency protection
  raid_auto_enabled: boolean;
  raid_join_limit: number;
  raid_duration_minutes: number;

  // Scheduled announcements (up to 10)
  announcements: ScheduledAnnouncement[];
}

export const DEFAULT_GUARD_POLICY: GuardPolicy = {
  ad_guard_enabled: true,
  cas_enabled: true,
  profile_check_enabled: true,
  vps_preset_enabled: false,
  guest_bot_mode: 'block_all',
  verification_channel: '',
  warn_threshold: 3,
  mute_minutes: 10,
  repeat_threshold: 3,
  flood_threshold: 8,
  new_member_minutes: 10,
  new_member_link_guard: true,
  new_member_link_minutes: 30,
  new_member_media_guard: false,
  new_member_media_minutes: 30,
  content_locks: {},
  ai_review_enabled: false,
  ai_review_max_per_hour: 20,
  ai_group_topic: '综合交流群',
  ocr_enabled: false,
  ocr_max_per_hour: 30,
  welcome_enabled: false,
  welcome_message: '👋 欢迎 {name} 加入 **{group}**！',
  welcome_buttons: [],
  welcome_delete_minutes: 10,
  rules_message: '',
  quiet_enabled: false,
  quiet_start: '00:00',
  quiet_end: '08:00',
  quiet_notify: true,
  raid_auto_enabled: true,
  raid_join_limit: 6,
  raid_duration_minutes: 30,
  announcements: [],
};

export class GuardPolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GuardPolicyError';
  }
}

const HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

function checkInt(val: unknown, name: string, min: number, max: number): number {
  if (typeof val !== 'number' || !Number.isInteger(val) || val < min || val > max) {
    throw new GuardPolicyError(`${name} 必须为 ${min} 到 ${max} 的整数`);
  }
  return val;
}

function checkBool(val: unknown, name: string): boolean {
  if (typeof val !== 'boolean') {
    throw new GuardPolicyError(`${name} 必须为布尔值`);
  }
  return val;
}

export function validateGuardPolicyPatch(input: unknown, base: GuardPolicy): GuardPolicy {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new GuardPolicyError('请求体必须为 JSON 对象');
  }
  const obj = input as Record<string, unknown>;
  const next: GuardPolicy = {
    ...base,
    content_locks: { ...base.content_locks },
    welcome_buttons: [...base.welcome_buttons],
    announcements: [...base.announcements],
  };

  for (const key of [
    'ad_guard_enabled',
    'cas_enabled',
    'profile_check_enabled',
    'vps_preset_enabled',
    'new_member_link_guard',
    'new_member_media_guard',
    'ai_review_enabled',
    'ocr_enabled',
    'welcome_enabled',
    'quiet_enabled',
    'quiet_notify',
    'raid_auto_enabled',
  ] as const) {
    if (obj[key] !== undefined) {
      next[key] = checkBool(obj[key], key);
    }
  }

  if (obj.guest_bot_mode !== undefined) {
    if (obj.guest_bot_mode !== 'block_all' && obj.guest_bot_mode !== 'filter_only' && obj.guest_bot_mode !== 'off') {
      throw new GuardPolicyError('guest_bot_mode 必须为 block_all、filter_only 或 off');
    }
    next.guest_bot_mode = obj.guest_bot_mode;
  }

  if (obj.verification_channel !== undefined) {
    if (typeof obj.verification_channel !== 'string') {
      throw new GuardPolicyError('verification_channel 必须为字符串');
    }
    const ch = obj.verification_channel.trim();
    if (ch && !/^@[a-zA-Z][a-zA-Z0-9_]{3,31}$/.test(ch)) {
      throw new GuardPolicyError('verification_channel 格式须为 @channel_username');
    }
    next.verification_channel = ch;
  }

  if (obj.warn_threshold !== undefined) next.warn_threshold = checkInt(obj.warn_threshold, 'warn_threshold', 1, 20);
  if (obj.mute_minutes !== undefined) next.mute_minutes = checkInt(obj.mute_minutes, 'mute_minutes', 1, 10080);
  if (obj.repeat_threshold !== undefined) next.repeat_threshold = checkInt(obj.repeat_threshold, 'repeat_threshold', 2, 20);
  if (obj.flood_threshold !== undefined) next.flood_threshold = checkInt(obj.flood_threshold, 'flood_threshold', 3, 50);
  if (obj.new_member_minutes !== undefined) next.new_member_minutes = checkInt(obj.new_member_minutes, 'new_member_minutes', 0, 1440);
  if (obj.new_member_link_minutes !== undefined) next.new_member_link_minutes = checkInt(obj.new_member_link_minutes, 'new_member_link_minutes', 1, 1440);
  if (obj.new_member_media_minutes !== undefined) next.new_member_media_minutes = checkInt(obj.new_member_media_minutes, 'new_member_media_minutes', 1, 1440);
  if (obj.ai_review_max_per_hour !== undefined) next.ai_review_max_per_hour = checkInt(obj.ai_review_max_per_hour, 'ai_review_max_per_hour', 1, 200);
  if (obj.ocr_max_per_hour !== undefined) next.ocr_max_per_hour = checkInt(obj.ocr_max_per_hour, 'ocr_max_per_hour', 1, 200);
  if (obj.welcome_delete_minutes !== undefined) next.welcome_delete_minutes = checkInt(obj.welcome_delete_minutes, 'welcome_delete_minutes', 0, 1440);
  if (obj.raid_join_limit !== undefined) next.raid_join_limit = checkInt(obj.raid_join_limit, 'raid_join_limit', 3, 100);
  if (obj.raid_duration_minutes !== undefined) next.raid_duration_minutes = checkInt(obj.raid_duration_minutes, 'raid_duration_minutes', 5, 120);

  if (obj.ai_group_topic !== undefined) {
    if (typeof obj.ai_group_topic !== 'string' || obj.ai_group_topic.length > 200) {
      throw new GuardPolicyError('ai_group_topic 不能超过 200 字');
    }
    next.ai_group_topic = obj.ai_group_topic.trim() || '综合交流群';
  }
  if (obj.welcome_message !== undefined) {
    if (typeof obj.welcome_message !== 'string' || obj.welcome_message.length > 1000) {
      throw new GuardPolicyError('welcome_message 不能超过 1000 字');
    }
    next.welcome_message = obj.welcome_message.trim();
  }
  if (obj.rules_message !== undefined) {
    if (typeof obj.rules_message !== 'string' || obj.rules_message.length > 3000) {
      throw new GuardPolicyError('rules_message 不能超过 3000 字');
    }
    next.rules_message = obj.rules_message.trim();
  }
  if (obj.quiet_start !== undefined) {
    if (typeof obj.quiet_start !== 'string' || !HHMM_RE.test(obj.quiet_start)) {
      throw new GuardPolicyError('quiet_start 格式须为 HH:MM');
    }
    next.quiet_start = obj.quiet_start;
  }
  if (obj.quiet_end !== undefined) {
    if (typeof obj.quiet_end !== 'string' || !HHMM_RE.test(obj.quiet_end)) {
      throw new GuardPolicyError('quiet_end 格式须为 HH:MM');
    }
    next.quiet_end = obj.quiet_end;
  }

  if (obj.content_locks !== undefined) {
    if (!obj.content_locks || typeof obj.content_locks !== 'object' || Array.isArray(obj.content_locks)) {
      throw new GuardPolicyError('content_locks 必须为对象');
    }
    const validLocks = new Set<string>(CONTENT_LOCK_TYPES);
    const cleaned: Partial<Record<ContentLockType, boolean>> = {};
    for (const [k, v] of Object.entries(obj.content_locks as Record<string, unknown>)) {
      if (!validLocks.has(k)) throw new GuardPolicyError(`未知内容锁类型: ${k}`);
      if (typeof v !== 'boolean') throw new GuardPolicyError(`content_locks.${k} 必须为布尔值`);
      if (v) cleaned[k as ContentLockType] = true;
    }
    next.content_locks = cleaned;
  }

  if (obj.welcome_buttons !== undefined) {
    if (!Array.isArray(obj.welcome_buttons) || obj.welcome_buttons.length > 8) {
      throw new GuardPolicyError('welcome_buttons 最多 8 个按钮');
    }
    next.welcome_buttons = obj.welcome_buttons.map((item, idx) => {
      if (!item || typeof item !== 'object') throw new GuardPolicyError(`welcome_buttons[${idx}] 格式无效`);
      const rec = item as Record<string, unknown>;
      const text = typeof rec.text === 'string' ? rec.text.trim() : '';
      const url = typeof rec.url === 'string' ? rec.url.trim() : '';
      if (!text || text.length > 64 || !/^https?:\/\//i.test(url)) {
        throw new GuardPolicyError(`welcome_buttons[${idx}] 需要有效文字和 https 链接`);
      }
      return { text, url };
    });
  }

  if (obj.announcements !== undefined) {
    if (!Array.isArray(obj.announcements) || obj.announcements.length > 10) {
      throw new GuardPolicyError('announcements 最多 10 条');
    }
    next.announcements = obj.announcements.map((item, idx) => {
      if (!item || typeof item !== 'object') throw new GuardPolicyError(`announcements[${idx}] 格式无效`);
      const rec = item as Record<string, unknown>;
      const time = typeof rec.time === 'string' ? rec.time.trim() : '';
      const text = typeof rec.text === 'string' ? rec.text.trim() : '';
      if (!HHMM_RE.test(time) || !text || text.length > 2000) {
        throw new GuardPolicyError(`announcements[${idx}] 需要有效时间(HH:MM)和不超过 2000 字的内容`);
      }
      const id = typeof rec.id === 'string' && /^[a-zA-Z0-9_-]{4,40}$/.test(rec.id) ? rec.id : crypto.randomUUID();
      return { id, time, text, enabled: rec.enabled !== false };
    });
  }

  return next;
}
