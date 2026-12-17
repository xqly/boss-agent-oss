/** Only completed plan items carry the authoritative text; deltas are a preview. */
export function completedPlanText(items: unknown): string | null {
  if (!Array.isArray(items)) return null;
  let text: string | null = null;
  for (const item of items) {
    if (item && item.type === 'plan' && typeof item.text === 'string' && item.text.trim()) text = item.text.trim();
  }
  return text;
}

/** The agent's closing message: its last final answer, or failing that its last message. */
export function finalAnswerText(items: unknown): string | null {
  if (!Array.isArray(items)) return null;
  let answer: string | null = null;
  let last: string | null = null;
  for (const item of items) {
    if (!item || item.type !== 'agentMessage' || typeof item.text !== 'string' || !item.text.trim()) continue;
    last = item.text.trim();
    if (item.phase === 'final_answer') answer = last;
  }
  return answer ?? last;
}
