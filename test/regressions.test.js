'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const net = require('node:net')
const { TimerEngine } = require('../src/main/timer')
const { parseSpeakerTime, normalize } = require('../src/main/speakers')
const { Settings, DEFAULTS } = require('../src/main/settings')
const { buildView } = require('../src/main/view')
const { NetworkServices } = require('../src/main/network')

const at = (h, m, s = 0) => new Date(2026, 10, 10, h, m, s).getTime()

test('a loaded end time that passes before Go waits at zero', () => {
	let t = at(9, 0)
	const e = new TimerEngine({ now: () => t })
	e.setTarget(at(9, 10))
	t = at(9, 15)
	assert.equal(e.snapshot().seconds, 0)
	assert.equal(e.snapshot().overtime, false)
	e.reset()
	assert.equal(e.snapshot().seconds, 0)
	assert.ok(e.jog(60000)) // counts from now, not from the end time that has gone
	assert.equal(e.target, at(9, 16))
	assert.equal(e.snapshot().seconds, 60)
	e.setTarget(at(9, 20))
	t = at(9, 21)
	assert.ok(e.go()) // starting late goes straight into overtime
	assert.equal(e.snapshot().seconds, -60)
})

test('stop at zero with an end time: jog after finishing, and no start once it has passed', () => {
	let t = at(9, 0)
	const e = new TimerEngine({ now: () => t, stopAtZero: true })
	e.startTarget(at(9, 1))
	t = at(9, 5)
	assert.equal(e.snapshot().finished, true)
	assert.ok(e.jog(60000))
	assert.equal(e.snapshot().seconds, 60)
	assert.ok(e.go())
	t = at(9, 10)
	e.snapshot()
	e.reset()
	assert.equal(e.go(), false)
})

test('expected end time is steady while running, also after a jog', () => {
	let t = 1000
	const e = new TimerEngine({ now: () => t++ }) // time moves between calls
	e.start(60000)
	const end = e.endTime()
	assert.equal(e.endTime(), end)
	e.jog(60000)
	assert.ok(Math.abs(e.endTime() - end - 60000) < 10)
})

test('renaming the live speaker also renames the run in progress', () => {
	let t = 0
	const e = new TimerEngine({ now: () => t })
	const runs = []
	e.on('run', (r) => runs.push(r))
	e.reset(60000)
	e.setLabel('Alice', 'a')
	e.go()
	t += 5000
	e.renameLabel('Alicia')
	e.reset(1000)
	assert.equal(runs[0].label, 'Alicia')
})

test('end times are checked and stored as 24-hour time', () => {
	assert.equal(parseSpeakerTime('@25:99'), null)
	const until = (u) => normalize({ name: 'x', type: 'until', until: u }).until
	assert.equal(until('2:15pm'), '14:15')
	assert.equal(until('9:05'), '09:05')
	assert.equal(until('10.30.15'), '10:30:15')
	assert.equal(until('99:99'), '')
})

test('settings: invalid ports and ids never reach the network services', () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-'))
	fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ settingsVersion: 1, webPort: 80.5, tcpPort: 0 }))
	const s = new Settings(dir)
	assert.equal(s.data.webPort, 8181)
	assert.equal(s.data.tcpPort, 61002)
	s.update({ webPort: 9000 })
	s.update({ webPort: 9000.5, udpId: 20 })
	assert.equal(s.data.webPort, 9000)
	assert.equal(s.data.udpId, 15)
	fs.rmSync(dir, { recursive: true })
})

test('HTTP: malformed URL, empty command, and /timer.txt with hold at zero', async () => {
	let t = 0
	const engine = new TimerEngine({ now: () => t })
	const s = { ...DEFAULTS, atZero: 'hold' }
	const n = new NetworkServices({ engine, getSettings: () => s, getView: () => buildView(engine.snapshot(), s), appVersion: '1' })
	n.startHttp(0)
	await new Promise((r) => n.httpServer.once('listening', r))
	const get = (p) =>
		new Promise((res, rej) => {
			const c = net.connect(n.httpServer.address().port, '127.0.0.1', () => c.write(`GET ${p} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`))
			let b = ''
			c.on('data', (d) => (b += d))
			c.on('error', rej)
			c.on('close', () => res(b))
		})
	assert.match(await get('//'), /^HTTP\/1.1 400/)
	assert.match(await get('/api/command'), /ERROR/)
	engine.start(1000)
	t += 5000
	assert.match(await get('/timer.txt'), />00:00</)
	await new Promise((r) => n.httpServer.close(r))
})
