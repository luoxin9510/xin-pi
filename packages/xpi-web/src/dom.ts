/** The slice of the DOM `Document` this package reads. The package is built without the DOM lib; linkedom supplies the objects. */
export interface DomElement {
	textContent: string | null;
	remove(): void;
	getAttribute(name: string): string | null;
}

export interface DomDocument {
	title?: string;
	body?: DomElement | null;
	querySelector(selector: string): DomElement | null;
	querySelectorAll(selector: string): Iterable<DomElement>;
}
