// The community agents write as the seeded test accounts, which are recognised by a "+seed"
// email alias. Profiles of these accounts disclose that they are AI-run.
export function isAgentAccount(email: string | null | undefined): boolean {
  return typeof email === 'string' && /\+seed/i.test(email);
}
