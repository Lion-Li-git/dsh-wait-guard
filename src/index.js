// dsh-wait-guard — bounded waiting and no-progress polling breaker for DeepSeek Harness.
//
// Why this exists (measured):
//   * session b3a09167, 4 days: 59 job_output waits with wait: true, 5447 s of
//     blocked turns (~91 min); 52 of them used timeout_ms: 115000 — the model
//     treated the 120 s cap as a budget to sit just under, and looped.
//   * session 04e0a3ef (Epirus-Web), 11-10/11-11: turn 18 asked "why is it taking
//     50 min"; the model had the answer after 2 steps, then wrote "Answer now."
//     and emitted a run_code call anyway — 47 times in 2.3 min (log tail /
//     process check, same output) until the user pressed stop. turn 22 did 13
//     tool-only steps after "what are you doing".
//   * 7 run_code failures "Expected ',', got 'ident'" were all an unescaped
//     backtick inside a JS template literal (PowerShell `t / `n, or Markdown
//     backticks inside compress summaries). The error had no location.
//
// What it does, all through the host-plane tool pipeline:
//   1. job_output with wait: true is a bounded probe: <= 20 s per call, only
//      while the job is younger than 2 minutes, at most 40 s in total per job.
//   2. A foreground pwsh (nested in run_code, or called directly in standard
//      mode) may not declare a timeout above the program deadline — that
//      command would be cut off mid-flight or hold the whole turn.
//   3. run_code or a direct pwsh taking longer than 45 s of foreground work
//      gets a hint that says long work belongs in the background; run_code
//      dying on its deadline, or a direct pwsh that hit its timeout, gets a
//      hint naming that budget.
//   4. Four consecutive status probes (run_code/pwsh that only read job status,
//      logs, processes or the clock; or a direct no-wait job_output) inside
//      120 s are denied: answer from the state already known and end the turn.
//      A work call resets the counter, so normal long tasks are untouched.
//      When the first probe of a streak reads a job that is STILL RUNNING, its
//      result gets a reminder to end the turn and wait for the completion
//      notice instead of polling. Starting a background job (pwsh
//      run_in_background, or run_code that starts one) gets the same reminder
//      at that moment: end with a one-line status as text, do not park with a
//      placeholder - the completion notice reopens the turn. A probe that reads
//      a FINISHED job is the result, not a poll: it is not counted and resets
//      the streak. A bounded job_output({wait:true}) inside run_code is a wait,
//      never a probe; when it finishes the job it clears the streak so the next
//      read is allowed.
//   5. A no-op run_code call (a constant console.log, an empty program, a bare
//      or constant return, or description "No-op") is denied on its FIRST
//      attempt by default (noopLimit 1): a program that only prints/returns a
//      constant does nothing, and the description is not a reliable signal -
//      sessions rename the marker (Marker -> End -> Noop -> 占位). Marker
//      descriptions get a clearer reason; the cross-turn convention flag gives
//      the "previous turn" reason. A no-op that is the first call of a turn is
//      told the turn just started, and one after a job start is pointed at the
//      running job. Raising noopLimit restores the old leniency: the first N-1
//      calls pass with a correction hint.
//   6. A call whose name cannot be a tool name (whitespace, quotes, angle
//      brackets or `=`) is denied before it reaches the registry. In long
//      sessions the model copies the ACP message anchor into the call slot:
//      `<acp tokens="2.1K" type="tool:bash">m00175</acp>` arrives as the tool
//      name `acp tokens=`. That is message metadata, not a call; the denial
//      says so and tells the model to finish with plain text.
//   7. A JS parse error gets a hint naming unescaped backticks.
//   8. After the second denial of either loop, the turn is cancelled and a
//      synthetic user message asks for a text-only answer, so the model cannot
//      keep emitting denied calls forever. One auto-recovery per 120 s.
//      Bogus-name denials never cancel: the model recovers on the next step.
//   9. wait_agent (subagent foreground wait): timeout_ms above perCallMaxMs is
//      denied, and the total requested wait per agent inside probeWindowMs is
//      capped by totalBudgetMs; wait_agent's default timeout is 30 s, more than
//      perCallMaxMs, so a bare wait_agent is denied too. A timed-out wait
//      (timedOut: true) gets a reminder once per turn: the subagent is still
//      working, end the turn and let its completion notice reopen it.
//  10. Goal ("计划") tools: an active goal keeps the goal-round driver opening
//      <goal_round> turns at every idle, and during background jobs each round
//      is a status poll - session 3e271c2c ran 18 goal rounds in 25 minutes
//      before a manual pause (default cap 256). Goals are allowed while the
//      agent has no running background job. With blockGoalWhileJobs (default)
//      create_goal and update_goal resume are denied while a background job is
//      running. With pauseGoalWhileJobs (default) an active armed goal is
//      paused via ctx.goals when a background job starts, and resumed when no
//      background job is running again. allowGoal false is a hard switch that
//      denies create_goal / resume always; pause, complete, blocked, get_goal
//      and edit stay allowed so an existing goal can always be stopped.
//
// Everything fails open: unknown tools, missing services, missing jobs.
//
// Config (all optional, milliseconds; allowGoal is a boolean):
//   perCallMaxMs, youngMs, totalBudgetMs, defaultWaitMs,
//   slowProgramMs, programDeadlineMs, probeLimit, probeWindowMs, noopLimit,
//   allowGoal

const name = 'dsh-wait-guard';
const inject = ['tools'];

const DEFAULTS = Object.freeze({
	perCallMaxMs: 20000,
	youngMs: 120000,
	totalBudgetMs: 40000,
	defaultWaitMs: 30000,
	slowProgramMs: 45000,
	programDeadlineMs: 120000,
	probeLimit: 4,
	probeWindowMs: 120000,
	noopLimit: 1,
	allowGoal: true,
	blockGoalWhileJobs: true,
	pauseGoalWhileJobs: true
});

const DEADLINE_HINT = '[wait-guard] execution deadline reached is run_code own program budget, not a limit on the task or on the command. The nested call was aborted at that deadline; whatever the command already did stays done. For anything that may outlive the program, do not nest it: call pwsh with run_in_background: true, then end the turn - the completion notice opens the next one.';

const NOOP_HINT = '[loop-guard] that program only printed a constant; it did nothing. If you were finishing, write the final answer as plain assistant text next - a turn ends with text, not with a token-only call. This shape is copied from earlier turns: do not repeat it.';

function slowHint(sec, perCallMaxMs) {
	return '[wait-guard] this program held the turn for ' + sec + 's of foreground work. Anything that long belongs in the background: start it with pwsh({ run_in_background: true }), then end the turn - the completion notice opens the next one. Foreground seconds are latency the user pays for, and the program deadline will kill anything past the default budget.';
}

function slowPwshHint(sec) {
	return '[wait-guard] this command held the turn for ' + sec + 's of foreground work. Anything that long belongs in the background: call pwsh with run_in_background: true, then end the turn - the completion notice opens the next one. Foreground seconds are latency the user pays for.';
}

const PWSH_TIMEOUT_HINT = '[wait-guard] that foreground command hit its timeout and was aborted; whatever it already did stays done. Anything that may outlive the call belongs in the background: call pwsh with run_in_background: true, then end the turn - the completion notice opens the next one.';

// A program that only reads state: job status, logs, process list, clock.
const STATUS_RE = /\bjob_output\s*\(|Get-CimInstance|Get-Date\b|Get-Content\b[^\n]*(\.log|-Tail)|Get-ChildItem\b[^\n]*(log|eps)|Select-String\b[^\n]*\.log|Get-Process\b|Wait-Process\b|Test-Path\b[^\n]*log/i;

// A program that changes something: never counted as a status probe.
const WORK_RE = /writeFileSync|writeFile\s*\(|appendFileSync|Set-Content|Add-Content|Out-File|Start-Process|git\s+(add|commit|checkout|push|reset|merge)|npm\s+(install|run)|node\s+tools\/|tools\.(write|edit)\s*\(|renameSync|copyFileSync|unlinkSync|mkdirSync/i;

const PARSE_RE = /Expected ',', got 'ident'|Unexpected token|Invalid or unexpected token/i;

// A bounded `job_output({ wait: true })` is a wait the wait rules own, not a
// no-progress poll. Counting it as a status probe made the *next* call - the
// one reading the result - the fourth probe and denied it (session 563bde31,
// turn 22: step 13 waited 20 s and returned completed, step 14 was denied).
const WAIT_JOB_RE = /job_output\s*\(\s*\{[^}]*\bwait\s*:\s*true/;
// Job ids a probe reads. Used to tell "poll a running job" (no new
// information, remind to end the turn) from "read a finished job" (the result
// itself, never a no-progress probe).
const JOB_ID_RE = /job_id\s*:\s*["']([^"']+)["']/g;

const PROBE_HINT = '[loop-guard] that job is still running: polling it returns the same status, not the result. Stop polling and end this turn now by writing a one-line status as assistant text - a tool call does not end the turn. The job completion notice opens a new turn with the result. If there is other work, do that work now and read the job once after it has finished.';

// wait_agent blocks the foreground until some input arrives (or timeout). The
// model used it 20 times in one session (30 s each) while background subagents
// were working; the completion notice would have opened a new turn anyway.
const WAIT_AGENT_HINT = '[wait-guard] wait_agent returned with no new input: the subagent is still working in the background. Do not wait again; end the turn - its completion notice opens the next turn.';

// Starting a background job is the other moment the model wants to "park"
// the turn: it writes a placeholder, a Stop marker or polls, because it has
// nothing else to do until the job finishes. Tell it, at the moment the job
// starts, that ending the turn means text - the completion notice reopens it.
const JOB_START_HINT = '[loop-guard] a background job is now running. If nothing else can be done until it finishes, end this turn with a one-line status as assistant text - the completion notice opens the next turn. Do not call run_code, job_output or a placeholder to wait: a tool call does not end the turn, and polling or a no-op call will be denied.';
const JOB_START_RE = /run_in_background\s*:\s*(?:true|!0|1)\b/;
const JOB_START_RESULT_RE = /"jobId"|"kind"\s*:\s*"background"|background job|jobId/;

// Goal rounds: an active goal opens <goal_round> turns at every idle. While a
// background job runs, each round becomes a status poll - session 3e271c2c had
// 18 rounds in 25 minutes before the user paused it (default cap 256). Goals
// stay allowed; only the background-job case is blocked/paused.
const GOAL_DISABLED_REASON = '[wait-guard] create_goal is disabled here (allowGoal=false). Work in the current turn and finish with a text status; use todo_write for a checklist.';
const GOAL_DISABLED_RESUME_REASON = '[wait-guard] update_goal resume is disabled here (allowGoal=false). Leave the goal paused and work in the current turn.';
const GOAL_JOB_CREATE_REASON = '[wait-guard] a background job is running right now, so create_goal is denied: an active goal keeps opening automatic <goal_round> turns at every idle, and while the job runs every round becomes a status poll (session 3e271c2c: 18 rounds in 25 minutes). Wait for the job completion notice, end this turn with a text status, and create the goal after the job settles.';
const GOAL_JOB_RESUME_REASON = '[wait-guard] a background job is running right now, so update_goal resume is denied: the goal would auto-continue at every idle and poll the job status. Leave it paused until the job completion notice arrives.';
const GOAL_PAUSED_NOTE = '[wait-guard] the active goal was paused while this background job runs: it would otherwise keep opening <goal_round> turns that only poll status. It resumes automatically once no background job is running.';

// A run_code that does nothing: description "No-op", an empty program, a
// single constant console.log, or a bare/constant return. The last shape is the
// turn-end ritual of long sessions (session 3d1cb045, 2026-12-03: 59
// `return "done";` and 14 variants in 117 turns, always with description
// "End"), and 0.3.2 treated it as work because `/^return;?$/` only matched a
// bare return.
const NOOP_DESC_RE = /^\s*no[\s-]?op\s*$/i;
// The model's own end-of-turn ritual: a description that names a finish and a
// program that only prints/returns a constant (or nothing). Once the first one
// survives it becomes a convention and later turns copy it (session 3d1cb045:
// 0.45 -> 0.93 -> 1.95 marker calls per turn as the session grew, while two
// comparable PTC sessions that never emitted one stayed at zero). The first
// marker of a turn is therefore denied, not hinted.
const MARKER_DESC_RE = /^(?:\s*(?:no[\s-]?op|marker|end|final|finish|stop|done|complete)\b|\bmarker\b|完成|收尾|结束)/i;
const CONST_LOG_RE = /^console\.log\(\s*(["'`])(.*)\1\s*\)\s*;?$/;
// `return "done";`, `return 1;`, `return true;`, `return `ok`;`, `return [];`.
// A literal-only return statement does no work; the returned constant becomes
// the whole tool result ("done"), which is exactly what the absent-turn-end
// calls produce.
const CONST_RETURN_RE = /^return\b\s*(?:(["'])(?:\\.|(?!\1)[^\\])*\1|`(?:\\.|[^`\\$]|\$(?!\{))*`|[-+]?(?:\d+(?:\.\d+)?|\.\d+)|true|false|null|undefined|\[\s*\]|\{\s*\})\s*;?$/s;

// No registered tool name can contain whitespace, a quote, an angle bracket or
// `=`. A call that does is model text that leaked into the call slot: in long
// sessions the ACP anchor <acp tokens="2.1K" type="tool:bash">m00175</acp>
// arrives as the name `acp tokens=`, and a truncated bare `acp` is the same
// tag. Both are message metadata, never tools.
const BOGUS_NAME_RE = /[\s"'`<>=]/;
const BOGUS_NAMES = new Set(['acp']);

function bogusName(name) {
	if (typeof name !== 'string') return false;
	if (BOGUS_NAMES.has(name)) return true;
	return BOGUS_NAME_RE.test(name);
}

function parseHint(code) {
	const ticks = typeof code === 'string' ? (code.match(/`/g) || []).length : 0;
	let hint =
		'[loop-guard] This is a JavaScript parse error in the program text, not a task failure. ' +
		'The most common cause on this deployment is an unescaped backtick inside a template literal: ' +
		'PowerShell escapes like `t / `n, and Markdown backticks in a compress summary, close the JS template early. ' +
		'Fix it by avoiding backticks in the program: use [char]9 for a tab, [Environment]::NewLine for a newline, ' +
		'write the PowerShell to a temporary .ps1 and run that, or escape every backtick as \\` inside the template.';
	if (ticks >= 2) hint += ' Your program contains ' + ticks + ' backtick characters; check each one inside a template literal.';
	return hint;
}

function apply(ctx, config) {
	const cfg = { ...DEFAULTS, ...(config || {}) };
	const spent = new Map();
	const inflight = new WeakMap();
	const started = new WeakMap();
	const probes = new Map();
	const noops = new Map();
	const recoveries = new Map();
	const bogus = new Map();
	// exec -> job ids the probe read at pre-execute time (only while running).
	const probeJobs = new WeakMap();
	// exec -> job ids a bounded wait covered; post-execute clears the polling
	// streak when that wait finished the job.
	const waitJobs = new WeakMap();
	// Per-agent turn bookkeeping for the job-start and turn-start reminders.
	const callState = new Map();
	const jobHintAt = new Map();
	const jobStartedAt = new Map();
	// agent id -> goal id we paused because a background job is running; used
	// to auto-resume only goals this plugin paused, never a user's pause.
	const pausedByPlugin = new Map();
	// Subagent wait budget per agent inside probeWindowMs, and the turn where
	// the "no new input" reminder was already shown.
	const agentWaitAt = new Map();
	const agentWaitHinted = new Map();

	const agentKey = (exec) => {
		const agent = exec && exec.agent;
		return agent && typeof agent.id === 'string' ? agent.id : null;
	};
	const noteCall = (exec) => {
		const key = agentKey(exec);
		if (!key) return;
		const turn = currentTurn(exec);
		let st = callState.get(key);
		if (!st || st.turn !== turn) {
			st = { turn, n: 0 };
			callState.set(key, st);
		}
		st.n += 1;
	};
	const isFirstCall = (exec) => {
		const key = agentKey(exec);
		if (!key) return false;
		const st = callState.get(key);
		return !!st && st.n === 1;
	};
	const hintForJobStart = (exec) => {
		const key = agentKey(exec);
		if (!key) return true;
		const turn = currentTurn(exec);
		jobStartedAt.set(key, turn);
		const prev = jobHintAt.get(key);
		if (prev !== undefined && prev === turn) return false;
		jobHintAt.set(key, turn);
		return true;
	};
	const jobStartedThisTurn = (exec) => {
		const key = agentKey(exec);
		if (!key) return false;
		return jobStartedAt.get(key) === currentTurn(exec);
	};

	const argsOf = (exec) => {
		const a = exec && exec.arguments;
		if (!a) return {};
		if (typeof a === 'string') {
			try { return JSON.parse(a); } catch { return {}; }
		}
		return a;
	};
	const probeKey = (exec) => (exec && exec.agent && exec.agent.id) || 'root';
	const currentTurn = (exec) => {
		const phase = exec && exec.agent && exec.agent.phase;
		return phase && phase.kind === 'running' ? phase.turn : undefined;
	};
	const probeAt = (exec) => {
		const key = probeKey(exec);
		let st = probes.get(key);
		if (!st) {
			st = { count: 0, lastAt: 0, denied: 0, hinted: false, turn: currentTurn(exec) };
			probes.set(key, st);
		}
		return st;
	};
	const probeDenyReason = (st) =>
		'[loop-guard] status probe #' + st.count + ' with no new information (job/log/process only). ' +
		'Do not keep polling: answer the user now from the latest state you already have, say the job is still running, and end the turn. ' +
		'If you must wait, end the turn by writing a one-line status as assistant text - a tool call does not end it, and the completion notice opens the next one. Do not issue another status command this turn. ' +
		( st.denied >= 2
			? 'This is denial #' + st.denied + ': every further status probe this turn will be denied. Stop and answer in text.'
			: '不要继续查，直接用已知状态回答并结束本轮。' );
	const probeBump = (exec, isProbe) => {
		const now = Date.now();
		const st = probeAt(exec);
		const turn = currentTurn(exec);
		if (st.turn !== turn) {
			st.count = 0;
			st.denied = 0;
			st.hinted = false;
			st.turn = turn;
		}
		if (now - st.lastAt > cfg.probeWindowMs) {
			st.count = 0;
			st.denied = 0;
			st.hinted = false;
		}
		st.lastAt = now;
		if (!isProbe) {
			st.count = 0;
			st.denied = 0;
			st.hinted = false;
			return null;
		}
		st.count += 1;
		if (st.count < cfg.probeLimit) return null;
		st.denied += 1;
		return { kind: 'deny', reason: probeDenyReason(st) };
	};
	const noopAt = (exec) => {
		const key = probeKey(exec);
		let st = noops.get(key);
		if (!st) {
			st = { count: 0, lastAt: 0, denied: 0, turn: currentTurn(exec), attempted: false, prevTurnNoop: false, conventionDenied: false };
			noops.set(key, st);
		}
		return st;
	};
	// Roll the per-turn no-op state. `prevTurnNoop` is true only when the
	// immediately previous turn attempted a no-op/marker; a gap of clean turns
	// clears it, so the convention breaker cannot fire on stale history.
	const rollNoop = (st, turn) => {
		if (st.turn === turn) return;
		st.prevTurnNoop = st.attempted === true && st.turn !== undefined && turn === st.turn + 1;
		st.attempted = false;
		st.conventionDenied = false;
		st.count = 0;
		st.denied = 0;
		st.hinted = false;
		st.turn = turn;
	};
	const noopDenyReason = (st) =>
		'[loop-guard] no-op run_code #' + st.count + ': this program only prints a constant and does nothing. ' +
		'Do not call run_code again; write the final answer in the assistant text now. ' +
		( st.denied >= 2
			? 'This is denial #' + st.denied + ': every further no-op call this turn will be denied.'
			: '别再发空调用，直接输出文本回答。' );
	const markerDenyReason = (st) =>
		'[loop-guard] this program does nothing: it only prints a constant, and there is no finish/marker call in this environment. ' +
		'A tool call never ends the turn. If the task is done, write the final answer as assistant text now; do not use console.log("ok"), ' +
		'return "done", an empty program or a "Marker" call to signal completion. ' +
		( st.denied >= 2 ? 'Denial #' + st.denied + ': every further marker call this turn will be denied and this turn will be cancelled.' : '' );
	const conventionDenyReason = () =>
		'[loop-guard] the previous turn ended with a no-op/marker call, and this one does nothing either. ' +
		'There is no marker protocol here: to finish a turn, write the assistant text and stop calling tools. Do not repeat this shape in later turns.';
	const noopBump = (exec, isNoop) => {
		const now = Date.now();
		const st = noopAt(exec);
		const turn = currentTurn(exec);
		rollNoop(st, turn);
		if (now - st.lastAt > cfg.probeWindowMs) {
			st.count = 0;
			st.denied = 0;
			st.hinted = false;
		}
		st.lastAt = now;
		if (!isNoop) {
			st.count = 0;
			st.denied = 0;
			st.hinted = false;
			return null;
		}
		st.attempted = true;
		st.count += 1;
		if (st.count < cfg.noopLimit) return null;
		st.denied += 1;
		if (st.denied >= 2) hardStop(exec);
		return { kind: 'deny', reason: noopDenyReason(st) };
	};
	// A no-op program that is ALSO described as a finish/marker is the model
	// ending a turn through the tool channel. Deny the first one: letting it
	// through once teaches the shape, and later turns copy it.
	const turnContext = (exec) => {
		const parts = [];
		if (isFirstCall(exec)) {
			parts.push('This is the first call of the turn: answer the user or do the work first; do not open a turn with a placeholder.');
		}
		if (jobStartedThisTurn(exec)) {
			parts.push('A background job started this turn: end it with a one-line status as assistant text - the completion notice opens the next turn.');
		}
		return parts.length ? ' ' + parts.join(' ') : '';
	};
	const noopCheck = (exec, a) => {
		const st = noopAt(exec);
		rollNoop(st, currentTurn(exec));
		const desc = typeof a.description === 'string' ? a.description : '';
		if (MARKER_DESC_RE.test(desc) && isNoop(a)) {
			st.attempted = true;
			st.denied += 1;
			if (st.denied >= 2) hardStop(exec);
			return { kind: 'deny', reason: markerDenyReason(st) + turnContext(exec) };
		}
		if (st.prevTurnNoop && !st.conventionDenied) {
			st.conventionDenied = true;
			st.attempted = true;
			return { kind: 'deny', reason: conventionDenyReason() + turnContext(exec) };
		}
		const bumped = noopBump(exec, true);
		if (bumped && bumped.kind === 'deny') bumped.reason += turnContext(exec);
		return bumped;
	};
	const hardStop = (exec) => {
		const agent = exec && exec.agent;
		if (!agent || typeof agent.cancel !== 'function') return;
		try {
			agent.cancel({ kind: 'hook', reason: 'loop-guard: repeated no-progress tool calls' }, { keepInbox: true });
		} catch {
			return;
		}
		const key = probeKey(exec);
		const now = Date.now();
		if (now - (recoveries.get(key) || 0) < cfg.probeWindowMs) return;
		if (typeof agent.followup !== 'function') return;
		recoveries.set(key, now);
		try {
			agent.followup({
				id: globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function' ? globalThis.crypto.randomUUID() : 'loop-guard-' + now,
				role: 'user',
				content: [{
					type: 'text',
					text: '[loop-guard] 上一回合因连续无进展的工具调用被强制中止。现在只输出文字：直接回答用户上一条请求，不要再调用任何工具。'
				}],
				source: { kind: 'user' }
			});
		} catch {
			// best effort; the cancel above already stopped the turn
		}
	};
	const isNoop = (a) => {
		const desc = typeof a.description === 'string' ? a.description : '';
		if (NOOP_DESC_RE.test(desc)) return true;
		const code = typeof a.code === 'string' ? a.code : '';
		// Drop whole-line comments first: `// note` before `return "done";` must
		// not hide the return from the constant-return matcher below.
		const lines = code.split('\n').filter((line) => !line.trim().startsWith('//'));
		const compact = lines.join('\n').replace(/\s+/g, ' ').trim();
		if (!compact) return true;
		if (/^return\s*;?$/i.test(compact)) return true;
		if (CONST_RETURN_RE.test(compact)) return true;
		return CONST_LOG_RE.test(compact);
	};
	// Distinct job ids a run_code program reads, in first-seen order.
	const jobIdsOf = (code) => {
		const ids = [];
		JOB_ID_RE.lastIndex = 0;
		let m;
		while ((m = JOB_ID_RE.exec(code)) !== null) {
			if (!ids.includes(m[1])) ids.push(m[1]);
		}
		return ids;
	};
	// Current job records for those ids; null when the jobs service or the
	// lookup is unavailable (the caller then fails open and keeps counting).
	const jobStatuses = (exec, ids) => {
		const jobs = ctx.get('jobs');
		if (!jobs) return null;
		const out = [];
		for (const id of ids) {
			try {
				out.push(jobs.get(id, exec.agent && exec.agent.id));
			} catch {
				return null;
			}
		}
		return out;
	};
	// Returns a deny for a no-progress call, otherwise null.
	const probeCheck = (exec) => {
		const a = argsOf(exec);
		if (exec.name === 'run_code') {
			const code = typeof a.code === 'string' ? a.code : '';
			if (!code || isNoop(a)) return noopCheck(exec, a);
			// A bounded wait is owned by the wait rules, not a no-progress poll.
			if (WAIT_JOB_RE.test(code)) {
				waitJobs.set(exec, jobIdsOf(code));
				return null;
			}
			const ids = jobIdsOf(code);
			let runningIds = [];
			if (ids.length > 0) {
				const got = jobStatuses(exec, ids);
				// Unknown job ids fail open: leave the call counted as a probe.
				if (got !== null && got.length === ids.length && got.every(Boolean)) {
					// Reading a finished job is the result itself, never a poll: it
					// also ends the polling streak, like a work call would.
					if (got.every((job) => job.status !== 'running')) {
						probeBump(exec, false);
						return null;
					}
					runningIds = ids.filter((id, i) => got[i].status === 'running');
				}
			}
			const probe = !WORK_RE.test(code) && STATUS_RE.test(code);
			if (!probe) noopBump(exec, false); // real work resets the no-op count
			if (probe && runningIds.length > 0) probeJobs.set(exec, runningIds);
			return probeBump(exec, probe);
		}
		const direct = exec.parent === undefined || exec.parent === null;
		if (exec.name === 'job_output' && direct) {
			if (a.wait === true) return null; // wait-guard owns bounded waits
			return probeBump(exec, typeof a.job_id === 'string' && a.job_id.length > 0);
		}
		if (exec.name === 'pwsh' && direct) {
			if (a.run_in_background === true) return null;
			const cmd = typeof a.command === 'string' ? a.command : '';
			if (!cmd) return null;
			const probe = !WORK_RE.test(cmd) && STATUS_RE.test(cmd);
			if (!probe) noopBump(exec, false);
			return probeBump(exec, probe);
		}
		if (exec.name === 'write' || exec.name === 'edit' || exec.name === 'apply_patch') {
			probeBump(exec, false);
			noopBump(exec, false);
		}
		return null;
	};

	// A name made of message markup cannot run. Deny it before dispatch so the
	// model reads the real explanation instead of `unknown tool "acp tokens="`.
	const bogusCheck = (exec) => {
		if (!bogusName(exec && exec.name)) return null;
		const now = Date.now();
		const key = probeKey(exec);
		let st = bogus.get(key);
		const turn = currentTurn(exec);
		if (!st) {
			st = { count: 0, lastAt: 0, turn };
			bogus.set(key, st);
		}
		if (st.turn !== turn) {
			st.count = 0;
			st.turn = turn;
		}
		if (now - st.lastAt > cfg.probeWindowMs) st.count = 0;
		st.lastAt = now;
		st.count += 1;
		let reason =
			'[loop-guard] `' + exec.name + '` is not a tool call: it is the opening of an ACP message tag - the ' +
			'`<acp tokens="..." type="...">m00175</acp>` metadata that wraps a message in the transcript. ' +
			'Those tags are read-only labels; they are never tools, and a tool call cannot deliver your reply. ' +
			'Nothing ran. If you were finishing, write the answer as plain assistant text now: a turn ends with text, not with a tool call.';
		if (st.count > 1) {
			reason += ' This is bogus call #' + st.count + ' this turn. Do not copy the tag from earlier turns; write the final text now.';
		}
		return { kind: 'deny', reason };
	};

	const goalsOf = () => {
		try { return ctx.get('goals'); } catch { return undefined; }
	};
	const runningJobs = (exec) => {
		const jobs = ctx.get('jobs');
		const id = exec && exec.agent && exec.agent.id;
		if (!jobs || !id || typeof jobs.list !== 'function') return [];
		try {
			const list = jobs.list(id);
			return Array.isArray(list) ? list.filter((j) => j && j.status === 'running') : [];
		} catch { return []; }
	};
	const pauseGoalForJob = (exec) => {
		if (cfg.pauseGoalWhileJobs === false) return '';
		const goals = goalsOf();
		const agent = exec && exec.agent;
		const key = agentKey(exec);
		if (!goals || !agent || !key || typeof goals.get !== 'function' || typeof goals.pause !== 'function') return '';
		try {
			const view = goals.get(agent);
			if (!view || view.phase !== 'active' || view.activation !== 'armed') return '';
			goals.pause(agent, { id: view.id, revision: view.revision });
			pausedByPlugin.set(key, { id: view.id });
			return GOAL_PAUSED_NOTE;
		} catch { return ''; }
	};
	// At pre-execute: resume a goal this plugin paused once no background job
	// is running; pause an active armed goal (e.g. one created by /goal) while
	// background jobs are still running.
	const adjustGoal = (exec) => {
		const key = agentKey(exec);
		const agent = exec && exec.agent;
		const goals = goalsOf();
		if (!key || !agent || !goals || typeof goals.get !== 'function') return null;
		if (cfg.pauseGoalWhileJobs === false) return null;
		let view;
		try { view = goals.get(agent) || null; } catch { return null; }
		const paused = pausedByPlugin.get(key);
		if (paused) {
			if (!view || view.id !== paused.id || view.phase !== 'paused') {
				pausedByPlugin.delete(key);
				return null;
			}
			if (runningJobs(exec).length > 0) return null;
			try {
				goals.resume(agent, { id: view.id, revision: view.revision });
				pausedByPlugin.delete(key);
				if (exec.name === 'update_goal' && argsOf(exec).action === 'resume') {
					return { kind: 'deny', reason: '[wait-guard] the goal was resumed automatically because no background job is running any more; no update_goal resume needed.' };
				}
			} catch {}
			return null;
		}
		if (view && view.phase === 'active' && view.activation === 'armed' && runningJobs(exec).length > 0) {
			try {
				goals.pause(agent, { id: view.id, revision: view.revision });
				pausedByPlugin.set(key, { id: view.id });
			} catch {}
		}
		return null;
	};
	const goalCheck = (exec) => {
		const isCreate = exec.name === 'create_goal';
		const isResume = exec.name === 'update_goal' && argsOf(exec).action === 'resume';
		if (!isCreate && !isResume) return null;
		if (cfg.allowGoal === false) {
			return { kind: 'deny', reason: isCreate ? GOAL_DISABLED_REASON : GOAL_DISABLED_RESUME_REASON };
		}
		if (cfg.blockGoalWhileJobs !== false && runningJobs(exec).length > 0) {
			return { kind: 'deny', reason: isCreate ? GOAL_JOB_CREATE_REASON : GOAL_JOB_RESUME_REASON };
		}
		return null;
	};
	const waitAgentCheck = (exec) => {
		if (exec.name !== 'wait_agent') return null;
		const a = argsOf(exec);
		const timeout = typeof a.timeout_ms === 'number' ? a.timeout_ms : 30000;
		if (timeout > cfg.perCallMaxMs) {
			return {
				kind: 'deny',
				reason: '[wait-guard] wait_agent timeout_ms accepts at most ' + cfg.perCallMaxMs + 'ms here; got ' + timeout + 'ms (default is 30000). Do not wait in the foreground for a background subagent: end the turn with a text status - its completion notice opens the next turn.'
			};
		}
		const key = agentKey(exec);
		if (!key) return null;
		const now = Date.now();
		let st = agentWaitAt.get(key);
		if (!st || now - st.windowStart > cfg.probeWindowMs) {
			st = { windowStart: now, total: 0 };
			agentWaitAt.set(key, st);
		}
		if (st.total + timeout > cfg.totalBudgetMs) {
			return {
				kind: 'deny',
				reason: '[wait-guard] you have already waited ' + Math.round(st.total / 1000) + 's on subagents in the last ' + Math.round(cfg.probeWindowMs / 1000) + 's (budget ' + Math.round(cfg.totalBudgetMs / 1000) + 's). Stop waiting: end the turn; subagent completion notices open the next turn.'
			};
		}
		st.total += timeout;
		return null;
	};

	ctx.on('tools/pre-execute', (exec, next) => {
		try {
			if (exec) {
				noteCall(exec);
				const adjusted = adjustGoal(exec);
				if (adjusted) return adjusted;
				const impossible = bogusCheck(exec);
				if (impossible) return impossible;
				const goalDenied = goalCheck(exec);
				if (goalDenied) return goalDenied;
				const waitDenied = waitAgentCheck(exec);
				if (waitDenied) return waitDenied;
				const denied = probeCheck(exec);
				if (denied) return denied;
			}
			if (exec.name === 'run_code') {
				started.set(exec, Date.now());
				return next();
			}
			if (exec.name === 'pwsh') {
				const a = exec.arguments || {};
				if (exec.parent !== undefined) {
					if (a.run_in_background === true) return next();
					const t = typeof a.timeoutMs === 'number' ? a.timeoutMs : null;
					if (t === null || t <= cfg.programDeadlineMs) return next();
					return {
						kind: 'deny',
						reason: '[wait-guard] this foreground command asks for ' + t + 'ms inside run_code, whose own deadline defaults to ' + cfg.programDeadlineMs + 'ms. The program dies at that deadline and the command is aborted with it. Start it as a background job (run_in_background: true) and end the turn; a command that really finishes in seconds does not need a timeout above ' + cfg.programDeadlineMs + 'ms.'
					};
				}
				// Direct pwsh (standard mode): time it so a long foreground run gets
				// the same hint run_code gets, and refuse a foreground timeout that
				// would hold the whole turn.
				started.set(exec, Date.now());
				if (a.run_in_background === true) return next();
				const t = typeof a.timeoutMs === 'number' ? a.timeoutMs : null;
				if (t !== null && t > cfg.programDeadlineMs) {
					return {
						kind: 'deny',
						reason: '[wait-guard] this foreground pwsh asks for ' + t + 'ms; anything above ' + cfg.programDeadlineMs + 'ms holds the whole turn. Start it as a background job (run_in_background: true) and end the turn - the completion notice opens the next one; a command that really finishes in seconds does not need a timeout above ' + cfg.programDeadlineMs + 'ms.'
					};
				}
				return next();
			}
			if (exec.name !== 'job_output') return next();
			const a = exec.arguments || {};
			if (a.wait !== true) return next();
			const id = a.job_id;
			if (typeof id !== 'string' || id.length === 0) return next();
			const jobs = ctx.get('jobs');
			if (!jobs) return next();
			let job;
			try {
				job = jobs.get(id, exec.agent && exec.agent.id);
			} catch {
				return next();
			}
			if (!job || job.status !== 'running') return next();
			const timeout = typeof a.timeout_ms === 'number' ? a.timeout_ms : cfg.defaultWaitMs;
			if (timeout > cfg.perCallMaxMs) {
				return {
					kind: 'deny',
					reason: '[wait-guard] job_output wait: true accepts at most ' + cfg.perCallMaxMs + 'ms; got ' + timeout + 'ms. Pass timeout_ms <= ' + cfg.perCallMaxMs + ', or end the turn and let the completion notice open the next one.'
				};
			}
			const age = Date.now() - job.startedAt;
			if (age > cfg.youngMs) {
				return {
					kind: 'deny',
					reason: '[wait-guard] job ' + id + ' has been running ' + Math.round(age / 1000) + 's: that is a long job. Do not wait on it. End the turn; its completion notice opens a new turn by itself.'
				};
			}
			const used = spent.get(id) || 0;
			if (used >= cfg.totalBudgetMs) {
				return {
					kind: 'deny',
					reason: '[wait-guard] you already spent ' + Math.round(used / 1000) + 's waiting on ' + id + ' (budget ' + Math.round(cfg.totalBudgetMs / 1000) + 's). Stop reading it; end the turn.'
				};
			}
			inflight.set(exec, { id, t0: Date.now() });
			return next();
		} catch {
			return next();
		}
	});

	ctx.on('tools/post-execute', (exec, result, next) => {
		try {
			if (exec.name === 'job_output') {
				const rec = inflight.get(exec);
				if (rec) {
					inflight.delete(exec);
					spent.set(rec.id, (spent.get(rec.id) || 0) + (Date.now() - rec.t0));
				}
				return next();
			}
			// wait_agent that timed out with no new input: the subagent is still
			// working. Remind once per turn to end the turn and let the completion
			// notice reopen it, instead of blocking again.
			if (exec.name === 'wait_agent') {
				const key = agentKey(exec);
				const turn = currentTurn(exec);
				if (key && result && Array.isArray(result.content) && (turn === undefined || agentWaitHinted.get(key) !== turn)) {
					const text = result.content.map((b) => (b && typeof b.text === 'string' ? b.text : '')).join('');
					if (/"timedOut"\s*:\s*true/.test(text)) {
						agentWaitHinted.set(key, turn);
						return { kind: 'accept', content: [...result.content, { type: 'text', text: WAIT_AGENT_HINT }] };
					}
				}
				return next();
			}
			// A direct pwsh that starts a background job: tell the model right
			// here that ending the turn is text, not a placeholder call. A direct
			// foreground pwsh that ran long gets the same hint run_code gets, and
			// one that hit its timeout is pointed at the background.
			if (exec.name === 'pwsh') {
				const a = argsOf(exec);
				const began = started.get(exec);
				if (began !== undefined) started.delete(exec);
				const held = began === undefined ? 0 : Date.now() - began;
				if (a.run_in_background === true && result && result.isError !== true && Array.isArray(result.content)) {
					const parts = [];
					if (hintForJobStart(exec)) parts.push(JOB_START_HINT);
					const paused = pauseGoalForJob(exec);
					if (paused) parts.push(paused);
					if (parts.length > 0) {
						return { kind: 'accept', content: [...result.content, ...parts.map((text) => ({ type: 'text', text }))] };
					}
				}
				if (exec.parent !== undefined) return next();
				if (result && result.isError === true && Array.isArray(result.content)) {
					const text = result.content.map((b) => (b && typeof b.text === 'string' ? b.text : '')).join('');
					if (/timed out|timeout|deadline|超时/i.test(text) && text.indexOf('[wait-guard]') < 0 && text.indexOf('[loop-guard]') < 0) {
						return { kind: 'accept', content: [...result.content, { type: 'text', text: PWSH_TIMEOUT_HINT }] };
					}
					return next();
				}
				if (held > cfg.slowProgramMs && result && Array.isArray(result.content)) {
					return { kind: 'accept', content: [...result.content, { type: 'text', text: slowPwshHint(Math.round(held / 1000)) }] };
				}
				return next();
			}
			if (exec.name !== 'run_code') return next();
			const began = started.get(exec);
			if (began !== undefined) started.delete(exec);
			const held = began === undefined ? 0 : Date.now() - began;
			if (result && result.isError === true) {
				const blocks = Array.isArray(result.content) ? result.content : [];
				const text = blocks.map((b) => (b && typeof b.text === 'string' ? b.text : '')).join('');
				if (PARSE_RE.test(text) && text.indexOf('[loop-guard]') < 0) {
					return { kind: 'accept', content: [...blocks, { type: 'text', text: parseHint(argsOf(exec).code) }] };
				}
				if (!/execution deadline reached/.test(text)) return next();
				return { kind: 'accept', content: [...blocks, { type: 'text', text: DEADLINE_HINT }] };
			}
			// A bounded wait that finished the job ends the polling streak: the
			// next call reads the result, it is not a fourth no-progress probe.
			const waited = waitJobs.get(exec);
			waitJobs.delete(exec);
			if (waited !== undefined && waited.length > 0) {
				const got = jobStatuses(exec, waited);
				if (got !== null && got.length === waited.length && got.every((job) => job && job.status !== 'running')) {
					probeBump(exec, false);
				}
			}
			// A probe that read a still-running job has nothing new to report.
			// Remind once, on the first such probe of the streak, to end the turn
			// and let the completion notice reopen it. Session 563bde31 polled a
			// running job and the fourth call - the result read - was the one
			// denied, because the bounded wait in between had been counted too.
			const running = probeJobs.get(exec);
			probeJobs.delete(exec);
			if (running !== undefined && running.length > 0 && result && Array.isArray(result.content)) {
				const st = probeAt(exec);
				if (st.count === 1 && st.hinted !== true) {
					st.hinted = true;
					return { kind: 'accept', content: [...result.content, { type: 'text', text: PROBE_HINT }] };
				}
			}
			// A run_code that started a background job: same moment, same
			// reminder - end with text, do not park with a placeholder.
			const codeText = typeof argsOf(exec).code === 'string' ? argsOf(exec).code : '';
			if (result && Array.isArray(result.content) && JOB_START_RE.test(codeText)) {
				const out = result.content.map((b) => (b && typeof b.text === 'string' ? b.text : '')).join('');
				if (JOB_START_RESULT_RE.test(out)) {
					const parts = [];
					if (hintForJobStart(exec)) parts.push(JOB_START_HINT);
					const paused = pauseGoalForJob(exec);
					if (paused) parts.push(paused);
					if (parts.length > 0) {
						return { kind: 'accept', content: [...result.content, ...parts.map((text) => ({ type: 'text', text }))] };
					}
				}
			}
			// A no-op that succeeded produces only the constant ("ok", "done");
			// without a correction the transcript records it as a working step,
			// and long sessions copy it at every turn end (1d1d41c5: 109 calls
			// across 67 of 124 turns). Attach the correction even when the call
			// is under the deny limit.
			if (result && Array.isArray(result.content) && isNoop(argsOf(exec))) {
				return { kind: 'accept', content: [...result.content, { type: 'text', text: NOOP_HINT }] };
			}
			if (held > cfg.slowProgramMs && result && Array.isArray(result.content)) {
				return { kind: 'accept', content: [...result.content, { type: 'text', text: slowHint(Math.round(held / 1000)) }] };
			}
			return next();
		} catch {
			return next();
		}
	});
}

export { apply, inject, name };

