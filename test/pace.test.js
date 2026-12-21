'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { TimerEngine } = require('../src/main/timer')
const { handleCommand, stateJson } = require('../src/main/protocol')

function setup(minutes, opts = {}) {
	const c = { t: 1_800_000_000_000 }
	const e = new TimerEngine({ now: () => c.t, ...opts })
	e.reset(minutes * 60000)
	const runs = []
	e.on('run', (r) => runs.push(r))
	return { c, e, runs, min: (m) => (c.t += m * 60000) }
}
const near = (a, b, tol = 2) => assert.ok(Math.abs(a - b) <= tol, `${a} is not about ${b}`)

test('pace: 5% reaches zero early, and overtime then runs in real time', () => {
	const { c, e } = setup(21)
	assert.ok(e.setPace(5)) // may be set before Go
	const start = c.t
	e.go()
	near(e.endTime(), start + 20 * 60000)
	near(e.shavedAtZeroMs(), 60000)
	c.t = start + 10 * 60000
	near(e.remainingMs(), 10.5 * 60000)
	near(e.elapsedMs(), 10 * 60000) // elapsed is real
	near(e.shavedMs(), 30000)
	c.t = start + 20 * 60000 + 30000
	near(e.remainingMs(), -30000)
	near(e.shavedMs(), 60000)
	near(e.endTime(), start + 20 * 60000)
})

test('pace: changing it, pausing and jogging never makes the time jump', () => {
	const { e, min } = setup(20)
	e.go()
	min(5)
	for (const change of [() => e.setPace(10), () => e.setPace(3), () => e.pause(), () => e.go(), () => e.setPace(0)]) {
		const before = e.remainingMs()
		change()
		near(e.remainingMs(), before)
		min(e.state === 'PAUSED' ? 0 : 1)
	}
	const r = e.remainingMs()
	const saved = e.shavedMs()
	near(saved, 60000 * 0.1 + 60000 * 0.03 * 2)
	min(1) // back to normal: no more is taken off
	near(e.remainingMs(), r - 60000)
	near(e.shavedMs(), saved)
	e.jog(60000)
	near(e.remainingMs(), r)
	near(e.shavedMs(), saved)
})

test('pace: ends with the timer, so the next speaker gets real time', () => {
	const { c, e } = setup(10)
	for (const next of [() => e.reset(), () => e.reset(300000), () => e.start(300000), () => e.setTarget(c.t + 600000)]) {
		e.reset(600000)
		e.setPace(10)
		next()
		assert.equal(e.pace, 0)
		assert.equal(e.shavedMs(), 0)
	}
})

test('pace: the run log keeps real times', () => {
	const { e, runs, min } = setup(21)
	e.setPace(5)
	e.go()
	min(20.5) // the display says 0:30 over, but 21 minutes were given and 20:30 used
	e.reset()
	assert.deepEqual([runs[0].plannedSeconds, runs[0].ranSeconds, runs[0].overSeconds], [1260, 1230, 0])
	e.setPace(5)
	e.go()
	min(22)
	e.reset()
	assert.deepEqual([runs[1].plannedSeconds, runs[1].ranSeconds, runs[1].overSeconds], [1260, 1320, 60])
})

test('pace: stop at zero stops at the early zero', () => {
	const { e, runs, min } = setup(21, { stopAtZero: true })
	e.setPace(5)
	e.go()
	min(25)
	assert.equal(e.snapshot().finished, true)
	near(e.elapsedMs(), 20 * 60000)
	assert.deepEqual([runs[0].plannedSeconds, runs[0].ranSeconds, runs[0].overSeconds], [1260, 1200, 0])
	e.go() // runs again from the top, in real time
	assert.equal(e.pace, 0)
})

test('pace: not for end times or a stopwatch; PACE command and state', () => {
	const { c, e } = setup(10)
	const cmd = (l) => handleCommand(l, {}, { engine: e }).reply
	assert.equal(cmd('PACE 5'), 'OK')
	assert.equal(stateJson(e.snapshot()).pace, 5)
	assert.equal(cmd('pace 0'), 'OK')
	for (const bad of ['PACE', 'PACE 16', 'PACE -3', 'PACE fast']) assert.equal(cmd(bad), 'ERROR')
	assert.equal(cmd('PACE DOWN'), 'IGNORED') // already normal
	assert.equal(cmd('PACE UP'), 'OK')
	assert.equal(e.pace, 1)
	e.setPace(15)
	assert.equal(cmd('PACE UP'), 'IGNORED')
	assert.equal(cmd('PACE DOWN'), 'OK')
	assert.equal(e.pace, 14)
	e.setTarget(c.t + 600000)
	assert.equal(cmd('PACE UP'), 'IGNORED')
	assert.equal(cmd('PACE 5'), 'IGNORED')
	e.reset(0)
	assert.equal(cmd('PACE 5'), 'IGNORED')
})
