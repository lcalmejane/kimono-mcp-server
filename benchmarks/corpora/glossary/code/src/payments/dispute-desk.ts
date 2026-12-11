// Dispute desk: tracks card disputes opened by the issuing bank and the evidence sent back.
export type DisputeState = 'opened' | 'evidence-sent' | 'won' | 'lost';
export interface CardDispute { id: string; paymentId: string; amount: number; state: DisputeState; deadline: Date }

/** Opens a dispute when the issuer reverses a card payment; evidence is due within seven days. */
export function openDispute(paymentId: string, amount: number): CardDispute {
  return { id: `DSP-${paymentId}`, paymentId, amount, state: 'opened', deadline: new Date(Date.now() + 7 * 86_400_000) };
}

export function submitEvidence(dispute: CardDispute): CardDispute {
  if (dispute.state !== 'opened') throw new Error('Evidence can only be sent for an opened dispute');
  return { ...dispute, state: 'evidence-sent' };
}
