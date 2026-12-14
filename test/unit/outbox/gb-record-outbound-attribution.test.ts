import { describe, it, expect } from 'vitest';
import { makeGbRecordOutbound, type GbRecordOutboundDeps } from '../../../src/outbox/handlers/gb-record-outbound.js';
import { FakeGuidedBoostClient } from '../../../src/guidedboost/fake-client.js';

const AGENT = '555';
const NISHKA = '9103421297';

function build(over: Partial<GbRecordOutboundDeps> = {}) {
  const gb = new FakeGuidedBoostClient();
  const deps = {
    gb,
    messages: {
      getById: async (id: string) => ({ id, conversationId: 'c1' }),
      setGbMessageId: async () => {},
    },
    conversations: {
      getById: async () => ({ gbConversationId: 'gb-conv-1', latestGbLeadId: undefined }),
    },
    agentChatId: AGENT,
    agentEmail: 'david@himalayanwonders.com',
    ...over,
  } as unknown as GbRecordOutboundDeps;
  return { gb, handler: makeGbRecordOutbound(deps) };
}

const job = (replyChatId?: string) =>
  ({
    payload: {
      messageId: 'm1',
      outboundKey: 'k1',
      providerMessageId: 'wamid.x',
      text: 'hi',
      status: 'sent',
      ...(replyChatId !== undefined ? { replyChatId } : {}),
    },
  }) as never;

describe('gb_record_outbound sender attribution', () => {
  it('attributes the primary agent email when the reply came from the agent chat', async () => {
    const { gb, handler } = build();
    await handler(job(AGENT));
    expect((gb.records.at(-1)!.req as { agentEmail?: string }).agentEmail).toBe(
      'david@himalayanwonders.com',
    );
  });

  it('omits the agent email for a reply from a non-primary authorized chat (never impersonates David)', async () => {
    const { gb, handler } = build();
    await handler(job(NISHKA));
    expect((gb.records.at(-1)!.req as { agentEmail?: string }).agentEmail).toBeUndefined();
  });

  it('attributes the primary agent when replyChatId is absent (back-compat / non-reply flows)', async () => {
    const { gb, handler } = build();
    await handler(job(undefined));
    expect((gb.records.at(-1)!.req as { agentEmail?: string }).agentEmail).toBe(
      'david@himalayanwonders.com',
    );
  });
});

describe('gb_record_outbound multi-agent attribution (M1, via registry)', () => {
  // Minimal fake registry: chat id -> { agentEmail, active }.
  const registry = (map: Record<string, { agentEmail: string; active: boolean }>) =>
    ({ findByChatId: async (chatId: string) => map[String(chatId)] }) as unknown as GbRecordOutboundDeps['agents'];

  const buildWithAgents = (map: Record<string, { agentEmail: string; active: boolean }>) =>
    build({ agents: registry(map) });

  it("attributes each agent's reply to their own registered email", async () => {
    const map = {
      '201': { agentEmail: 'alice@hw.com', active: true },
      '202': { agentEmail: 'bob@hw.com', active: true },
    };

    const a = buildWithAgents(map);
    await a.handler(job('201'));
    expect((a.gb.records.at(-1)!.req as { agentEmail?: string }).agentEmail).toBe('alice@hw.com');

    const b = buildWithAgents(map);
    await b.handler(job('202'));
    expect((b.gb.records.at(-1)!.req as { agentEmail?: string }).agentEmail).toBe('bob@hw.com');
  });

  it('records anonymously for an unknown chat even when a registry is present', async () => {
    const { gb, handler } = buildWithAgents({ '201': { agentEmail: 'alice@hw.com', active: true } });
    await handler(job('999')); // not in registry, not the primary agent chat
    expect((gb.records.at(-1)!.req as { agentEmail?: string }).agentEmail).toBeUndefined();
  });

  it('records anonymously for an INACTIVE registered agent', async () => {
    const { gb, handler } = buildWithAgents({ '201': { agentEmail: 'alice@hw.com', active: false } });
    await handler(job('201'));
    expect((gb.records.at(-1)!.req as { agentEmail?: string }).agentEmail).toBeUndefined();
  });

  it('falls back to the primary email when the primary chat is not yet in the registry', async () => {
    // Registry has someone else; the reply is from the primary agent chat (AGENT) which is absent.
    const { gb, handler } = buildWithAgents({ '201': { agentEmail: 'alice@hw.com', active: true } });
    await handler(job(AGENT));
    expect((gb.records.at(-1)!.req as { agentEmail?: string }).agentEmail).toBe('david@himalayanwonders.com');
  });
});
