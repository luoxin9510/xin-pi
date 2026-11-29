/**
 * Local PDF text through unpdf. Ported from pi-web-access (pdf-extract.ts) without the Datalab, endpoint and Gemini
 * engines. The text is also written to a Markdown file in `outputDir` so the model can read it again with its own tools.
 */

import { mkdir, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { getDocumentProxy } from "unpdf";

export interface PDFExtractResult {
	title: string;
	/** The same Markdown written to outputPath. */
	content: string;
	outputPath: string;
}

export interface PDFExtractOptions {
	outputDir: string;
	maxPages?: number;
	filename?: string;
}

export const PDF_MAX_SIZE_MB = 20;
export const PDF_MAX_PAGES = 100;
// pdfjs VerbosityLevel.ERRORS
const PDFJS_VERBOSITY_ERRORS = 0;

/** pdfjs calls `Promise.try`, which Node 22 lacks. */
function ensurePromiseTry(): void {
	const ctor: PromiseConstructor & { try?: unknown } = Promise;
	if (typeof ctor.try === "function") return;
	Object.defineProperty(Promise, "try", {
		value: <T, A extends unknown[]>(fn: (...args: A) => T | PromiseLike<T>, ...args: A): Promise<T> =>
			new Promise<T>((resolve) => resolve(fn(...args))),
		configurable: true,
		writable: true,
	});
}

/** Extract text from a PDF buffer and save it to a Markdown file. */
export async function extractPDFToMarkdown(
	buffer: ArrayBuffer,
	url: string,
	options: PDFExtractOptions,
): Promise<PDFExtractResult> {
	const safeMaxPages = options.maxPages === undefined ? PDF_MAX_PAGES : Math.max(1, Math.floor(options.maxPages));
	const urlTitle = extractTitleFromURL(url);

	ensurePromiseTry();
	const pdf = await getDocumentProxy(new Uint8Array(buffer), { verbosity: PDFJS_VERBOSITY_ERRORS });
	const metadata = await pdf.getMetadata();
	const info = metadata.info as Record<string, unknown> | null;

	const metaTitle = typeof info?.Title === "string" ? info.Title : undefined;
	const metaAuthor = typeof info?.Author === "string" ? info.Author : undefined;
	const title = metaTitle?.trim() || urlTitle;
	const pagesToExtract = Math.min(pdf.numPages, safeMaxPages);
	const truncated = pdf.numPages > safeMaxPages;
	const pages: { pageNum: number; text: string }[] = [];

	for (let i = 1; i <= pagesToExtract; i++) {
		const page = await pdf.getPage(i);
		const textContent = await page.getTextContent();
		const pageText = textContent.items
			.map((item) => ("str" in item ? item.str : ""))
			.join(" ")
			.replace(/\s+/g, " ")
			.trim();
		if (pageText) pages.push({ pageNum: i, text: pageText });
	}

	const bodyLines: string[] = [];
	for (let i = 0; i < pages.length; i++) {
		if (i > 0) bodyLines.push("", `<!-- Page ${pages[i].pageNum} -->`, "");
		bodyLines.push(pages[i].text);
	}

	const lines: string[] = [`# ${title}`, "", `> Source: ${url}`];
	if (pdf.numPages > 0)
		lines.push(`> Pages: ${pdf.numPages}${truncated ? ` (extracted first ${pagesToExtract})` : ""}`);
	if (metaAuthor) lines.push(`> Author: ${metaAuthor}`);
	lines.push("", "---", "");
	if (bodyLines.length > 0) lines.push(bodyLines.join("\n"));
	if (truncated) {
		lines.push("", "---", "", `*[Truncated: Only first ${pagesToExtract} of ${pdf.numPages} pages extracted]*`);
	}

	const content = lines.join("\n");
	const outputPath = join(options.outputDir, options.filename || `${sanitizeFilename(title)}.md`);
	await mkdir(options.outputDir, { recursive: true });
	await writeFile(outputPath, content, "utf-8");
	return { title, content, outputPath };
}

function extractTitleFromURL(url: string): string {
	try {
		const urlObj = new URL(url);
		const pathname = urlObj.pathname;
		let filename = basename(pathname, ".pdf");
		if (urlObj.hostname.includes("arxiv.org")) {
			const match = pathname.match(/\/(?:pdf|abs)\/(\d+\.\d+)/);
			if (match) filename = `arxiv-${match[1]}`;
		}
		filename = filename.replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim();
		return filename || "document";
	} catch {
		return "document";
	}
}

function sanitizeFilename(name: string): string {
	return (
		name
			.toLowerCase()
			.replace(/[^a-z0-9\s-]/g, "")
			.replace(/\s+/g, "-")
			.replace(/-+/g, "-")
			.slice(0, 100)
			.replace(/^-|-$/g, "") || "document"
	);
}

/** Check if URL or content-type indicates a PDF. */
export function isPDF(url: string, contentType?: string): boolean {
	if (contentType?.includes("application/pdf")) return true;
	try {
		return new URL(url).pathname.toLowerCase().endsWith(".pdf");
	} catch {
		return false;
	}
}
