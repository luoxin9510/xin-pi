// The word lists of the lint rules (spec 03 section 2). One file, easy to change.

/** English words that mean nothing later: matched as whole words, case-insensitive. */
export const RELATIVE_WORDS_EN = [
	"yesterday",
	"today",
	"tomorrow",
	"tonight",
	"last week",
	"next week",
	"this week",
	"last month",
	"next month",
	"this month",
	"last year",
	"next year",
	"this year",
	"recently",
	"soon",
	"right now",
	"a few days ago",
];

/** Chinese words that mean nothing later: matched as substrings. */
export const RELATIVE_WORDS_ZH = [
	"昨天",
	"今天",
	"明天",
	"前天",
	"后天",
	"上周",
	"下周",
	"本周",
	"这周",
	"上个月",
	"下个月",
	"本月",
	"最近",
	"近期",
	"马上",
	"刚才",
];

/** Line starts that show a progress log (rule L4), matched on the trimmed line. */
export const PROGRESS_LINE = /^(?:[-*]\s+\[[ xX]\]|TODO\b|WIP\b|Step\s+\d+\b|待办|进度)/i;

/** An absolute date (rule L2). */
export const ABSOLUTE_DATE = /\d{4}-\d{2}-\d{2}|\d{4}年\d{1,2}月|\d{4}\/\d{1,2}\/\d{1,2}/;
