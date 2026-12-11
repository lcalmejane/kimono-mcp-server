// Session tokens for signed-in shoppers.
import { createHmac, randomBytes } from 'node:crypto';

export function issueToken(userId: string, secret: string): string {
  const nonce = randomBytes(8).toString('hex');
  const signature = createHmac('sha256', secret).update(`${userId}.${nonce}`).digest('hex');
  return `${userId}.${nonce}.${signature}`;
}
