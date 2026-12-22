export type TelegramContactShare = {
  /** The shared phone number, exactly as Telegram delivered it (may omit a leading +). */
  phoneNumber: string;
  /** Telegram user id the contact belongs to. Present only when the user shared their OWN contact. */
  userId?: number;
};

export type TelegramInbound = {
  chatId: number;
  messageId: number;
  text?: string;
  replyToMessageId?: number;
  fromId?: number;
  fromFirstName?: string;
  /** A shared contact (agent sign-up via request_contact keyboard). */
  contact?: TelegramContactShare;
};
