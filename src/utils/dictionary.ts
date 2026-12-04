interface WordLine {
	index: number;
	word: string;
}

// Shared parser: walks the file line by line (with original indices so
// removals can edit files in place) and yields the word each line defines.
// Ignored: frontmatter, ``` code fences, HTML comments, Obsidian %% comments
// (single-line and multi-line), markdown prefixes, and any text after the
// first whitespace.
function iterateWordLines(content: string): WordLine[] {
	const lines = content.split(/\r?\n/);
	const results: WordLine[] = [];
	let inCodeBlock = false;
	let inCommentBlock = false;

	let start = 0;
	if (lines[0]?.trim() === "---") {
		for (let i = 1; i < lines.length; i += 1) {
			if (lines[i]?.trim() === "---") {
				start = i + 1;
				break;
			}
		}
	}

	for (let index = start; index < lines.length; index += 1) {
		let line = (lines[index] ?? "").trim();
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
			results.push({ index, word: candidate });
		}
	}

	return results;
}

export function extractLineWordsFromNote(content: string): string[] {
	return iterateWordLines(content).map((entry) => entry.word);
}

// Drops only the lines whose parsed word (case-insensitively) is in the set;
// comments, frontmatter, and every other line survive untouched.
export function removeWordLines(content: string, loweredWords: ReadonlySet<string>): string {
	const doomed = new Set(
		iterateWordLines(content)
			.filter((entry) => loweredWords.has(entry.word.toLowerCase()))
			.map((entry) => entry.index)
	);
	if (doomed.size === 0) {
		return content;
	}
	return content
		.split(/\r?\n/)
		.filter((_, index) => !doomed.has(index))
		.join("\n");
}

export function appendWords(content: string, newWords: string[]): string {
	const cleaned = newWords.map((word) => word.trim()).filter((word) => word.length > 0);
	if (cleaned.length === 0) {
		return content;
	}
	const block = `${cleaned.join("\n")}\n`;
	if (!content) {
		return block;
	}
	return content.endsWith("\n") ? `${content}${block}` : `${content}\n${block}`;
}
