// Small, dependency-free markdown renderer for the assistant transcript.
// It builds DOM nodes with textContent only: there is no innerHTML path, so
// pasted HTML and <script> are shown as text and never executed.
(() => {
	'use strict';

	function safeUrl(value) {
		const text = String(value || '').trim();
		if (!text) return null;
		// Allow same-site paths such as /?item=... (the assistant's links to a
		// title). Resolve them against this origin; javascript: and other
		// schemes are still rejected, and external http(s) links keep working.
		const base = typeof location !== 'undefined' && location.origin ? location.origin : 'http://localhost';
		try {
			const url = new URL(text, base);
			return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null;
		} catch { return null; }
	}

	function appendText(parent, text) {
		if (text) parent.appendChild(document.createTextNode(String(text)));
	}

	const INLINE = /(`([^`]+)`)|(\[([^\]]+)\]\(([^)\s]+)\))|(\*\*([^*]+)\*\*)|(__([^_]+)__)|(\*([^*]+)\*)|(_([^_]+)_)/g;

	function renderInline(parent, text) {
		const source = String(text ?? '');
		const pattern = new RegExp(INLINE.source, 'g');
		let last = 0;
		let match;
		while ((match = pattern.exec(source))) {
			if (match.index > last) appendText(parent, source.slice(last, match.index));
			if (match[2] !== undefined) {
				const code = document.createElement('code');
				code.textContent = match[2];
				parent.appendChild(code);
			} else if (match[4] !== undefined) {
				const label = match[4];
				const href = safeUrl(match[5]);
				const image = match.index > 0 && source[match.index - 1] === '!';
				if (!href || image) appendText(parent, label);
				else {
					const link = document.createElement('a');
					link.href = href;
					link.target = '_blank';
					link.rel = 'noopener noreferrer';
					renderInline(link, label);
					parent.appendChild(link);
				}
			} else if (match[7] !== undefined || match[9] !== undefined) {
				const strong = document.createElement('strong');
				renderInline(strong, match[7] ?? match[9]);
				parent.appendChild(strong);
			} else if (match[11] !== undefined || match[13] !== undefined) {
				const em = document.createElement('em');
				renderInline(em, match[11] ?? match[13]);
				parent.appendChild(em);
			}
			last = pattern.lastIndex;
		}
		if (last < source.length) appendText(parent, source.slice(last));
	}

	function splitRow(line) {
		let value = String(line || '').trim();
		if (value.startsWith('|')) value = value.slice(1);
		if (value.endsWith('|')) value = value.slice(0, -1);
		return value.split('|').map(cell => cell.trim());
	}

	function isTableSeparator(line) {
		const cells = splitRow(line);
		return cells.length > 0 && cells.every(cell => /^:?-{2,}:?$/.test(cell));
	}

	function isTableStart(lines, index) {
		return index + 1 < lines.length && lines[index].includes('|') && isTableSeparator(lines[index + 1]);
	}

	function renderBlocks(parent, text) {
		const lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n');
		let index = 0;
		while (index < lines.length) {
			const line = lines[index];
			if (!line.trim()) { index += 1; continue; }

			if (/^```/.test(line.trim())) {
				const language = line.trim().slice(3).trim();
				const codeLines = [];
				index += 1;
				while (index < lines.length && !/^```/.test(lines[index].trim())) codeLines.push(lines[index++]);
				if (index < lines.length) index += 1;
				const pre = document.createElement('pre');
				const code = document.createElement('code');
				if (language) code.className = 'language-' + language.replace(/[^a-z0-9_-]/gi, '').slice(0, 24);
				code.textContent = codeLines.join('\n');
				pre.appendChild(code);
				parent.appendChild(pre);
				continue;
			}

			const heading = /^(#{1,6})\s+(.+)$/.exec(line);
			if (heading) {
				const node = document.createElement('h' + heading[1].length);
				renderInline(node, heading[2]);
				parent.appendChild(node);
				index += 1;
				continue;
			}

			if (/^\s*>\s?/.test(line)) {
				const quote = document.createElement('blockquote');
				const inner = [];
				while (index < lines.length && /^\s*>\s?/.test(lines[index])) {
					inner.push(lines[index].replace(/^\s*>\s?/, ''));
					index += 1;
				}
				renderBlocks(quote, inner.join('\n'));
				parent.appendChild(quote);
				continue;
			}

			if (/^\s*(?:[-*+]|\d+\.)\s+/.test(line)) {
				const ordered = /^\s*\d+\.\s+/.test(line);
				const list = document.createElement(ordered ? 'ol' : 'ul');
				while (index < lines.length) {
					const item = /^\s*(?:[-*+]|\d+\.)\s+(.+)$/.exec(lines[index]);
					if (!item) break;
					const li = document.createElement('li');
					renderInline(li, item[1]);
					list.appendChild(li);
					index += 1;
				}
				parent.appendChild(list);
				continue;
			}

			if (isTableStart(lines, index)) {
				const header = splitRow(lines[index]);
				const table = document.createElement('table');
				const head = document.createElement('thead');
				const headRow = document.createElement('tr');
				for (const cell of header) {
					const th = document.createElement('th');
					renderInline(th, cell);
					headRow.appendChild(th);
				}
				head.appendChild(headRow);
				table.appendChild(head);
				index += 2;
				const body = document.createElement('tbody');
				while (index < lines.length && lines[index].trim() && lines[index].includes('|')) {
					const cells = splitRow(lines[index]);
					const row = document.createElement('tr');
					for (let column = 0; column < header.length; column += 1) {
						const td = document.createElement('td');
						renderInline(td, cells[column] || '');
						row.appendChild(td);
					}
					body.appendChild(row);
					index += 1;
				}
				table.appendChild(body);
				const wrap = document.createElement('div');
				wrap.className = 'md-table';
				wrap.appendChild(table);
				parent.appendChild(wrap);
				continue;
			}

			if (/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
				parent.appendChild(document.createElement('hr'));
				index += 1;
				continue;
			}

			const paragraph = [];
			while (index < lines.length && lines[index].trim()
				&& !/^```/.test(lines[index].trim())
				&& !/^(#{1,6})\s+/.test(lines[index])
				&& !/^\s*>\s?/.test(lines[index])
				&& !/^\s*(?:[-*+]|\d+\.)\s+/.test(lines[index])
				&& !isTableStart(lines, index)) {
				paragraph.push(lines[index]);
				index += 1;
			}
			const p = document.createElement('p');
			paragraph.forEach((value, number) => {
				if (number) p.appendChild(document.createElement('br'));
				renderInline(p, value);
			});
			parent.appendChild(p);
		}
	}

	function renderMarkdown(text) {
		const fragment = document.createDocumentFragment();
		renderBlocks(fragment, text);
		return fragment;
	}

	const api = { renderMarkdown, renderInline, safeUrl };
	if (typeof window !== 'undefined') window.TellyboxMarkdown = api;
	if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
