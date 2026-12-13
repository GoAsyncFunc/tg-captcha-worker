import { Repository } from '../db/repository';
import { getChatCoordinator } from '../do/chat-coordinator';
import { parseRuntimeConfig, type Env } from '../env';
import { TelegramClient } from '../telegram/client';
import type { TgMessage, TgUpdate } from '../telegram/types';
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
  handlePingCommand,
} from './commands';
import {
  handleAdminPanelCommand,
  handleChatShared,
  handleGroupConfigCommand,
  handlePrivateConfigCommand,
} from './config';
import { handleGuestBotMessage } from './guestbot';

interface ParsedCommand {
  command: string;
  arg: string | null;
}

export function parseCommand(text: string | undefined, botUsername: string): ParsedCommand | null {
  if (!text) return null;
  const trimmed = text.trim();
  const match = /^\/([a-zA-Z0-9_]+)(?:@([a-zA-Z0-9_]+))?(?:\s+([\s\S]+))?$/.exec(trimmed);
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
  return null;
}

async function dispatchMessage(
  env: Env,
  client: TelegramClient,
  repo: Repository,
  message: TgMessage,
): Promise<void> {
  const cfg = parseRuntimeConfig(env);
  const isGroup = message.chat.type === 'group' || message.chat.type === 'supergroup';
  const isPrivate = message.chat.type === 'private';

  if (isGroup) {
    // 1. Guest bot replies take highest priority (independent of normal commands)
    if (await handleGuestBotMessage(env, client, repo, message)) {
      return;
    }

    // 2. Service join/leave messages & unverified member messages
    if (await handlePendingGroupMessage(env, client, message)) {
      return;
    }

    // 3. Group commands & @admin
    if (isCallAdminText(message.text)) {
      await handleCallAdminCommand(env, client, message);
      return;
    }

    const cmd = parseCommand(message.text, cfg.botUsername);
    if (!cmd) return;
    if (cmd.command === 'config') {
      await handleGroupConfigCommand(env, client, message);
    } else if (cmd.command === 'help') {
      await handleHelpCommand(env, client, message);
    }
    return;
  }

  if (isPrivate) {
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
      await handleStartCommand(env, client, message, cmd.arg);
    } else if (cmd.command === 'config') {
      await handlePrivateConfigCommand(client, message);
    } else if (cmd.command === 'admin') {
      await handleAdminPanelCommand(env, client, message);
    } else if (cmd.command === 'ping') {
      await handlePingCommand(env, client, message);
    } else if (cmd.command === 'help') {
      await handleHelpCommand(env, client, message);
    }
  }
}

export async function processTelegramUpdate(env: Env, update: TgUpdate): Promise<void> {
  const dedupChatId = resolveDedupChatId(update);
  if (dedupChatId !== null) {
    const coordinator = getChatCoordinator(env, dedupChatId);
    const isFresh = await coordinator.markUpdateProcessed(update.update_id);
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
      await handleCallbackQuery(env, client, repo, update.callback_query);
    } else if (update.message) {
      await dispatchMessage(env, client, repo, update.message);
    }
  } catch (err) {
    // Never let an unexpected error cause Telegram webhook 500 retry storms
    console.error('Unhandled error while processing Telegram update', {
      updateId: update.update_id,
      error: String(err),
    });
  }
}
