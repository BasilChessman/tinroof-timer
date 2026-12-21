'use strict'
// Core countdown engine. Pure logic, no Electron/network dependencies.
// Time is injected (now()) so it can be unit-tested deterministically.

const { EventEmitter } = require('node:events')

const MAX_MS = (99 * 3600 + 59 * 60 + 59) * 1000 // 99:59:59
const STATES = Object.freeze({ STOPPED: 'STOPPED', PLAYING: 'PLAYING', PAUSED: 'PAUSED' })
const MODES = Object.freeze(['TIMER', 'CLOCK', 'BLACK', 'TEST'])
const PACE_MAX = 15 // percent faster than real time
const MESSAGE_MAX = 90 // longer messages are truncated

function pad2(n) {
	return String(n).padStart(2, '0')
}

/** Whole seconds shown for a remaining-ms value (counts "up" through each second like a stage clock). */
function displaySeconds(ms) {
	const s = Math.ceil(ms / 1000)
	return s === 0 ? 0 : s // normalize -0
}

/** hh:mm:ss of an absolute number of seconds. */
function hms(totalSeconds) {
	const t = Math.abs(totalSeconds)
	return `${pad2(Math.floor(t / 3600))}:${pad2(Math.floor((t % 3600) / 60))}:${pad2(t % 60)}`
}

/**
 * Parse a duration for RESET / START: integer minutes ("25"),
 * hh:mm ("01:30") or hh:mm:ss ("00:05:30"). Returns ms or null when invalid.
 */
function parseDuration(text) {
	if (text == null) return null
	const str = String(text).trim()
	const m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(str)
	if (m) {
		const h = +m[1]
		const mi = +m[2]
		const s = m[3] === undefined ? 0 : +m[3]
		if (h >= 100 || mi >= 60 || s >= 60) return null
		return (h * 3600 + mi * 60 + s) * 1000
	}
	if (/^\d+$/.test(str)) {
		const ms = +str * 60000
		return ms <= MAX_MS ? ms : null
	}
	return null
}

/**
 * Parse a time of day ("14:30", "14:30:15", "2:30pm", "2:30 PM") into the next
 * occurrence as epoch ms (today, or tomorrow if that time has already passed).
 */
function parseTimeOfDay(text, nowMs = Date.now()) {
	if (text == null) return null
	const m = /^\s*(\d{1,2})[:.](\d{2})(?:[:.](\d{2}))?\s*([ap]\.?m\.?)?\s*$/i.exec(String(text))
	if (!m) return null
	let h = +m[1]
	const mi = +m[2]
	const s = m[3] === undefined ? 0 : +m[3]
	if (mi >= 60 || s >= 60) return null
	if (m[4]) {
		if (h < 1 || h > 12) return null
		const pm = m[4][0].toLowerCase() === 'p'
		h = (h % 12) + (pm ? 12 : 0)
	} else if (h > 23) return null
	const d = new Date(nowMs)
	d.setHours(h, mi, s, 0)
	if (d.getTime() <= nowMs) d.setDate(d.getDate() + 1)
	return d.getTime()
}

class TimerEngine extends EventEmitter {
	constructor({ now = () => Date.now(), stopAtZero = false } = {}) {
		super()
		this.now = now
		this.stopAtZero = stopAtZero
		this.state = STATES.STOPPED
		this.duration = 5 * 60000 // last set duration
		this.remainingAtAnchor = this.duration // remaining ms at anchor time
		this.anchor = 0 // now() when last started/resumed
		this.elapsedAtAnchor = 0
		this.mode = 'TIMER'
		this.message = ''
		this.messageSeq = 0 // increments every time a message is (re)sent, used to trigger flash
		this.messageFlashSeq = 0 // increments only on an explicit flash request (always flashes)
		this.finished = false // reached zero with stopAtZero
		this.target = null // epoch ms when counting down to a time of day
		this.label = '' // e.g. current speaker name
		this.tag = '' // caller's id for the label (e.g. speaker id), copied into run records
		this.pace = 0 // percent faster than real time, until zero (never in overtime)
		this.shavedAtAnchor = 0 // ms the pace had taken off by the anchor time
		this.run = null // the run in progress: set by go() from stopped, ended by reset/finish
	}

	// ---- derived values -------------------------------------------------
	get stopwatch() {
		return this.target == null && this.duration === 0
	}

	/** Pace only applies to durations: an end time of day is fixed, and a stopwatch has no end. */
	canPace() {
		return this.target == null && !this.stopwatch
	}

	_rate() {
		return this.canPace() ? 1 + this.pace / 100 : 1
	}

	/** Remaining ms after dt ms of real running time: quicker down to zero, then real time in overtime. */
	_remainingAfter(dt) {
		const r = this.remainingAtAnchor
		const rate = this._rate()
		if (rate === 1 || r <= 0) return r - dt
		const toZero = r / rate
		return dt <= toZero ? r - dt * rate : toZero - dt
	}

	/** Ms the pace has taken off so far. */
	shavedMs() {
		if (this.state !== STATES.PLAYING || !this.canPace()) return this.shavedAtAnchor
		const dt = this.now() - this.anchor
		return this.shavedAtAnchor + (this.remainingAtAnchor - this._remainingAfter(dt) - dt)
	}

	/** Ms the pace will have taken off by the time the countdown reaches zero. */
	shavedAtZeroMs() {
		const r = Math.max(0, this.remainingMs())
		return this.shavedMs() + r - r / this._rate()
	}

	remainingMs() {
		if (this.target != null) {
			// Time-of-day mode: remaining follows the wall clock, except while paused (frozen)
			if (this.state === STATES.PAUSED || this.finished) return this.remainingAtAnchor
			const r = this.target - this.now()
			if (this.state === STATES.PLAYING && this.stopAtZero && r <= 0) {
				this._finish()
				return 0
			}
			// loaded but not running: wait at zero, a timer that isn't running can't be in overtime
			return this.state === STATES.STOPPED ? Math.max(0, r) : r
		}
		if (this.state === STATES.PLAYING) {
			const r = this._remainingAfter(this.now() - this.anchor)
			if (this.stopAtZero && !this.stopwatch && r <= 0) {
				this._finish()
				return 0
			}
			return r
		}
		return this.remainingAtAnchor
	}

	elapsedMs() {
		if (this.state === STATES.PLAYING) return this.elapsedAtAnchor + (this.now() - this.anchor)
		return this.elapsedAtAnchor
	}

	/** Seconds remaining as integer (negative = overtime). In stopwatch mode, elapsed seconds (positive). */
	seconds() {
		if (this.stopwatch) return Math.floor(this.elapsedMs() / 1000)
		return displaySeconds(this.remainingMs())
	}

	overtime() {
		return !this.stopwatch && this.seconds() < 0
	}

	/** End time of day (ms epoch) if running/paused, else null. */
	endTime() {
		if (this.target != null) return this.target
		if (this.stopwatch || this.state === STATES.STOPPED) return null
		// from the anchor, not now(), so it doesn't wobble by a millisecond while running
		// this is the real end time, so it includes what the pace will take off
		const r = this.remainingAtAnchor
		const left = r > 0 ? r / this._rate() : r
		return (this.state === STATES.PLAYING ? this.anchor : this.now()) + left
	}

	// ---- control --------------------------------------------------------
	_finish() {
		// ran until zero: elapsed grows by the time that was left at the last anchor
		const left = this.target != null ? Math.max(0, this.target - this.anchor) : this.remainingAtAnchor / this._rate()
		if (this.target == null) this.shavedAtAnchor += this.remainingAtAnchor - left
		this.state = STATES.STOPPED
		this.elapsedAtAnchor += left
		this.remainingAtAnchor = 0
		this.finished = true
		this._endRun()
		this.emit('change', 'finished')
	}

	/**
	 * Close the current run (start from stopped until reset, new time, or stop-at-zero) and
	 * emit a 'run' record: how long the timer actually ran, excluding pauses, and the overtime.
	 */
	_endRun() {
		if (!this.run) return
		const remaining = this.remainingMs() // may hit stop-at-zero, which ends the run itself
		if (!this.run) return
		const run = this.run
		this.run = null
		const elapsed = this.elapsedMs()
		if (elapsed < 1000) return // started and stopped straight away: not worth recording
		const ran = Math.floor(elapsed / 1000)
		const rem = this.stopwatch ? 0 : displaySeconds(remaining)
		let planned = Math.max(0, ran + rem)
		let over = Math.max(0, -rem)
		const shaved = this.shavedMs()
		if (shaved > 0) {
			// the log is real time: what they were given, and whether they really went past it
			planned = Math.max(0, Math.round((elapsed + remaining + shaved) / 1000))
			over = Math.max(0, ran - planned)
		}
		this.emit('run', {
			label: run.label,
			tag: run.tag,
			startedAt: run.startedAt,
			endedAt: this.now(),
			stopwatch: this.stopwatch,
			plannedSeconds: this.stopwatch ? 0 : planned,
			ranSeconds: ran,
			overSeconds: over,
		})
	}

	/** End the current run now (e.g. when quitting) without changing the timer. */
	endRun() {
		this._endRun()
	}

	go() {
		if (this.state === STATES.PLAYING) return false
		// end time already reached (with stop at zero there is nothing left to run)
		if (this.target != null && (this.finished || (this.stopAtZero && this.state === STATES.STOPPED && this.target <= this.now()))) return false
		if (this.state === STATES.STOPPED && this.finished) {
			// Starting again after stop-at-zero restarts with last duration
			this.remainingAtAnchor = this.duration
			this.elapsedAtAnchor = 0
			this.finished = false
			this._clearPace()
		}
		this.anchor = this.now()
		if (!this.run) this.run = { label: this.label, tag: this.tag, startedAt: this.anchor }
		this.state = STATES.PLAYING
		this.emit('change', 'go')
		return true
	}

	pause() {
		if (this.state !== STATES.PLAYING) return false
		const r = this.remainingMs()
		if (this.state !== STATES.PLAYING) return false // stopAtZero fired
		this.shavedAtAnchor = this.shavedMs()
		this.elapsedAtAnchor = this.elapsedMs()
		this.remainingAtAnchor = r
		this.state = STATES.PAUSED
		this.emit('change', 'pause')
		return true
	}

	togglePause() {
		return this.state === STATES.PLAYING ? this.pause() : this.go()
	}

	/**
	 * Stop and load a duration. Without an argument reloads the last duration
	 * (or, in time-of-day mode, re-arms the same end time). A new duration leaves
	 * time-of-day mode and clears the label.
	 */
	reset(ms) {
		if (ms != null && (!Number.isFinite(ms) || ms < 0 || ms > MAX_MS)) return false
		this._endRun()
		this._clearPace()
		if (ms != null) {
			this.duration = Math.round(ms)
			this.target = null
			this.label = ''
			this.tag = ''
		}
		this.state = STATES.STOPPED
		this.elapsedAtAnchor = 0
		this.finished = false
		if (this.target != null) {
			this.duration = Math.max(0, this.target - this.now())
			this.remainingAtAnchor = this.duration
		} else this.remainingAtAnchor = this.duration
		this.emit('change', 'reset')
		return true
	}

	/** Set duration and start immediately. */
	start(ms) {
		if (!this.reset(ms)) return false
		return this.go()
	}

	/** Count down to a time of day (epoch ms). Stops the timer; call go() to run. */
	setTarget(epochMs) {
		const left = epochMs - this.now()
		if (!Number.isFinite(epochMs) || left <= 0 || left > MAX_MS) return false
		this._endRun()
		this._clearPace()
		this.target = epochMs
		this.label = ''
		this.tag = ''
		this.duration = left
		this.remainingAtAnchor = left
		this.elapsedAtAnchor = 0
		this.state = STATES.STOPPED
		this.finished = false
		this.emit('change', 'target')
		return true
	}

	startTarget(epochMs) {
		return this.setTarget(epochMs) && this.go()
	}

	/** Rename the current label (e.g. the live speaker was renamed), including in the run in progress. */
	renameLabel(text) {
		this.label = String(text ?? '').slice(0, 60)
		if (this.run && this.run.tag === this.tag) this.run.label = this.label
		this.emit('change', 'label')
	}

	setLabel(text, tag = '') {
		this.label = String(text ?? '').slice(0, 60)
		this.tag = String(tag ?? '')
		this.emit('change', 'label')
		return true
	}

	/**
	 * Add (or remove) time from the remaining time. 
	 * result must stay > 0 and <= 99:59:59, otherwise the jog is ignored.
	 */
	jog(deltaMs) {
		if (this.stopwatch && this.state === STATES.STOPPED) return false
		const r = this.remainingMs()
		const next = r + deltaMs
		if (this.stopwatch) {
			// in stopwatch mode jog moves elapsed instead
			const e = this.elapsedMs() + deltaMs
			if (e < 0 || e > MAX_MS) return false
			this.elapsedAtAnchor = e
			this.anchor = this.now()
			this.emit('change', 'jog')
			return true
		}
		if (next <= 0 || next > MAX_MS) return false
		if (this.target != null) {
			// time-of-day mode: jog moves the end time (from now, if it has already gone by)
			if (this.state === STATES.STOPPED) this.target = Math.max(this.target, this.now())
			this.target += deltaMs
			this.duration = Math.max(0, this.duration + deltaMs)
			if (this.state !== STATES.PLAYING) this.remainingAtAnchor = next
			this.finished = false
			this.emit('change', 'jog')
			return true
		}
		if (this.state === STATES.PLAYING) {
			this.shavedAtAnchor = this.shavedMs()
			this.remainingAtAnchor = next
			this.elapsedAtAnchor = this.elapsedMs()
			this.anchor = this.now()
		} else {
			this.remainingAtAnchor = next
			if (this.state === STATES.STOPPED) {
				this.duration = next
				this.finished = false
			}
		}
		this.emit('change', 'jog')
		return true
	}

	_clearPace() {
		this.pace = 0
		this.shavedAtAnchor = 0
	}

	/**
	 * Run the countdown a few percent fast (0 = real time) so it reaches zero early. The time shown
	 * never jumps. Lasts until the next reset or new time, so it can't carry over to the next speaker.
	 */
	setPace(percent) {
		const p = Number(percent)
		if (!Number.isFinite(p) || p < 0 || p > PACE_MAX) return false
		if (p > 0 && !this.canPace()) return false
		if (this.state === STATES.PLAYING && this.canPace()) {
			const r = this.remainingMs()
			if (this.state !== STATES.PLAYING) return false // stopAtZero fired
			this.shavedAtAnchor = this.shavedMs()
			this.elapsedAtAnchor = this.elapsedMs()
			this.remainingAtAnchor = r
			this.anchor = this.now()
		}
		this.pace = p
		this.emit('change', 'pace')
		return true
	}

	/** Fine tuning: nudge the pace by a few percent, stopping at 0 and PACE_MAX. */
	stepPace(delta) {
		const p = Math.max(0, Math.min(PACE_MAX, this.pace + Number(delta)))
		return p !== this.pace && this.setPace(p)
	}

	setMode(mode) {
		mode = String(mode).toUpperCase()
		if (!MODES.includes(mode)) return false
		this.mode = mode
		this.emit('change', 'mode')
		return true
	}

	setMessage(text) {
		text = String(text ?? '').replace(/[\r\n]+/g, ' ').trim().slice(0, MESSAGE_MAX)
		this.message = text
		this.messageSeq++
		this.emit('change', 'message')
		return true
	}

	clearMessage() {
		this.message = ''
		this.emit('change', 'message')
		return true
	}

	/** Re-trigger the flash on the current message. */
	flashMessage() {
		if (!this.message) return false
		this.messageFlashSeq++
		this.emit('change', 'message')
		return true
	}

	// ---- serializable snapshot -----------------------------------------
	snapshot() {
		const remaining = this.remainingMs() // may trigger stop-at-zero first
		const secs = this.seconds()
		const elapsedS = Math.floor(this.elapsedMs() / 1000)
		const end = this.endTime()
		const durationS = Math.round(this.duration / 1000)
		let progress = 0
		if (!this.stopwatch && this.duration > 0) {
			progress = Math.min(1, Math.max(0, 1 - remaining / this.duration))
		}
		return {
			state: this.state,
			mode: this.mode,
			stopwatch: this.stopwatch,
			seconds: secs, // signed: negative = overtime (countdown); elapsed (stopwatch)
			remainingMs: remaining,
			overtime: !this.stopwatch && secs < 0,
			time: hms(secs), // hh:mm:ss, unsigned
			sign: !this.stopwatch && secs < 0 ? '-' : '+',
			elapsedSeconds: elapsedS,
			elapsed: hms(elapsedS),
			durationSeconds: durationS,
			duration: hms(durationS),
			endTime: end,
			progress,
			message: this.message,
			messageSeq: this.messageSeq,
			messageFlashSeq: this.messageFlashSeq,
			finished: this.finished,
			target: this.target, // epoch ms in time-of-day mode, else null
			label: this.label,
			pace: this.pace,
			canPace: this.canPace(),
			shavedSeconds: Math.round(this.shavedMs() / 1000),
			shavedAtZeroSeconds: this.canPace() ? Math.round(this.shavedAtZeroMs() / 1000) : 0,
		}
	}
}

module.exports = { TimerEngine, STATES, MODES, MAX_MS, MESSAGE_MAX, PACE_MAX, parseDuration, parseTimeOfDay, hms, pad2, displaySeconds }
