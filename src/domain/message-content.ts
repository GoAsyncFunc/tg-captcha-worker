import type { TgMessage, TgMessageEntity } from '../telegram/types';

export interface ExtractedMessage {
  text: string;
  links: string[];
  photoUniqueIds: string[];
  largestPhotoFileId: string | null;
  mediaTypes: Set<
    'link' | 'invite' | 'forward' | 'inline' | 'photo' | 'video' | 'gif' | 'file' | 'audio' | 'sticker'
  >;
  hasMedia: boolean;
}

const INVITE_RE = /(?:https?:\/\/)?(?:t\.me|telegram\.me|telegram\.dog)\/(?:\+|joinchat\/)[a-zA-Z0-9_-]+/i;
const URL_RE = /(?:https?:\/\/|www\.)[^\s<>()]+|\b[a-z0-9-]+(?:\.[a-z0-9-]+){1,}\b/i;

function pushEntityLinks(entities: TgMessageEntity[] | undefined, links: string[]): void {
  if (!Array.isArray(entities)) return;
  for (const e of entities) {
    if (e.type === 'text_link' && typeof e.url === 'string' && links.length < 50) {
      links.push(e.url.slice(0, 2048));
    }
  }
}

/**
 * Extracts authored content from a Telegram message including captions, hidden text_links,
 * inline keyboard buttons, polls, checklists, contact cards, and venues.
 * Never walks reply_to_message or caller metadata to avoid false positives.
 */
export function extractModerationContent(message: TgMessage): ExtractedMessage {
  const lines: string[] = [];
  const links: string[] = [];
  const mediaTypes = new Set<
    'link' | 'invite' | 'forward' | 'inline' | 'photo' | 'video' | 'gif' | 'file' | 'audio' | 'sticker'
  >();

  const baseText = message.text || message.caption || '';
  if (baseText) lines.push(baseText);
  pushEntityLinks(message.entities, links);
  pushEntityLinks(message.caption_entities, links);

  // Inline keyboard buttons (commonly used by inline/guest ad bots)
  const rows = message.reply_markup?.inline_keyboard;
  if (Array.isArray(rows)) {
    for (const row of rows.slice(0, 20)) {
      if (!Array.isArray(row)) continue;
      for (const btn of row.slice(0, 8)) {
        if (typeof btn.text === 'string' && btn.text.trim()) {
          lines.push(btn.text.slice(0, 200));
        }
        if (typeof btn.url === 'string' && links.length < 50) {
          links.push(btn.url.slice(0, 2048));
        }
      }
    }
  }

  // Polls
  if (message.poll) {
    if (message.poll.question) lines.push(message.poll.question.slice(0, 500));
    pushEntityLinks(message.poll.question_entities, links);
    for (const opt of (message.poll.options || []).slice(0, 20)) {
      if (opt.text) lines.push(opt.text.slice(0, 200));
      pushEntityLinks(opt.text_entities, links);
    }
    if (message.poll.explanation) lines.push(message.poll.explanation.slice(0, 500));
    pushEntityLinks(message.poll.explanation_entities, links);
  }

  // Checklists
  if (message.checklist) {
    if (message.checklist.title) lines.push(message.checklist.title.slice(0, 500));
    pushEntityLinks(message.checklist.title_entities, links);
    for (const task of (message.checklist.tasks || []).slice(0, 50)) {
      if (task.text) lines.push(task.text.slice(0, 500));
      pushEntityLinks(task.text_entities, links);
    }
  }

  // Contacts
  if (message.contact) {
    const contactText = [message.contact.first_name, message.contact.last_name, message.contact.phone_number]
      .filter(Boolean)
      .join(' ');
    if (contactText) lines.push(contactText.slice(0, 300));
  }

  // Venues
  if (message.venue) {
    const venueText = [
      message.venue.title ? `地点：${message.venue.title.slice(0, 200)}` : '',
      message.venue.address ? message.venue.address.slice(0, 300) : '',
    ]
      .filter(Boolean)
      .join(' ');
    if (venueText) lines.push(venueText);
  }

  const combinedText = lines.filter(Boolean).join('\n');

  // Media & lock signals
  const photoUniqueIds: string[] = [];
  let largestPhotoFileId: string | null = null;
  if (Array.isArray(message.photo) && message.photo.length > 0) {
    mediaTypes.add('photo');
    for (const p of message.photo) {
      if (p.file_unique_id) photoUniqueIds.push(p.file_unique_id);
    }
    // Prefer medium-sized photo (~<=1MB) for OCR efficiency
    const preferred =
      message.photo.find((p) => p.width >= 600 && (p.file_size ?? 0) <= 1_000_000) ??
      message.photo[message.photo.length - 1]!;
    largestPhotoFileId = preferred.file_id;
  }
  if (message.video || message.video_note) mediaTypes.add('video');
  if (message.animation) mediaTypes.add('gif');
  if (message.document) mediaTypes.add('file');
  if (message.audio || message.voice) mediaTypes.add('audio');
  if (message.sticker) mediaTypes.add('sticker');
  if (message.forward_origin || message.forward_date) mediaTypes.add('forward');
  if (message.via_bot) mediaTypes.add('inline');

  const allLinkCandidates = [combinedText, ...links];
  if (allLinkCandidates.some((s) => INVITE_RE.test(s))) {
    mediaTypes.add('invite');
    mediaTypes.add('link');
  } else if (links.length > 0 || URL_RE.test(combinedText)) {
    mediaTypes.add('link');
  }

  const hasMedia =
    mediaTypes.has('photo') ||
    mediaTypes.has('video') ||
    mediaTypes.has('gif') ||
    mediaTypes.has('file') ||
    mediaTypes.has('audio') ||
    mediaTypes.has('sticker');

  return {
    text: combinedText,
    links,
    photoUniqueIds,
    largestPhotoFileId,
    mediaTypes,
    hasMedia,
  };
}
