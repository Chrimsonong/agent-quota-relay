const MAX_EVENT_CHARS = 256 * 1024;
const READ_TOOLS = new Set(['Read', 'Grep', 'Glob', 'LS']);
const EDIT_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
const ACTIVITIES = new Set(['reading', 'editing', 'checking', 'command', 'replying']);

export function isAgentActivity(value) {
  return ACTIVITIES.has(value);
}

function activityFor(block, checks) {
  if (block?.type === 'text') return 'replying';
  if (block?.type !== 'tool_use') return null;
  if (READ_TOOLS.has(block.name)) return 'reading';
  if (EDIT_TOOLS.has(block.name)) return 'editing';
  if (block.name === 'Bash') {
    const command = typeof block.input?.command === 'string' ? block.input.command.trim() : '';
    // Qoder can append an echo marker to a check whose success is otherwise silent.
    const withoutMarker = command.replace(/\s+&&\s+echo\s+[A-Za-z0-9_-]+$/u, '');
    return checks.has(command) || checks.has(withoutMarker)
      ? 'checking' : 'command';
  }
  return null;
}

export function createQoderProgress(onActivity, verify = []) {
  if (!onActivity) return undefined;
  const checks = new Set(verify.map((command) => command.trim()));
  let pending = '';
  let skipping = false;
  return (chunk) => {
    // A large tool argument can span many chunks. Resume at the next newline.
    const lines = chunk.split('\n');
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      const last = index === lines.length - 1;
      if (!skipping && pending.length + line.length <= MAX_EVENT_CHARS) {
        pending += line;
      } else {
        pending = '';
        skipping = true;
      }
      if (last) break;
      if (!skipping) {
        let event;
        try { event = JSON.parse(pending); } catch { /* ignore non-event output */ }
        if (event?.type === 'assistant' && Array.isArray(event.message?.content)) {
          for (const block of event.message.content) {
            const activity = activityFor(block, checks);
            if (activity) onActivity(activity);
          }
        }
      }
      pending = '';
      skipping = false;
    }
  };
}
