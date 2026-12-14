import type {
  TgBotCommand,
  TgChat,
  TgChatMember,
  TgChatPermissions,
  TgMessage,
  TgReplyMarkup,
} from './types';

export class TelegramApiError extends Error {
  readonly method: string;
  readonly statusCode: number;
  readonly description: string;
  readonly retryAfter: number | null;

  constructor(method: string, statusCode: number, description: string, retryAfter: number | null = null) {
    super(`Telegram API ${method} failed (${statusCode}): ${description}`);
    this.name = 'TelegramApiError';
    this.method = method;
    this.statusCode = statusCode;
    this.description = description;
    this.retryAfter = retryAfter;
  }

  get isPermissionError(): boolean {
    const desc = this.description.toLowerCase();
    return (
      this.statusCode === 403 ||
      desc.includes('not enough rights') ||
      desc.includes('chat_admin_required') ||
      desc.includes('need administrator rights') ||
      desc.includes('can\'t restrict') ||
      desc.includes('can\'t remove') ||
      desc.includes('message can\'t be deleted')
    );
  }

  get isMessageNotModified(): boolean {
    return this.description.toLowerCase().includes('message is not modified');
  }

  get isUserBlocked(): boolean {
    const desc = this.description.toLowerCase();
    return (
      this.statusCode === 403 &&
      (desc.includes('bot was blocked') || desc.includes('user is deactivated') || desc.includes('can\'t initiate'))
    );
  }

  get isChatUnavailable(): boolean {
    const desc = this.description.toLowerCase();
    return (
      desc.includes('chat not found') ||
      desc.includes('bot was kicked') ||
      desc.includes('bot is not a member') ||
      desc.includes('group chat was upgraded') ||
      desc.includes('channel_private')
    );
  }
}

interface TelegramResponse<T> {
  ok: boolean;
  result?: T;
  error_code?: number;
  description?: string;
  parameters?: { retry_after?: number };
}

export class TelegramClient {
  private readonly token: string;
  private readonly apiBase: string;
  private readonly fetcher: typeof fetch;

  constructor(token: string, apiBase = 'https://api.telegram.org', fetcher: typeof fetch = (input, init) => fetch(input, init)) {
    this.token = token;
    this.apiBase = apiBase.replace(/\/+$/, '');
    this.fetcher = fetcher;
  }

  async call<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const url = `${this.apiBase}/bot${this.token}/${method}`;
    const body = JSON.stringify(params);

    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await this.fetcher(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
      });

      let payload: TelegramResponse<T>;
      try {
        payload = (await response.json()) as TelegramResponse<T>;
      } catch {
        throw new TelegramApiError(method, response.status, `Invalid JSON response (HTTP ${response.status})`);
      }

      if (payload.ok) {
        return payload.result as T;
      }

      const code = payload.error_code ?? response.status;
      const desc = payload.description ?? response.statusText ?? 'Unknown error';
      const retryAfter = payload.parameters?.retry_after ?? null;

      if (code === 429 && retryAfter !== null && retryAfter <= 5 && attempt === 0) {
        await new Promise((resolve) => setTimeout(resolve, retryAfter * 1000));
        continue;
      }

      throw new TelegramApiError(method, code, desc, retryAfter);
    }

    throw new TelegramApiError(method, 500, 'Exhausted retries');
  }

  sendMessage(
    chatId: number,
    text: string,
    options: {
      parse_mode?: 'HTML' | 'MarkdownV2';
      reply_markup?: TgReplyMarkup;
      reply_parameters?: { message_id: number; allow_sending_without_reply?: boolean };
      link_preview_options?: { is_disabled?: boolean };
    } = {},
  ): Promise<TgMessage> {
    return this.call<TgMessage>('sendMessage', {
      chat_id: chatId,
      text,
      ...options,
    });
  }

  editMessageText(
    chatId: number,
    messageId: number,
    text: string,
    options: {
      parse_mode?: 'HTML' | 'MarkdownV2';
      reply_markup?: TgReplyMarkup;
      link_preview_options?: { is_disabled?: boolean };
    } = {},
  ): Promise<TgMessage | boolean> {
    return this.call<TgMessage | boolean>('editMessageText', {
      chat_id: chatId,
      message_id: messageId,
      text,
      ...options,
    });
  }

  deleteMessage(chatId: number, messageId: number): Promise<boolean> {
    return this.call<boolean>('deleteMessage', {
      chat_id: chatId,
      message_id: messageId,
    });
  }

  async deleteMessages(chatId: number, messageIds: number[]): Promise<boolean> {
    const unique = [...new Set(messageIds)];
    if (unique.length === 0) return true;
    if (unique.length === 1) {
      return this.deleteMessage(chatId, unique[0]!);
    }
    try {
      return await this.call<boolean>('deleteMessages', {
        chat_id: chatId,
        message_ids: unique,
      });
    } catch {
      let ok = false;
      for (const id of unique) {
        try {
          await this.deleteMessage(chatId, id);
          ok = true;
        } catch {
          // Ignore individual failures when falling back
        }
      }
      return ok;
    }
  }

  restrictChatMember(
    chatId: number,
    userId: number,
    permissions: TgChatPermissions,
    options: { use_independent_chat_permissions?: boolean; until_date?: number } = {},
  ): Promise<boolean> {
    return this.call<boolean>('restrictChatMember', {
      chat_id: chatId,
      user_id: userId,
      permissions,
      ...options,
    });
  }

  banChatMember(chatId: number, userId: number, options: { until_date?: number; revoke_messages?: boolean } = {}): Promise<boolean> {
    return this.call<boolean>('banChatMember', {
      chat_id: chatId,
      user_id: userId,
      ...options,
    });
  }

  unbanChatMember(chatId: number, userId: number, onlyIfBanned = true): Promise<boolean> {
    return this.call<boolean>('unbanChatMember', {
      chat_id: chatId,
      user_id: userId,
      only_if_banned: onlyIfBanned,
    });
  }

  setChatPermissions(
    chatId: number,
    permissions: TgChatPermissions,
    useIndependent = false,
  ): Promise<boolean> {
    return this.call<boolean>('setChatPermissions', {
      chat_id: chatId,
      permissions,
      use_independent_chat_permissions: useIndependent,
    });
  }

  getChatMemberCount(chatId: number): Promise<number> {
    return this.call<number>('getChatMemberCount', { chat_id: chatId });
  }

  getWebhookInfo(): Promise<{
    url: string;
    pending_update_count: number;
    last_error_date?: number;
    last_error_message?: string;
  }> {
    return this.call('getWebhookInfo');
  }

  getFile(fileId: string): Promise<{ file_id: string; file_unique_id: string; file_size?: number; file_path?: string }> {
    return this.call('getFile', { file_id: fileId });
  }

  async downloadFileBytes(filePath: string, maxBytes = 2 * 1024 * 1024): Promise<Uint8Array | null> {
    const url = `${this.apiBase}/file/bot${this.token}/${filePath.replace(/^\/+/, '')}`;
    const res = await this.fetcher(url);
    if (!res.ok) return null;
    const buf = new Uint8Array(await res.arrayBuffer());
    return buf.byteLength <= maxBytes ? buf : null;
  }

  banChatSenderChat(chatId: number, senderChatId: number): Promise<boolean> {
    return this.call<boolean>('banChatSenderChat', {
      chat_id: chatId,
      sender_chat_id: senderChatId,
    });
  }

  approveChatJoinRequest(chatId: number, userId: number): Promise<boolean> {
    return this.call<boolean>('approveChatJoinRequest', {
      chat_id: chatId,
      user_id: userId,
    });
  }

  declineChatJoinRequest(chatId: number, userId: number): Promise<boolean> {
    return this.call<boolean>('declineChatJoinRequest', {
      chat_id: chatId,
      user_id: userId,
    });
  }

  answerCallbackQuery(callbackQueryId: string, text?: string, showAlert = false): Promise<boolean> {
    return this.call<boolean>('answerCallbackQuery', {
      callback_query_id: callbackQueryId,
      ...(text !== undefined ? { text, show_alert: showAlert } : {}),
    });
  }

  getChat(chatId: number): Promise<TgChat> {
    return this.call<TgChat>('getChat', { chat_id: chatId });
  }

  getChatMember(chatId: number, userId: number): Promise<TgChatMember> {
    return this.call<TgChatMember>('getChatMember', { chat_id: chatId, user_id: userId });
  }

  getChatAdministrators(chatId: number): Promise<TgChatMember[]> {
    return this.call<TgChatMember[]>('getChatAdministrators', { chat_id: chatId });
  }

  leaveChat(chatId: number): Promise<boolean> {
    return this.call<boolean>('leaveChat', { chat_id: chatId });
  }

  setMyCommands(commands: TgBotCommand[], scope: Record<string, unknown>): Promise<boolean> {
    return this.call<boolean>('setMyCommands', { commands, scope });
  }

  getMe(): Promise<{ id: number; username?: string; first_name: string }> {
    return this.call('getMe');
  }
}

export const RESTRICTED_PERMISSIONS: TgChatPermissions = {
  can_send_messages: false,
  can_send_audios: false,
  can_send_documents: false,
  can_send_photos: false,
  can_send_videos: false,
  can_send_video_notes: false,
  can_send_voice_notes: false,
  can_send_polls: false,
  can_send_other_messages: false,
  can_add_web_page_previews: false,
  can_change_info: false,
  can_invite_users: false,
  can_pin_messages: false,
  can_manage_topics: false,
};

export const FULL_MEMBER_PERMISSIONS: TgChatPermissions = {
  can_send_messages: true,
  can_send_audios: true,
  can_send_documents: true,
  can_send_photos: true,
  can_send_videos: true,
  can_send_video_notes: true,
  can_send_voice_notes: true,
  can_send_polls: true,
  can_send_other_messages: true,
  can_add_web_page_previews: true,
  can_change_info: true,
  can_invite_users: true,
  can_pin_messages: true,
  can_manage_topics: true,
};
