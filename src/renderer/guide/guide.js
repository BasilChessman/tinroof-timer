'use strict'
// User guide: contents list, search and the right modifier key for this platform.
const isMac = navigator.platform.toUpperCase().includes('MAC')
if (isMac) document.querySelectorAll('.mod').forEach((k) => (k.textContent = '⌘'))

const sections = [...document.querySelectorAll('main section')]
const nav = document.getElementById('toc')
const links = new Map()
const parts = [] // { label, sections }: the headings in the contents list
sections.forEach((s, i) => {
	if (s.dataset.part) {
		const label = document.createElement('div')
		label.className = 'part ' + s.className
		label.textContent = s.dataset.part
		nav.appendChild(label)
		parts.push({ label, sections: [] })
	}
	parts[parts.length - 1].sections.push(s)
	s.querySelector('.head span').textContent = i + 1
	const a = document.createElement('a')
	a.href = '#' + s.id
	a.className = s.className
	const n = document.createElement('i')
	n.textContent = i + 1
	a.append(n, s.querySelector('h2').textContent)
	nav.appendChild(a)
	links.set(s, a)
})

function markCurrent() {
	const shown = sections.filter((s) => !s.hidden)
	const atEnd = window.scrollY > 0 && window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 2
	let cur = shown[0]
	for (const s of shown) if (s.getBoundingClientRect().top <= 120) cur = s
	if (atEnd) cur = shown[shown.length - 1]
	for (const [s, a] of links) a.classList.toggle('active', s === cur)
}
addEventListener('scroll', markCurrent, { passive: true })
addEventListener('resize', markCurrent)

const search = document.getElementById('search')
function filter() {
	const words = search.value.toLowerCase().split(/\s+/).filter(Boolean)
	let hits = 0
	for (const s of sections) {
		const text = s.textContent.toLowerCase()
		const match = words.every((w) => text.includes(w))
		s.hidden = !match
		links.get(s).hidden = !match
		if (match) hits++
	}
	for (const p of parts) p.label.hidden = p.sections.every((x) => x.hidden)
	// a match may be inside a closed answer
	document.querySelectorAll('details').forEach((d) => (d.open = words.length > 0 && words.some((w) => d.textContent.toLowerCase().includes(w))))
	document.getElementById('intro').hidden = words.length > 0
	document.getElementById('noHits').hidden = hits > 0
	markCurrent()
}
search.addEventListener('input', () => {
	filter()
	window.scrollTo({ top: 0, behavior: 'instant' })
})
document.addEventListener('keydown', (e) => {
	if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') {
		e.preventDefault()
		search.focus()
		search.select()
	} else if (e.key === 'Escape' && search.value) {
		search.value = ''
		filter()
	}
})
// a link inside the guide may point at a section the search has hidden
document.addEventListener('click', (e) => {
	const a = e.target.closest('main a[href^="#"]')
	if (a && search.value) {
		search.value = ''
		filter()
	}
})
markCurrent()
