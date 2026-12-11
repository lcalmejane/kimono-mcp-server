// Loyalty ledger: credits points to a member for every paid basket and redeems them.
export interface LoyaltyAccount { memberId: string; points: number; tier: 'silver' | 'gold' }

/** One point per euro spent, doubled for gold members. */
export function earnPoints(account: LoyaltyAccount, amountSpent: number): LoyaltyAccount {
  const earned = Math.floor(amountSpent) * (account.tier === 'gold' ? 2 : 1);
  return { ...account, points: account.points + earned };
}

export function redeemPoints(account: LoyaltyAccount, points: number): LoyaltyAccount {
  if (points > account.points) throw new Error('Not enough loyalty points');
  return { ...account, points: account.points - points };
}
