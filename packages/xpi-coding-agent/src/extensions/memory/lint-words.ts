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

/** Compounds that contain a relative word but are not about time (decision 46); removed before the words are looked up. */
export const NOT_RELATIVE_ZH = /最近(?=邻|点|公共|似)/g;

/** Words that state something about the present (rule L2: such a memory needs a date). */
export const STATE_WORDS_EN = ["now", "currently", "at the moment", "at present", "these days", "for now"];
export const STATE_WORDS_ZH = ["现在", "目前", "正在", "当前", "暂时", "眼下"];

/** Line starts that show a progress log (rule L4), matched on the trimmed line. At least two such lines are needed. */
export const PROGRESS_LINE = /^(?:[-*]\s+\[[ xX]\]|TODO\b|WIP\b|Step\s+\d+\b|待办\s*[:：]|进度\s*[:：])/i;

/** An absolute date (rule L2). */
export const ABSOLUTE_DATE = /\d{4}-\d{2}-\d{2}|\d{4}年\d{1,2}月|\d{4}\/\d{1,2}\/\d{1,2}/;
