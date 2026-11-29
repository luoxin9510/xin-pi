export interface SearchResult {
	title: string;
	url: string;
	snippet: string;
	/** "generated" when the snippet is text from the provider's own answer around a citation, not text from the page. */
	snippetSource?: "generated";
}

/** One query's outcome as it is stored with a search result set. */
export interface QueryResultData {
	query: string;
	answer: string;
	results: SearchResult[];
	error: string | null;
	provider?: string;
	providers?: string[];
}
