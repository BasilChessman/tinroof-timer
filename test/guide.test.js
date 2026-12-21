'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const DIR = path.join(__dirname, '..', 'src', 'renderer', 'guide')
const html = fs.readFileSync(path.join(DIR, 'index.html'), 'utf8')
const all = (re) => [...html.matchAll(re)].map((m) => m[1])

test('user guide: every image is there, described and used', () => {
	const used = all(/<img src="([^"]+)"/g)
	for (const src of used) assert.ok(fs.existsSync(path.join(DIR, src)), src)
	assert.equal(all(/(<img [^>]*alt="[^"]+")/g).length, used.length)
	assert.deepEqual(fs.readdirSync(path.join(DIR, 'img')).filter((f) => f.endsWith('.png')).sort(), used.map((s) => path.basename(s)).sort())
})

test('user guide: links inside the guide point at a section', () => {
	const ids = new Set(all(/ id="([^"]+)"/g))
	for (const id of all(/href="#([^"]+)"/g)) assert.ok(ids.has(id), id)
})
