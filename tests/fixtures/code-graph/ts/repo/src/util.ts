export function helper(value: string): string {
  return value.trim();
}

export class Util {
  name(value: string): string {
    return helper(value);
  }
}
