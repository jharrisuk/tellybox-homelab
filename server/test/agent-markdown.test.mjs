import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const markdownSource = readFileSync(new URL('../public/agent-markdown.js', import.meta.url), 'utf8');

function makeNode(tag) {
	const node = {
		tagName: String(tag || 'div').toUpperCase(),
		childNodes: [],
		attributes: {},
		className: '',
		href: '',
		target: '',
		rel: '',
		appendChild(child) { this.childNodes.push(child); return child; },
		replaceChildren(...children) { this.childNodes = children; },
		setAttribute(name, value) { this.attributes[name] = String(value); },
		get textContent() {
			return this.childNodes.map(child => child.nodeType === 3 ? child.textContent : child.textContent).join('');
		},
		set textContent(value) { this.childNodes = [{ nodeType: 3, textContent: String(value) }]; }
	};
	return node;
}

function makeDocument() {
	return {
		createElement: tag => makeNode(tag),
		createTextNode: text => ({ nodeType: 3, textContent: String(text) }),
		createDocumentFragment: () => makeNode('#fragment')
	};
}

function loadMarkdown() {
	const module = { exports: {} };
	const context = vm.createContext({ document: makeDocument(), module, URL, window: undefined });
	vm.runInContext(markdownSource, context);
	return module.exports;
}

function serialize(node) {
	if (!node) return '';
	if (node.nodeType === 3) return String(node.textContent).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
	const tag = node.tagName.toLowerCase();
	const attrs = [];
	if (node.className) attrs.push(` class="${node.className}"`);
	if (node.href) attrs.push(` href="${node.href}"`);
	if (node.target) attrs.push(` target="${node.target}"`);
	if (node.rel) attrs.push(` rel="${node.rel}"`);
	return `<${tag}${attrs.join('')}>${node.childNodes.map(serialize).join('')}</${tag}>`;
}

function render(text) {
	return loadMarkdown().renderMarkdown(text);
}

test('markdown renders bold, inline code, safe links and tables', () => {
	const html = serialize(render('**bold** and `code` and [site](https://example.com)\n\n| A | B |\n|---|---|\n| 1 | 2 |'));
	assert.match(html, /<strong>bold<\/strong>/);
	assert.match(html, /<code>code<\/code>/);
	assert.match(html, /<a href="https:\/\/example\.com\/" target="_blank" rel="noopener noreferrer">site<\/a>/);
	assert.match(html, /<table>/);
	assert.match(html, /<th>A<\/th>/);
	assert.match(html, /<td>1<\/td>/);
});

test('markdown shows an unterminated fence as preformatted text', () => {
	const html = serialize(render('```js\nconst a = 1;'));
	assert.match(html, /<pre><code class="language-js">const a = 1;<\/code><\/pre>/);
});

test('markdown never creates raw HTML, images or javascript links', () => {
	const html = serialize(render('<script>alert(1)</script>\n\n[click](javascript:alert(1)) ![pic](https://example.com/x.png)'));
	assert.equal(html.includes('<script>'), false);
	assert.equal(html.includes('<img'), false);
	assert.equal(html.includes('javascript:'), false);
	assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
	assert.match(html, /click/);
	assert.match(html, /!pic/);
});

test('the markdown renderer resolves same-site links for title answers', () => {
	const html = serialize(render('[Open The Circle](/?item=abc123)'));
	assert.match(html, /href="http:\/\/localhost\/\?item=abc123"/);
	assert.match(html, /target="_blank"/);
	const external = serialize(render('[site](https://example.com/x)'));
	assert.match(external, /href="https:\/\/example\.com\/x"/);
});

test('tool activity is one quiet status line, not log chips', () => {
	for (const name of ['agent.js', 'agent-chat.js']) {
		const source = readFileSync(new URL(`../public/${name}`, import.meta.url), 'utf8');
		assert.doesNotMatch(source, /Tool finished\./, name);
		assert.doesNotMatch(source, /'Tool failed\.'/, name);
		assert.match(source, /Checking that for you/, name);
	}
});

test('the markdown renderer has no innerHTML path and the transcript throttles rendering', () => {
	assert.equal(/\.innerHTML\s*=/.test(markdownSource), false);
	const agentSource = readFileSync(new URL('../public/agent.js', import.meta.url), 'utf8');
	assert.match(agentSource, /TellyboxMarkdown\?\.renderMarkdown/);
	assert.match(agentSource, /setTimeout\(flushRender, 100\)/);
	assert.match(agentSource, /case 'session\.text\.ended':/);
	assert.match(agentSource, /current\.replaceChildren/);
	assert.match(agentSource, /turn\('user', text\)/);
	assert.match(agentSource, /node\.textContent = text/);
	assert.match(agentSource, /\/api\/agent\/messages/);
	assert.match(agentSource, /needsHydrate/);
	assert.match(agentSource, /Checking Tellybox/);
	const start = agentSource.indexOf('function toolLabel');
	const end = agentSource.indexOf('\n\t}', start);
	assert.ok(start >= 0 && end > start);
	const label = new Function('return (' + agentSource.slice(start, end + 3).replace('function toolLabel', 'function') + ')')();
	assert.equal(label({ input: {} }), 'Checking Tellybox…');
	assert.equal(label({ input: { command: 'df -h' } }), 'Running a command…');
});
