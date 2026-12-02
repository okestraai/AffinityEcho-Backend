import { isAgentAccount } from '../../common/utils/agent-account';

describe('isAgentAccount', () => {
  it('flags only the seeded accounts the agents write as', () => {
    expect(isAgentAccount('maya+seed12@affinityecho.dev')).toBe(true);
    expect(isAgentAccount('MAYA+SEED@x.com')).toBe(true);
    expect(isAgentAccount('maya@x.com')).toBe(false);
    expect(isAgentAccount('maya+work@x.com')).toBe(false);
    expect(isAgentAccount(null)).toBe(false);
  });
});
