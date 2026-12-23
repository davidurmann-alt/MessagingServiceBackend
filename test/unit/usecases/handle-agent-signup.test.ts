import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  handleAgentSignup,
  isPrivateChat,
  isSignupTrigger,
  sendSignupPrompt,
  SIGNUP_PROMPT,
  type AgentSignupDeps,
} from '../../../src/usecases/handle-agent-signup.js';
import type { TelegramInbound } from '../../../src/providers/telegram/types.js';
import type { AgentLinkRequest, AgentLinkResult } from '../../../src/guidedboost/client.js';

function makeTelegram() {
  return {
    sendContactRequest: vi.fn(async (_chatId: number | string, _text: string) => ({ messageId: 1 })),
    sendRemovingKeyboard: vi.fn(async (_chatId: number | string, _text: string) => ({ messageId: 2 })),
  };
}

function makeGb(result: AgentLinkResult | Error) {
  const calls: AgentLinkRequest[] = [];
  return {
    calls,
    linkAgent: vi.fn(async (req: AgentLinkRequest) => {
      calls.push(req);
      if (result instanceof Error) throw result;
      return result;
    }),
  };
}

const contactMsg = (over: Partial<TelegramInbound> = {}): TelegramInbound => ({
  chatId: 555, messageId: 10, fromId: 777,
  contact: { phoneNumber: '+15550001111', userId: 777 }, ...over,
});

describe('isPrivateChat', () => {
  it('trusts chat.type when Telegram sends it', () => {
    expect(isPrivateChat({ chatId: 7, messageId: 1, chatType: 'private', fromId: 7 })).toBe(true);
    expect(isPrivateChat({ chatId: -100, messageId: 1, chatType: 'supergroup', fromId: 7 })).toBe(false);
    expect(isPrivateChat({ chatId: 7, messageId: 1, chatType: 'group', fromId: 7 })).toBe(false);
  });
  it('without chat.type, a private chat is one whose id IS the sender id', () => {
    expect(isPrivateChat({ chatId: 7, messageId: 1, fromId: 7 })).toBe(true);
    expect(isPrivateChat({ chatId: 8, messageId: 1, fromId: 7 })).toBe(false);
    expect(isPrivateChat({ chatId: 7, messageId: 1 })).toBe(false); // no sender: never prompt
  });
});

describe('sendSignupPrompt', () => {
  it('sends ONLY the share-number keyboard with the standard prompt', async () => {
    const tg = makeTelegram();
    await sendSignupPrompt(tg, 555);
    expect(tg.sendContactRequest).toHaveBeenCalledWith(555, SIGNUP_PROMPT);
    expect(tg.sendRemovingKeyboard).not.toHaveBeenCalled();
  });
});

describe('isSignupTrigger', () => {
  it('fires on a contact share', () => {
    expect(isSignupTrigger(contactMsg())).toBe(true);
  });
  it('fires on /start, /signup, /link (any case)', () => {
    for (const t of ['/start', '/signup', '/LINK', '/start@bot']) {
      expect(isSignupTrigger({ chatId: 1, messageId: 1, text: t })).toBe(true);
    }
  });
  it('does not fire on ordinary text', () => {
    expect(isSignupTrigger({ chatId: 1, messageId: 1, text: 'hello guest' })).toBe(false);
    expect(isSignupTrigger({ chatId: 1, messageId: 1 })).toBe(false);
  });
});

describe('handleAgentSignup', () => {
  let tg: ReturnType<typeof makeTelegram>;
  beforeEach(() => { tg = makeTelegram(); });

  it('links when the sender shares their OWN contact, caches the mapping, confirms', async () => {
    const gb = makeGb({ linked: true, agent: {
      agent_email: 'sue@hw.test', name: 'Sue', brands: ['HW'], app: 'telegram', chat_id: '555', enabled: true } });
    const agents = { upsertFromGb: vi.fn(async () => ({ upserted: true as const, chatIdApplied: true })) };
    const deps = { telegram: tg, gb, agents } as unknown as AgentSignupDeps;

    const handled = await handleAgentSignup(deps, contactMsg());

    expect(handled).toBe(true);
    expect(gb.calls).toEqual([{ phone: '+15550001111', chatId: '555' }]);
    expect(agents.upsertFromGb).toHaveBeenCalledWith({
      agentEmail: 'sue@hw.test', displayName: 'Sue', telegramChatId: '555', brands: ['HW'], active: true,
    });
    expect(tg.sendRemovingKeyboard).toHaveBeenCalledOnce();
    expect(tg.sendRemovingKeyboard.mock.calls[0]![1]).toMatch(/linked/i);
    expect(tg.sendContactRequest).not.toHaveBeenCalled();
  });

  it('falls back to the linking chat id when GB echoes no chat_id', async () => {
    const gb = makeGb({ linked: true, agent: {
      agent_email: 'sue@hw.test', name: null, brands: [], app: 'telegram', chat_id: '', enabled: true } });
    const agents = { upsertFromGb: vi.fn(async () => ({ upserted: true as const, chatIdApplied: true })) };
    await handleAgentSignup({ telegram: tg, gb, agents } as unknown as AgentSignupDeps, contactMsg({ chatId: 999 }));
    expect(agents.upsertFromGb).toHaveBeenCalledWith(expect.objectContaining({ telegramChatId: '999' }));
  });

  it('rejects a forwarded/third-party contact and never calls GB', async () => {
    const gb = makeGb({ linked: true, agent: null });
    const handled = await handleAgentSignup({ telegram: tg, gb } as unknown as AgentSignupDeps,
      contactMsg({ contact: { phoneNumber: '+1999', userId: 123 } })); // userId != fromId(777)
    expect(handled).toBe(true);
    expect(gb.linkAgent).not.toHaveBeenCalled();
    expect(tg.sendRemovingKeyboard.mock.calls[0]![1]).toMatch(/your own number/i);
  });

  it('rejects a contact with no user_id (not vouched as own)', async () => {
    const gb = makeGb({ linked: true, agent: null });
    await handleAgentSignup({ telegram: tg, gb } as unknown as AgentSignupDeps,
      contactMsg({ contact: { phoneNumber: '+1999' } }));
    expect(gb.linkAgent).not.toHaveBeenCalled();
  });

  it('linked:false -> roster message, no reason leaked, no cache write', async () => {
    const gb = makeGb({ linked: false, agent: null });
    const agents = { upsertFromGb: vi.fn() };
    await handleAgentSignup({ telegram: tg, gb, agents } as unknown as AgentSignupDeps, contactMsg());
    expect(agents.upsertFromGb).not.toHaveBeenCalled();
    expect(tg.sendRemovingKeyboard.mock.calls[0]![1]).toMatch(/roster/i);
  });

  it('GB error -> soft retry message, still handled', async () => {
    const gb = makeGb(new Error('503'));
    const warn = vi.fn();
    const handled = await handleAgentSignup({ telegram: tg, gb, logger: { warn } } as unknown as AgentSignupDeps, contactMsg());
    expect(handled).toBe(true);
    expect(tg.sendRemovingKeyboard.mock.calls[0]![1]).toMatch(/try again/i);
    expect(warn).toHaveBeenCalled();
    // the warn payload must not contain the phone number
    expect(JSON.stringify(warn.mock.calls[0]![0])).not.toContain('15550001111');
  });

  it('a successful link survives a local cache failure (still confirms)', async () => {
    const gb = makeGb({ linked: true, agent: {
      agent_email: 'sue@hw.test', name: 'Sue', brands: ['HW'], app: 'telegram', chat_id: '555', enabled: true } });
    const agents = { upsertFromGb: vi.fn(async () => { throw new Error('db down'); }) };
    const handled = await handleAgentSignup({ telegram: tg, gb, agents, logger: { warn: vi.fn() } } as unknown as AgentSignupDeps, contactMsg());
    expect(handled).toBe(true);
    expect(tg.sendRemovingKeyboard.mock.calls[0]![1]).toMatch(/linked/i);
  });

  it('a /start command prompts for the contact share', async () => {
    const gb = makeGb({ linked: false, agent: null });
    const handled = await handleAgentSignup({ telegram: tg, gb } as unknown as AgentSignupDeps,
      { chatId: 1, messageId: 1, text: '/start' });
    expect(handled).toBe(true);
    expect(tg.sendContactRequest).toHaveBeenCalledOnce();
    expect(gb.linkAgent).not.toHaveBeenCalled();
  });
});
