export function splitFrontmatter(content: string): { frontmatter: string | null; body: string } {
	if (!content.startsWith("---")) {
		return { frontmatter: null, body: content };
	}

	const endIndex = content.indexOf("\n---", 3);
	if (endIndex === -1) {
		return { frontmatter: null, body: content };
	}

	const frontmatterEnd = endIndex + 4;
	const frontmatter = content.slice(0, frontmatterEnd);
	let body = content.slice(frontmatterEnd);
	if (body.startsWith("\n")) {
		body = body.slice(1);
	}

	return { frontmatter, body };
}

export function extractLineWordsFromNote(content: string): string[] {
	const { body } = splitFrontmatter(content);
	const lines = body.split(/\r?\n/);
	const words: string[] = [];
	let inCodeBlock = false;
	let inCommentBlock = false;

	for (const rawLine of lines) {
		let line = rawLine.trim();
		if (!line) {
			continue;
		}

		if (line.startsWith("```")) {
			inCodeBlock = !inCodeBlock;
			continue;
		}

		if (inCodeBlock || line.startsWith("<!--")) {
			continue;
		}

		// Multi-line Obsidian comment block: everything until the closing %% is ignored.
		if (inCommentBlock) {
			if (line.includes("%%")) {
				inCommentBlock = false;
			}
			continue;
		}

		// Lines opening a %% comment either close it on the same line
		// (`%% note %%`) or start a block; either way they yield no word.
		if (line.startsWith("%%")) {
			if (!line.includes("%%", 2)) {
				inCommentBlock = true;
			}
			continue;
		}

		// Trailing inline comment: `word %% note %%` keeps the word.
		const commentIndex = line.indexOf("%%");
		if (commentIndex !== -1) {
			line = line.slice(0, commentIndex).trim();
			if (!line) {
				continue;
			}
		}

		// Strip markdown prefixes, then keep only the first token:
		// text after whitespace is not part of the word.
		const candidate = line
			.replace(/^#+\s+/, "")
			.replace(/^>\s+/, "")
			.replace(/^[-*+]\s+/, "")
			.replace(/^\d+[.)]\s+/, "")
			.split(/\s+/)[0];

		if (candidate) {
			words.push(candidate);
		}
	}

	return words;
}

export function buildAuthoritativeNoteContent(words: string[], originalContent: string): string {
	const { frontmatter } = splitFrontmatter(originalContent);
	const cleaned = words.map((word) => word.trim()).filter((word) => word.length > 0);
	const body = cleaned.join("\n");
	const suffix = body.length > 0 ? "\n" : "";
	if (!frontmatter) {
		return `${body}${suffix}`;
	}

	return `${frontmatter}\n${body}${suffix}`;
}
