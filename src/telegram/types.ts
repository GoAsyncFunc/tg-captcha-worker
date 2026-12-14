export interface TgUser {
  id: number;
  is_bot: boolean;
  first_name: string;
  last_name?: string;
  username?: string;
}

export interface TgChat {
  id: number;
  type: 'private' | 'group' | 'supergroup' | 'channel';
  title?: string;
  username?: string;
  first_name?: string;
  last_name?: string;
  bio?: string;
  linked_chat_id?: number;
  permissions?: TgChatPermissions;
}

export interface TgChatPermissions {
  can_send_messages?: boolean;
  can_send_audios?: boolean;
  can_send_documents?: boolean;
  can_send_photos?: boolean;
  can_send_videos?: boolean;
  can_send_video_notes?: boolean;
  can_send_voice_notes?: boolean;
  can_send_polls?: boolean;
  can_send_other_messages?: boolean;
  can_add_web_page_previews?: boolean;
  can_change_info?: boolean;
  can_invite_users?: boolean;
  can_pin_messages?: boolean;
  can_manage_topics?: boolean;
}

export interface TgChatMember {
  status: 'creator' | 'administrator' | 'member' | 'restricted' | 'left' | 'kicked';
  user: TgUser;
  is_anonymous?: boolean;
  can_delete_messages?: boolean;
  can_restrict_members?: boolean;
}

export interface TgMessageEntity {
  type: string;
  offset: number;
  length: number;
  url?: string;
  user?: TgUser;
}

export interface TgPhotoSize {
  file_id: string;
  file_unique_id: string;
  width: number;
  height: number;
  file_size?: number;
}

export interface TgPollOption {
  text: string;
  text_entities?: TgMessageEntity[];
}

export interface TgPoll {
  question: string;
  question_entities?: TgMessageEntity[];
  options: TgPollOption[];
  explanation?: string;
  explanation_entities?: TgMessageEntity[];
}

export interface TgChecklist {
  title?: string;
  title_entities?: TgMessageEntity[];
  tasks?: Array<{ text?: string; text_entities?: TgMessageEntity[] }>;
}

export interface TgContact {
  phone_number?: string;
  first_name?: string;
  last_name?: string;
  vcard?: string;
}

export interface TgVenue {
  title?: string;
  address?: string;
}

export interface TgChatInviteLink {
  invite_link: string;
  name?: string;
  creator?: TgUser;
}

export interface TgChatMemberUpdated {
  chat: TgChat;
  from: TgUser;
  date: number;
  old_chat_member: TgChatMember;
  new_chat_member: TgChatMember;
  invite_link?: TgChatInviteLink;
  via_join_request?: boolean;
  via_chat_folder_invite_link?: boolean;
}

export interface TgChatJoinRequest {
  chat: TgChat;
  from: TgUser;
  user_chat_id: number;
  date: number;
  bio?: string;
}

export interface TgMessageOrigin {
  type: 'user' | 'hidden_user' | 'chat' | 'channel';
  date: number;
  sender_user?: TgUser;
  sender_user_name?: string;
  sender_chat?: TgChat;
  chat?: TgChat;
}

export interface TgChatShared {
  request_id: number;
  chat_id: number;
  title?: string;
  username?: string;
}

export interface TgMessage {
  message_id: number;
  date: number;
  edit_date?: number;
  chat: TgChat;
  from?: TgUser;
  sender_chat?: TgChat;
  text?: string;
  caption?: string;
  entities?: TgMessageEntity[];
  caption_entities?: TgMessageEntity[];
  reply_markup?: TgInlineKeyboardMarkup;
  reply_to_message?: TgMessage;
  new_chat_members?: TgUser[];
  left_chat_member?: TgUser;
  forward_origin?: TgMessageOrigin;
  forward_date?: number;
  via_bot?: TgUser;
  photo?: TgPhotoSize[];
  video?: { file_id: string; file_unique_id: string };
  animation?: { file_id: string; file_unique_id: string };
  document?: { file_id: string; file_unique_id: string; mime_type?: string };
  audio?: { file_id: string; file_unique_id: string };
  voice?: { file_id: string; file_unique_id: string };
  video_note?: { file_id: string; file_unique_id: string };
  sticker?: { file_id: string; file_unique_id: string };
  poll?: TgPoll;
  checklist?: TgChecklist;
  contact?: TgContact;
  venue?: TgVenue;
  chat_shared?: TgChatShared;
  // Bot API 10.0 Guest Mode fields
  guest_bot_caller_user?: TgUser;
  guest_bot_caller_chat?: TgChat;
  // Possible alternative naming if Bot API aliases caller field
  caller_user?: TgUser;
  caller_chat?: TgChat;
}

export interface TgCallbackQuery {
  id: string;
  from: TgUser;
  message?: TgMessage;
  data?: string;
}

export interface TgUpdate {
  update_id: number;
  message?: TgMessage;
  edited_message?: TgMessage;
  callback_query?: TgCallbackQuery;
  chat_member?: TgChatMemberUpdated;
  chat_join_request?: TgChatJoinRequest;
}

export interface TgInlineKeyboardButton {
  text: string;
  url?: string;
  callback_data?: string;
  web_app?: { url: string };
}

export interface TgInlineKeyboardMarkup {
  inline_keyboard: TgInlineKeyboardButton[][];
}

export interface TgChatAdministratorRights {
  is_anonymous?: boolean;
  can_manage_chat: boolean;
  can_delete_messages: boolean;
  can_manage_video_chats?: boolean;
  can_restrict_members: boolean;
  can_promote_members?: boolean;
  can_change_info?: boolean;
  can_invite_users?: boolean;
}

export interface TgKeyboardButtonRequestChat {
  request_id: number;
  chat_is_channel: boolean;
  bot_is_member?: boolean;
  user_administrator_rights?: TgChatAdministratorRights;
  request_title?: boolean;
  request_username?: boolean;
}

export interface TgKeyboardButton {
  text: string;
  request_chat?: TgKeyboardButtonRequestChat;
}

export interface TgReplyKeyboardMarkup {
  keyboard: TgKeyboardButton[][];
  resize_keyboard?: boolean;
  one_time_keyboard?: boolean;
}

export type TgReplyMarkup = TgInlineKeyboardMarkup | TgReplyKeyboardMarkup;

export interface TgBotCommand {
  command: string;
  description: string;
}
