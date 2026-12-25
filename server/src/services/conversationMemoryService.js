const DEFAULT_HISTORY_WINDOW = 6;
const DEFAULT_SUMMARY_MAX_CHARS = 600;

export const getHistoryWindowSize = () => {
  const parsed = Number.parseInt(process.env.CONVERSATION_HISTORY_WINDOW || '', 10);
  if (Number.isFinite(parsed) && parsed >= 2 && parsed <= 50) {
    return parsed;
  }
  return DEFAULT_HISTORY_WINDOW;
};

export const getSummaryMaxChars = () => {
  const parsed = Number.parseInt(process.env.CONVERSATION_SUMMARY_MAX_CHARS || '', 10);
  if (Number.isFinite(parsed) && parsed >= 150 && parsed <= 2000) {
    return parsed;
  }
  return DEFAULT_SUMMARY_MAX_CHARS;
};

export const cleanMemoryText = (raw, maxChars = 1500) => {
  if (typeof raw !== 'string') return '';
  const cleaned = raw
    .replace(/<(thought|thinking)>[\s\S]*?<\/\1>/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, maxChars).trimEnd()}...`;
};

const normalizeValidTurns = (messages = []) => {
  if (!Array.isArray(messages)) return [];
  const valid = [];
  for (const msg of messages) {
    if (!msg || (msg.role !== 'user' && msg.role !== 'assistant')) continue;
    const content = cleanMemoryText(msg.content, 1500);
    if (!content) continue;
    valid.push({ role: msg.role, content });
  }
  return valid;
};

/**
 * Summarize older conversation turns outside the active sliding history window.
 * Keeps key topics and follow-up subjects concise while never treating prior turns as
 * overriding authoritative document evidence.
 */
export const summarizeOlderTurns = (olderTurns = [], maxChars = getSummaryMaxChars()) => {
  if (!Array.isArray(olderTurns) || olderTurns.length === 0) return '';

  const segments = [];
  let pendingTopic = null;

  for (const turn of olderTurns) {
    if (turn.role === 'user') {
      if (pendingTopic) {
        segments.push(`Q: ${pendingTopic}`);
      }
      pendingTopic = cleanMemoryText(turn.content, 120);
    } else if (turn.role === 'assistant') {
      const answerSnippet = cleanMemoryText(turn.content, 130);
      if (pendingTopic) {
        segments.push(`Q: ${pendingTopic} -> A: ${answerSnippet}`);
        pendingTopic = null;
      } else {
        segments.push(`A: ${answerSnippet}`);
      }
    }
  }
  if (pendingTopic) {
    segments.push(`Q: ${pendingTopic}`);
  }

  let summary = `Earlier topics (${olderTurns.length} turns): ${segments.join(' | ')}`;
  if (summary.length > maxChars) {
    // Prefer preserving the earliest anchor topic(s) + most recent older turns
    summary = `${summary.slice(0, maxChars - 3).trimEnd()}...`;
  }
  return summary;
};

/**
 * Partition conversation history into:
 * - recentHistory: bounded sliding window of most recent turns
 * - contextSummary: concise summary of older turns (or existing summary if already compacted)
 */
export const prepareConversationContext = (conversation, windowSize = getHistoryWindowSize()) => {
  const validTurns = normalizeValidTurns(conversation?.messages);
  if (validTurns.length === 0) {
    return {
      recentHistory: [],
      contextSummary: cleanMemoryText(conversation?.contextSummary || '', getSummaryMaxChars()),
      summarizedMessageCount: conversation?.summarizedMessageCount || 0,
      windowSize,
    };
  }

  if (validTurns.length <= windowSize) {
    return {
      recentHistory: validTurns,
      contextSummary: cleanMemoryText(conversation?.contextSummary || '', getSummaryMaxChars()),
      summarizedMessageCount: conversation?.summarizedMessageCount || 0,
      windowSize,
    };
  }

  const cutoff = validTurns.length - windowSize;
  const olderTurns = validTurns.slice(0, cutoff);
  const recentHistory = validTurns.slice(cutoff);
  const contextSummary = summarizeOlderTurns(olderTurns);

  return {
    recentHistory,
    contextSummary,
    summarizedMessageCount: olderTurns.length,
    windowSize,
  };
};

/**
 * Refresh persisted Conversation summary fields when message count exceeds window size.
 */
export const syncConversationSummary = (conversation, windowSize = getHistoryWindowSize()) => {
  if (!conversation || !Array.isArray(conversation.messages)) return conversation;
  const validTurns = normalizeValidTurns(conversation.messages);
  if (validTurns.length > windowSize) {
    const olderTurns = validTurns.slice(0, validTurns.length - windowSize);
    conversation.contextSummary = summarizeOlderTurns(olderTurns);
    conversation.summarizedMessageCount = olderTurns.length;
    conversation.lastSummarizedAt = new Date();
  }
  return conversation;
};
