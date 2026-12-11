import type { ToolSelector } from '@tokenfold/agent';
import { messageText } from '@tokenfold/ai';

export const releaseNotesSelector: ToolSelector = {
  active(messages, tools) {
    const prompt = messages.findLast((message) => message.role === 'user');
    const text = prompt ? messageText(prompt) : '';
    const active = new Set(tools.map((tool) => tool.name));
    if (!/\b(?:to-?dos?|tasks?|checklists?)\b/i.test(text)) active.delete('todo');
    if (!/\b(?:saved|working|session|context) notes?\b/i.test(text)) active.delete('context_notes');
    return active;
  },
};
