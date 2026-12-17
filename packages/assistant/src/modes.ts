/**
 * The Modes that let an agent act with nobody asked, as `@boss/protocol` folds them
 * (ADR-0037). The Secretary's package imports nothing of the protocol's, so the check is
 * kept here too; the Hub checks again with the protocol's own when a card is proposed and
 * when it is started or confirmed.
 */
const UNATTENDED = new Set(['bypasspermissions', 'dangerouslyskippermissions', 'fullaccess', 'dangerfullaccess', 'yolo']);

export function isUnattended(word: string): boolean {
  return UNATTENDED.has(word.toLowerCase().replace(/[^a-z]/g, ''));
}
