import { Repository } from '../db/repository';
import { getChatCoordinator } from '../do/chat-coordinator';
import { parseRuntimeConfig, type Env } from '../env';
import { TelegramClient } from '../telegram/client';
import type { TgCallbackQuery, TgMessage, TgUpdate } from '../telegram/types';
import { handleAppealCallback } from './appeals';
import {
  handleCallbackQuery,
  handleChatJoinRequest,
  handleChatMemberUpdated,
  handlePendingGroupMessage,
  handleStartCommand,
} from './challenge';
import {
  handleCallAdminCommand,
  handleForwardedUserLookup,
  handleHelpCommand,
  handleIdCommand,
  handlePingCommand,
  handleWebLoginCommand,
  handleWebLoginRevokeCallback,
} from './commands';
import {
  handleAdminPanelCommand,
  handleChatShared,
  handleGroupConfigCommand,
  handlePrivateConfigCommand,
} from './config';
import {
  handleGuardGroupCommand,
  handleReportCallback,
  handleUndoFederationCallback,
} from './guard-commands';
import { handleGuestBotMessage } from './guestbot';
import { handleGroupModeration } from './moderation';
import { handleRulesCallback } from './welcome';

interface ParsedCommand {
  command: string;
  arg: string | null;
}

export function parseCommand(text: string | undefined, botUsername: string): ParsedCommand | null {
  if (!text) return null;
  const trimmed = text.trim();
  const match = /^\/([\p{L}0-9_]+)(?:@([a-zA-Z0-9_]+))?(?:\s+([\s\S]+))?$/u.exec(trimmed);
  if (!match || !match[1]) return null;
  const targetBot = match[2];
  if (targetBot && botUsername && targetBot.toLowerCase() !== botUsername.toLowerCase()) {
    return null;
  }
  return {
    command: match[1].toLowerCase(),
    arg: match[3]?.trim() || null,
  };
}

function isCallAdminText(text: string | undefined): boolean {
  if (!text) return false;
  return /^@admin(?:\s|$)/i.test(text.trim());
}

function resolveDedupChatId(update: TgUpdate): number | null {
  if (update.chat_member) return update.chat_member.chat.id;
  if (update.chat_join_request) return update.chat_join_request.chat.id;
  if (update.callback_query?.message) return update.callback_query.message.chat.id;
  if (update.message) return update.message.chat.id;
  if (update.edited_message) return update.edited_message.chat.id;
  return null;
}

async function dispatchCallback(
  env: Env,
  client: TelegramClient,
  repo: Repository,
  query: TgCallbackQuery,
): Promise<void> {
  const data = query.data ?? '';
  if (data.startsWith('weblogin:revoke:')) {
    await handleWebLoginRevokeCallback(env, client, query, data.slice('weblogin:revoke:'.length));
    return;
  }
  if (data.startsWith('undo:')) {
    await handleUndoFederationCallback(env, client, repo, query, data.slice('undo:'.length));
    return;
  }
  if (data.startsWith('report:')) {
    await handleReportCallback(env, client, repo, query, data);
    return;
  }
  if (data.startsWith('appeal:')) {
    await handleAppealCallback(env, client, repo, query, data);
    return;
  }
  if (data.startsWith('rules:')) {
    const chatId = Number(data.slice('rules:'.length));
    if (Number.isSafeInteger(chatId) && chatId < 0) {
      await handleRulesCallback(env, client, query, chatId);
    }
    return;
  }
  await handleCallbackQuery(env, client, repo, query);
}

async function dispatchMessage(
  env: Env,
  client: TelegramClient,
  repo: Repository,
  message: TgMessage,
  isEdited = false,
): Promise<void> {
  const cfg = parseRuntimeConfig(env);
  const isGroup = message.chat.type === 'group' || message.chat.type === 'supergroup';
  const isPrivate = message.chat.type === 'private';

  if (isGroup) {
    await repo.registerGroup(message.chat.id, message.chat.title || '').catch(() => {});

    // 1. Guest bot replies take highest priority
    if (await handleGuestBotMessage(env, client, repo, message)) {
      return;
    }

    // 2. Service join/leave messages (including cancel verification on self-leave) & unverified member messages
    if (!isEdited && (await handlePendingGroupMessage(env, client, repo, message))) {
      return;
    }

    // 3. Group commands & @admin (not on edited messages)
    if (!isEdited) {
      if (isCallAdminText(message.text)) {
        await handleCallAdminCommand(env, client, message);
        return;
      }

      const cmd = parseCommand(message.text, cfg.botUsername);
      if (cmd) {
        if (cmd.command === 'config') {
          await handleGroupConfigCommand(env, client, message);
          return;
        }
        if (cmd.command === 'help') {
          await handleHelpCommand(env, client, message);
          return;
        }
        if (cmd.command === 'id') {
          await handleIdCommand(env, client, message);
          return;
        }
        if (await handleGuardGroupCommand(env, client, repo, message, cmd.command, cmd.arg)) {
          return;
        }
      }
    }

    // 4. Anti-ad & group moderation pipeline
    await handleGroupModeration(env, client, repo, message);
    return;
  }

  if (isPrivate && !isEdited) {
    if (message.chat_shared) {
      await handleChatShared(env, client, message);
      return;
    }

    if (message.forward_origin) {
      await handleForwardedUserLookup(env, client, repo, message);
      return;
    }

    const cmd = parseCommand(message.text, cfg.botUsername);
    if (!cmd) return;
    if (cmd.command === 'start') {
      await handleStartCommand(env, client, repo, message, cmd.arg);
    } else if (cmd.command === 'config') {
      await handlePrivateConfigCommand(client, message);
    } else if (cmd.command === 'admin') {
      await handleAdminPanelCommand(env, client, message);
    } else if (cmd.command === 'weblogin') {
      await handleWebLoginCommand(env, client, message);
    } else if (cmd.command === 'ping') {
      await handlePingCommand(env, client, message);
    } else if (cmd.command === 'id') {
      await handleIdCommand(env, client, message);
    } else if (cmd.command === 'help') {
      await handleHelpCommand(env, client, message);
    }
  }
}

export async function processTelegramUpdate(env: Env, update: TgUpdate): Promise<void> {
  const dedupChatId = resolveDedupChatId(update);
  if (dedupChatId !== null) {
    let isFresh = true;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const coordinator = getChatCoordinator(env, dedupChatId);
        isFresh = await coordinator.markUpdateProcessed(update.update_id);
        break;
      } catch (err) {
        if (attempt === 0 && (err as { durableObjectReset?: boolean })?.durableObjectReset) {
          continue;
        }
        throw err;
      }
    }
    if (!isFresh) {
      return;
    }
  }

  const cfg = parseRuntimeConfig(env);
  const client = new TelegramClient(env.BOT_TOKEN, cfg.telegramApiBase);
  const repo = new Repository(env.DB);

  try {
    if (update.chat_member) {
      await handleChatMemberUpdated(env, client, repo, update.chat_member);
    } else if (update.chat_join_request) {
      await handleChatJoinRequest(env, client, repo, update.chat_join_request);
    } else if (update.callback_query) {
      await dispatchCallback(env, client, repo, update.callback_query);
    } else if (update.message) {
      await dispatchMessage(env, client, repo, update.message, false);
    } else if (update.edited_message) {
      await dispatchMessage(env, client, repo, update.edited_message, true);
    }
  } catch (err) {
    // Never let an unexpected error cause Telegram webhook 500 retry storms
    console.error('Unhandled error while processing Telegram update', {
      updateId: update.update_id,
      error: String(err),
    });
  }
}
