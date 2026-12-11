// Markdown schedule: lowers the shelf price of slow-moving items in planned steps.
export interface MarkdownStep { afterDays: number; ratio: number }

export const defaultLadder: MarkdownStep[] = [
  { afterDays: 30, ratio: 0.9 },
  { afterDays: 60, ratio: 0.7 },
  { afterDays: 90, ratio: 0.5 },
];

/** Returns the marked-down price of an item that has been on the shelf for `days` days. */
export function markdownPrice(basePrice: number, days: number, ladder = defaultLadder): number {
  const step = [...ladder].reverse().find(item => days >= item.afterDays);
  return step ? Math.round(basePrice * step.ratio * 100) / 100 : basePrice;
}

/** Plans the next markdown date for every item of a clearance list. */
export function planMarkdowns(items: Array<{ id: string; listedAt: Date }>, now = new Date()) {
  return items.map(item => {
    const days = Math.floor((now.getTime() - item.listedAt.getTime()) / 86_400_000);
    const next = defaultLadder.find(step => step.afterDays > days);
    return { id: item.id, nextMarkdownInDays: next ? next.afterDays - days : null };
  });
}
