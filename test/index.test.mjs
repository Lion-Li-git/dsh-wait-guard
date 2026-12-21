import test from 'node:test';
import assert from 'node:assert/strict';
import { apply } from '../src/index.js';

const jobs = { get: () => ({ status: 'running', startedAt: Date.now() }) };

function makeCtx(config, jobTable, extra = {}) {
	const jobService = jobTable === undefined
		? { ...jobs, list: extra.jobList }
		: {
			get: (id) => (Object.hasOwn(jobTable, id) ? { id, status: jobTable[id], startedAt: Date.now() } : undefined),
			list: extra.jobList
		};
	const handlers = new Map();
	const ctx = {
		on: (name, fn) => {
			if (!handlers.has(name)) handlers.set(name, []);
			handlers.get(name).push(fn);
		},
		get: (name) => (name === 'jobs' ? jobService : name === 'goals' ? extra.goals : undefined)
	};
	apply(ctx, config);
	const fire = (name, ...args) => {
		const list = handlers.get(name) || [];
		return list.length === 0 ? { kind: 'next' } : list[0](...args, () => ({ kind: 'next' }));
	};
	return {
		pre: (exec) => fire('tools/pre-execute', exec),
		post: (exec, result) => fire('tools/post-execute', exec, result)
	};
}

const agent = { id: 'agent-1' };
const run = (code, description = 'test') => ({ name: 'run_code', agent, arguments: { code, description } });
const jobOut = (job_id, extra = {}) => ({ name: 'job_output', agent, arguments: { job_id, ...extra } });
const pwsh = (command, extra = {}) => ({ name: 'pwsh', agent, arguments: { command, ...extra } });

const STATUS = `const out = await tools.job_output({ job_id: "pwsh-abc" });
console.log(out.job.status);`;
const LOG = `const r = await tools.pwsh({
  description: "Check logs",
  command: String.raw\`
Get-Date -Format "HH:mm:ss"
Get-Content D:\\code\\x\\scratch\\run.log -Tail 20
\`
});
console.log(r.stdout.text);`;
const WORK = `const r = await tools.pwsh({
  description: "Commit",
  command: String.raw\`
git -C D:\\code\\x add -A
git -C D:\\code\\x commit -m "fix"
\`
});`;

test('four consecutive status probes are denied, the fifth escalates', () => {
	const c = makeCtx();
	assert.equal(c.pre(run(STATUS)).kind, 'next');
	assert.equal(c.pre(run(LOG)).kind, 'next');
	assert.equal(c.pre(run(STATUS)).kind, 'next');
	const fourth = c.pre(run(LOG));
	assert.equal(fourth.kind, 'deny');
	assert.match(fourth.reason, /answer the user now/);
	const fifth = c.pre(run(STATUS));
	assert.equal(fifth.kind, 'deny');
	assert.match(fifth.reason, /denial #2/);
});

test('a work call resets the probe counter', () => {
	const c = makeCtx();
	c.pre(run(STATUS));
	c.pre(run(STATUS));
	c.pre(run(STATUS));
	assert.equal(c.pre(run(WORK)).kind, 'next');
	assert.equal(c.pre(run(STATUS)).kind, 'next');
});


test('a bounded wait inside run_code is not a status probe', () => {
	const c = makeCtx();
	const poll = 'const a = await tools.job_output({ job_id: "j1" }); console.log(a.job.status);';
	const wait = 'const a = await tools.job_output({ job_id: "j1", wait: true, timeout_ms: 20000 }); console.log(a.job.status);';
	assert.equal(c.pre(run(poll)).kind, 'next');   // probe 1
	assert.equal(c.pre(run(poll)).kind, 'next');   // probe 2
	assert.equal(c.pre(run(wait)).kind, 'next');   // a wait, not counted
	assert.equal(c.pre(run(poll)).kind, 'next');   // probe 3
	const fourth = c.pre(run(poll));               // probe 4
	assert.equal(fourth.kind, 'deny');
	assert.match(fourth.reason, /status probe #4/);
});

test('a bounded wait that finishes the job clears the probe streak', () => {
	const table = { j1: 'running' };
	const c = makeCtx(undefined, table);
	const poll = 'const a = await tools.job_output({ job_id: "j1" }); console.log(a.job.status);';
	const wait = 'const a = await tools.job_output({ job_id: "j1", wait: true, timeout_ms: 20000 }); console.log(a.job.status);';
	c.pre(run(poll));
	c.pre(run(poll));
	c.pre(run(poll));
	const w = run(wait);
	assert.equal(c.pre(w).kind, 'next');
	table.j1 = 'completed';
	c.post(w, { content: [{ type: 'text', text: 'completed' }] });
	assert.equal(c.pre(run(poll)).kind, 'next'); // streak cleared: count 1, not deny
});

test('the first probe of a still-running job carries the end-turn reminder', () => {
	const c = makeCtx(undefined, { j1: 'running' });
	const code = 'const a = await tools.job_output({ job_id: "j1" }); console.log("J:", a.job.status);';
	const exec = run(code, 'check job');
	assert.equal(c.pre(exec).kind, 'next');
	const out = c.post(exec, { content: [{ type: 'text', text: 'J: running' }] });
	assert.equal(out.kind, 'accept');
	const text = out.content.map((b) => b.text || '').join('');
	assert.match(text, /still running/);
	assert.match(text, /end this turn/);
});

test('the reminder is not repeated on the next probe of the same streak', () => {
	const c = makeCtx(undefined, { j1: 'running' });
	const code = 'const a = await tools.job_output({ job_id: "j1" }); console.log(a.job.status);';
	const first = run(code, 'p');
	c.pre(first);
	assert.equal(c.post(first, { content: [{ type: 'text', text: 'running' }] }).kind, 'accept');
	const second = run(code, 'p');
	c.pre(second);
	assert.equal(c.post(second, { content: [{ type: 'text', text: 'running' }] }).kind, 'next');
});

test('reading a finished job is not a no-progress probe and clears the streak', () => {
	const c = makeCtx(undefined, { j1: 'running', j2: 'completed' });
	const poll = (n) => `const a = await tools.job_output({ job_id: "j1" }); console.log(${n}, a.job.status);`;
	const finished = 'const a = await tools.job_output({ job_id: "j2" }); console.log(a.job.status);';
	assert.equal(c.pre(run(poll(1))).kind, 'next');
	assert.equal(c.pre(run(poll(2))).kind, 'next');
	assert.equal(c.pre(run(poll(3))).kind, 'next');
	assert.equal(c.pre(run(finished)).kind, 'next'); // result read: not counted, resets
	assert.equal(c.pre(run(poll(4))).kind, 'next');  // fresh streak
});

test('a log-only probe gets no end-turn reminder', () => {
	const c = makeCtx(undefined, { j1: 'running' });
	const code = 'const r = await tools.pwsh({ description: "tail", command: "Get-Content scratch/x.log -Tail 5" }); console.log(r.stdout.text);';
	const exec = run(code, 'log');
	assert.equal(c.pre(exec).kind, 'next');
	assert.equal(c.post(exec, { content: [{ type: 'text', text: 'line' }] }).kind, 'next');
});

test('a plain read is not a status probe', () => {
	const c = makeCtx();
	const r = c.pre(run(`const r = await tools.read({ file_path: "D:\\\\x\\\\README.md" });
console.log(r.lines.length);`));
	assert.equal(r.kind, 'next');
});

test('direct no-wait job_output counts; wait:true is left to the wait rules', () => {
	const c = makeCtx();
	assert.equal(c.pre(jobOut('j1')).kind, 'next');
	assert.equal(c.pre(jobOut('j1')).kind, 'next');
	assert.equal(c.pre(jobOut('j1')).kind, 'next');
	assert.equal(c.pre(jobOut('j1')).kind, 'deny');
	const c2 = makeCtx();
	assert.equal(c2.pre(jobOut('j2', { wait: true, timeout_ms: 10000 })).kind, 'next');
	const denied = c2.pre(jobOut('j2', { wait: true, timeout_ms: 30000 }));
	assert.equal(denied.kind, 'deny');
	assert.match(denied.reason, /accepts at most/);
});

test('direct pwsh status commands count; a work command resets', () => {
	const c = makeCtx();
	assert.equal(c.pre(pwsh('Get-Date -Format HH:mm:ss')).kind, 'next');
	assert.equal(c.pre(pwsh('Get-CimInstance Win32_Process')).kind, 'next');
	assert.equal(c.pre(pwsh('Get-Content run.log -Tail 20')).kind, 'next');
	assert.equal(c.pre(pwsh('Get-Date -Format HH:mm:ss')).kind, 'deny');
	const c2 = makeCtx();
	c2.pre(pwsh('Get-Date'));
	c2.pre(pwsh('Get-Date'));
	c2.pre(pwsh('Get-Date'));
	assert.equal(c2.pre(pwsh('git add -A')).kind, 'next');
	assert.equal(c2.pre(pwsh('Get-Date')).kind, 'next');
});

test('nested pwsh timeout above the program deadline is still denied', () => {
	const c = makeCtx();
	const denied = c.pre({ name: 'pwsh', agent, parent: {}, arguments: { command: 'x', timeoutMs: 600000 } });
	assert.equal(denied.kind, 'deny');
	assert.match(denied.reason, /foreground command asks for/);
});

test('a no-op is denied on its first attempt by default', () => {
	const c = makeCtx();
	const denied = c.pre(run('console.log("done")', 'cleanup'));
	assert.equal(denied.kind, 'deny');
	assert.match(denied.reason, /no-op run_code #1/);
	assert.equal(c.pre(run('', 'cleanup')).kind, 'deny');
});

test('two no-ops in one turn cancel the turn by default', () => {
	const seen = { cancel: 0, followup: 0 };
	const hard = { id: 'hard-default', cancel: () => { seen.cancel++; }, followup: () => { seen.followup++; } };
	const c = makeCtx();
	const noop = (code) => ({ name: 'run_code', agent: hard, arguments: { code, description: 'cleanup' } });
	assert.equal(c.pre(noop('console.log("one")')).kind, 'deny');
	assert.equal(seen.cancel, 0);
	assert.equal(c.pre(noop('console.log("two")')).kind, 'deny');
	assert.equal(seen.cancel, 1);
	assert.equal(seen.followup, 1);
});

test('three no-op run_code calls are denied, the fourth escalates (noopLimit 3)', () => {
	const c = makeCtx({ noopLimit: 3 });
	assert.equal(c.pre(run('console.log("done");', 'cleanup')).kind, 'next');
	assert.equal(c.pre(run('console.log("final");', 'cleanup')).kind, 'next');
	const third = c.pre(run('console.log("answer");', 'cleanup'));
	assert.equal(third.kind, 'deny');
	assert.match(third.reason, /no-op run_code #3/);
	const fourth = c.pre(run('console.log("stop");', 'cleanup'));
	assert.equal(fourth.kind, 'deny');
	assert.match(fourth.reason, /denial #2/);
});

test('a constant console.log is a no-op even without the No-op description', () => {
	const c = makeCtx({ noopLimit: 3 });
	assert.equal(c.pre(run('console.log("ok")')).kind, 'next');
	assert.equal(c.pre(run("console.log('ready')")).kind, 'next');
	assert.equal(c.pre(run('console.log(`done`)')).kind, 'deny');
});

test('an empty program counts under the three-strike rule (noopLimit 3)', () => {
	const c = makeCtx({ noopLimit: 3 });
	assert.equal(c.pre(run('')).kind, 'next');
	assert.equal(c.pre(run('   ')).kind, 'next');
	assert.equal(c.pre(run('', 'cleanup')).kind, 'deny');
});

test('a marker call that does nothing is denied on its first attempt', () => {
	for (const desc of ['Marker', 'No-op marker', 'End', 'Final', 'Finish', 'Stop tool calls', 'No-op']) {
		const c = makeCtx();
		const denied = c.pre(run('console.log("ok");', desc));
		assert.equal(denied.kind, 'deny', desc);
		assert.match(denied.reason, /marker/, desc);
		const empty = c.pre(run('', 'Marker'));
		assert.equal(empty.kind, 'deny', desc + ' (empty)');
	}
});

test('a second marker denial cancels the turn', () => {
	const seen = { cancel: 0, followup: 0 };
	const hard = {
		id: 'hard-marker',
		cancel: () => { seen.cancel++; },
		followup: () => { seen.followup++; }
	};
	const c = makeCtx();
	const marker = () => ({ name: 'run_code', agent: hard, arguments: { code: 'return "done";', description: 'End' } });
	assert.equal(c.pre(marker()).kind, 'deny');
	assert.equal(seen.cancel, 0);
	assert.equal(c.pre(marker()).kind, 'deny');
	assert.equal(seen.cancel, 1);
	assert.equal(seen.followup, 1);
});

test('a marker denial does not let a later neutral no-op through', () => {
	const c = makeCtx();
	assert.equal(c.pre(run('console.log("ok");', 'Marker')).kind, 'deny');
	assert.equal(c.pre(run('console.log("ok");', 'cleanup')).kind, 'deny');
});

test('the first no-op after a turn that attempted one is denied', () => {
	const hard = { id: 'conv', phase: { kind: 'running', turn: 1 }, cancel() {}, followup() {} };
	const c = makeCtx();
	const noop = (desc) => ({ name: 'run_code', agent: hard, arguments: { code: 'console.log("ok")', description: desc } });
	assert.equal(c.pre(noop('cleanup')).kind, 'deny'); // default: first no-op already denied
	hard.phase = { kind: 'running', turn: 2 };
	const denied = c.pre(noop('cleanup'));
	assert.equal(denied.kind, 'deny');
	assert.match(denied.reason, /previous turn/);
	assert.equal(c.pre(noop('cleanup')).kind, 'deny');
});

test('a clean turn clears the no-op convention flag (noopLimit 3)', () => {
	const hard = { id: 'conv2', phase: { kind: 'running', turn: 1 }, cancel() {}, followup() {} };
	const c = makeCtx({ noopLimit: 3 });
	const noop = () => ({ name: 'run_code', agent: hard, arguments: { code: 'console.log("ok")' } });
	const work = () => ({ name: 'run_code', agent: hard, arguments: { code: 'const r = await tools.pwsh({ description: "Write and commit", command: "git commit -m x" }); console.log(r.stdout.text);' } });
	assert.equal(c.pre(noop()).kind, 'next');
	hard.phase = { kind: 'running', turn: 2 };
	assert.equal(c.pre(work()).kind, 'next');
	hard.phase = { kind: 'running', turn: 3 };
	assert.equal(c.pre(noop()).kind, 'next');
});

test('a work call resets the no-op counter (noopLimit 3)', () => {
	const c = makeCtx({ noopLimit: 3 });
	c.pre(run('console.log("done")'));
	c.pre(run('console.log("done")'));
	assert.equal(c.pre(run(WORK)).kind, 'next');
	assert.equal(c.pre(run('console.log("done")')).kind, 'next');
});

test('a status probe between no-ops does not reset the no-op counter (noopLimit 3)', () => {
	const c = makeCtx({ noopLimit: 3 });
	assert.equal(c.pre(run('console.log("done")')).kind, 'next');
	assert.equal(c.pre(run(STATUS)).kind, 'next');
	assert.equal(c.pre(run('console.log("done")')).kind, 'next');
	assert.equal(c.pre(run('console.log("done")')).kind, 'deny');
});

test('the second no-op denial cancels the turn and queues one text-only followup', () => {
	const seen = { cancel: 0, followup: 0, cause: null, message: null, opts: null };
	const hard = {
		id: 'hard-noop',
		cancel: (cause, opts) => { seen.cancel++; seen.cause = cause; seen.opts = opts; },
		followup: (message) => { seen.followup++; seen.message = message; }
	};
	const c = makeCtx({ noopLimit: 3 });
	const noop = (code) => ({ name: 'run_code', agent: hard, arguments: { code, description: 'cleanup' } });
	assert.equal(c.pre(noop('console.log("one")')).kind, 'next');
	assert.equal(c.pre(noop('console.log("two")')).kind, 'next');
	assert.equal(c.pre(noop('console.log("three")')).kind, 'deny');
	assert.equal(seen.cancel, 0);
	assert.equal(c.pre(noop('console.log("four")')).kind, 'deny');
	assert.equal(seen.cancel, 1);
	assert.equal(seen.cause.kind, 'hook');
	assert.equal(seen.opts.keepInbox, true);
	assert.equal(seen.followup, 1);
	assert.equal(seen.message.role, 'user');
	assert.match(seen.message.content[0].text, /上一回合/);
	c.pre(noop('console.log("five")'));
	assert.equal(seen.cancel, 2);
	assert.equal(seen.followup, 1);
});

test('status probes deny but do not cancel the turn', () => {
	const seen = { cancel: 0, followup: 0 };
	const hard = {
		id: 'hard-status',
		phase: { kind: 'running', turn: 1 },
		cancel: () => { seen.cancel++; },
		followup: () => { seen.followup++; }
	};
	const c = makeCtx();
	const probe = (code) => ({ name: 'run_code', agent: hard, arguments: { code } });
	c.pre(probe(STATUS));
	c.pre(probe(STATUS));
	c.pre(probe(STATUS));
	assert.equal(c.pre(probe(STATUS)).kind, 'deny');
	assert.equal(c.pre(probe(STATUS)).kind, 'deny');
	assert.equal(seen.cancel, 0);
	assert.equal(seen.followup, 0);
});

test('a new turn resets the status-probe counter', () => {
	const seen = { cancel: 0, followup: 0 };
	const hard = {
		id: 'turn-status',
		phase: { kind: 'running', turn: 1 },
		cancel: () => { seen.cancel++; },
		followup: () => { seen.followup++; }
	};
	const c = makeCtx();
	const probe = (code) => ({ name: 'run_code', agent: hard, arguments: { code } });
	c.pre(probe(STATUS));
	c.pre(probe(STATUS));
	c.pre(probe(STATUS));
	assert.equal(c.pre(probe(STATUS)).kind, 'deny');
	hard.phase = { kind: 'running', turn: 2 };
	assert.equal(c.pre(probe(STATUS)).kind, 'next');
	assert.equal(seen.cancel, 0);
});

test('a new turn resets the no-op counter but the convention breaker still fires first', () => {
	const seen = { cancel: 0, followup: 0 };
	const hard = {
		id: 'turn-noop',
		phase: { kind: 'running', turn: 1 },
		cancel: () => { seen.cancel++; },
		followup: () => { seen.followup++; }
	};
	const c = makeCtx({ noopLimit: 3 });
	const noop = (code) => ({ name: 'run_code', agent: hard, arguments: { code, description: 'cleanup' } });
	c.pre(noop('console.log("one")'));
	c.pre(noop('console.log("two")'));
	assert.equal(c.pre(noop('console.log("three")')).kind, 'deny');
	hard.phase = { kind: 'running', turn: 2 };
	const conv = c.pre(noop('console.log("four")'));
	assert.equal(conv.kind, 'deny');
	assert.match(conv.reason, /previous turn/);
	assert.equal(c.pre(noop('console.log("five")')).kind, 'next');
	assert.equal(seen.cancel, 0);
});


test('a constant return is a no-op: `return "done"` no longer resets the counter (noopLimit 3)', () => {
	const c = makeCtx({ noopLimit: 3 });
	assert.equal(c.pre(run('return "done";', 'cleanup')).kind, 'next');
	assert.equal(c.pre(run('return "ok";', 'cleanup')).kind, 'next');
	const third = c.pre(run('return "final";', 'cleanup'));
	assert.equal(third.kind, 'deny');
	assert.match(third.reason, /no-op run_code #3/);
});

test('constant-return variants are no-ops', () => {
	const variants = ['return 1;', 'return true;', 'return null;', 'return undefined;',
		'return `done`;', 'return "a\\"b";', 'return [];', 'return {};', 'return;'];
	for (const code of variants) {
		const c = makeCtx();
		assert.equal(c.pre(run(code, 'cleanup')).kind, 'deny', code);
	}
});

test('a comment line before a constant return does not hide it (noopLimit 3)', () => {
	const c = makeCtx({ noopLimit: 3 });
	assert.equal(c.pre(run('// end of turn\nreturn "done";', 'cleanup')).kind, 'next');
	assert.equal(c.pre(run('// end\nreturn "ok";', 'cleanup')).kind, 'next');
	assert.match(c.pre(run('// last\nreturn "final";', 'cleanup')).reason, /no-op run_code #3/);
});

test('returning a computed value or interpolating is not a no-op', () => {
	const c = makeCtx();
	const program = 'const r = await tools.read({ file_path: "D:\\\\x\\\\README.md" });\nreturn r.lines.length;';
	for (let i = 0; i < 4; i++) assert.equal(c.pre(run(program, 'Read')).kind, 'next');
	assert.equal(c.pre(run('return `x${1}`;', 'End')).kind, 'next');
});


test('an ACP tag emitted as a tool name is denied with the real reason', () => {
	const c = makeCtx();
	const out = c.pre({ name: 'acp tokens=', agent, arguments: {} });
	assert.equal(out.kind, 'deny');
	assert.match(out.reason, /ACP message tag/);
	assert.match(out.reason, /plain assistant text/);
});

test('real tool names are not touched by the bogus-name guard', () => {
	const c = makeCtx();
	for (const n of ['acp_cache', 'mcp__github__create_pull_request', 'web_search']) {
		assert.equal(c.pre({ name: n, agent, arguments: {} }).kind, 'next');
	}
	const work = run('const r = await tools.pwsh({ description: "Read", command: "Get-Content README.md -Tail 5" }); console.log(r.stdout.text);', 'Read');
	assert.equal(c.pre(work).kind, 'next');
});

test('a repeated bogus name escalates inside one turn and resets on the next', () => {
	const loop = { id: 'bogus-turn', phase: { kind: 'running', turn: 7 } };
	const c = makeCtx();
	const call = () => ({ name: 'acp tokens=', agent: loop, arguments: {} });
	assert.equal(c.pre(call()).kind, 'deny');
	const second = c.pre(call());
	assert.match(second.reason, /bogus call #2/);
	loop.phase = { kind: 'running', turn: 8 };
	const reset = c.pre(call());
	assert.equal(reset.kind, 'deny');
	assert.doesNotMatch(reset.reason, /bogus call #2/);
});


test('a leading comment with real work is not counted as a no-op', () => {
	const c = makeCtx();
	const program = `// setup comment
const r = await tools.read({ file_path: "D:\\\\x\\\\README.md" });
console.log(r.lines.length);`;
	for (let i = 0; i < 4; i++) assert.equal(c.pre(run(program, 'Read file')).kind, 'next');
});

test('a comment-only program is still a no-op', () => {
	const c = makeCtx();
	assert.match(c.pre(run('// waiting for the job')).reason, /no-op run_code #1/);
	assert.match(c.pre(run('// still waiting')).reason, /denial #2/);
});

test('a successful no-op carries the correction hint', () => {
	const c = makeCtx();
	const out = c.post(run('console.log("ok")', 'noop'), { content: [{ type: 'text', text: 'ok' }] });
	assert.equal(out.kind, 'accept');
	const text = out.content.map((b) => b.text || '').join('');
	assert.match(text, /only printed a constant/);
	assert.match(text, /plain assistant text/);
});

test('a successful work result is untouched by the no-op hint', () => {
	const c = makeCtx();
	const out = c.post(run(WORK, 'Commit'), { content: [{ type: 'text', text: 'done' }] });
	assert.equal(out.kind, 'next');
});


test('a JS parse error gets the backtick hint exactly once', () => {
	const c = makeCtx();
	const code = `const r = await tools.pwsh({
  command: String.raw\`
$rows = Import-Csv x.tsv -Delimiter "\`t"
\`
});`;
	const result = { isError: true, content: [{ type: 'text', text: "Error: code run failed (exception): Expected ',', got 'ident'" }] };
	const out = c.post(run(code), result);
	assert.equal(out.kind, 'accept');
	const text = out.content.map((b) => b.text || '').join('');
	assert.match(text, /backtick/);
	assert.match(text, /contains \d+ backtick characters/);
	const again = c.post(run(code), { isError: true, content: out.content });
	assert.equal(again.kind, 'next');
});

test('the execution-deadline hint still works', () => {
	const c = makeCtx();
	const out = c.post(run('console.log(1)'), {
		isError: true,
		content: [{ type: 'text', text: 'Error: code run failed (exception): execution deadline reached' }]
	});
	assert.equal(out.kind, 'accept');
	const text = out.content.map((b) => b.text || '').join('');
	assert.match(text, /\[wait-guard\] execution deadline reached/);
});

test('other errors are untouched', () => {
	const c = makeCtx();
	const out = c.post(run(STATUS), { isError: true, content: [{ type: 'text', text: 'tool call aborted' }] });
	assert.equal(out.kind, 'next');
});

test('a run_code that starts a background job reminds to end with text', () => {
	const c = makeCtx();
	const code = 'const r = await tools.pwsh({ description: "Start gates", command: "x", run_in_background: true }); console.log(r.job.id);';
	const exec = run(code, 'Start gates');
	assert.equal(c.pre(exec).kind, 'next');
	const out = c.post(exec, { content: [{ type: 'text', text: '{"kind":"background","jobId":"pwsh-1"}' }] });
	assert.equal(out.kind, 'accept');
	const text = out.content.map((b) => b.text || '').join('');
	assert.match(text, /background job is now running/);
	assert.match(text, /assistant text/);
});

test('a direct pwsh that starts a background job gets the same reminder', () => {
	const c = makeCtx();
	const exec = pwsh('node tools/gate-all.mjs', { run_in_background: true });
	const out = c.post(exec, { content: [{ type: 'text', text: '{"kind":"background","jobId":"pwsh-2"}' }] });
	assert.equal(out.kind, 'accept');
	assert.match(out.content.map((b) => b.text || '').join(''), /background job is now running/);
});

test('the job-start reminder is issued once per turn', () => {
	const turnAgent = { id: 'turn-job', phase: { kind: 'running', turn: 1 } };
	const c = makeCtx();
	const exec = { name: 'pwsh', agent: turnAgent, arguments: { command: 'x', run_in_background: true } };
	assert.equal(c.post(exec, { content: [{ type: 'text', text: '{"kind":"background","jobId":"pwsh-3"}' }] }).kind, 'accept');
	assert.equal(c.post(exec, { content: [{ type: 'text', text: '{"kind":"background","jobId":"pwsh-4"}' }] }).kind, 'next');
});

test('a no-op on the first call of a turn says the turn just started', () => {
	const c = makeCtx();
	const denied = c.pre(run('console.log("ok");', 'cleanup'));
	assert.equal(denied.kind, 'deny');
	assert.match(denied.reason, /first call of the turn/);
});

test('a no-op after a job start points at the background job', () => {
	const turnAgent = { id: 'job-noop', phase: { kind: 'running', turn: 2 } };
	const c = makeCtx();
	c.post({ name: 'pwsh', agent: turnAgent, arguments: { command: 'x', run_in_background: true } }, { content: [{ type: 'text', text: '{"kind":"background","jobId":"pwsh-5"}' }] });
	const denied = c.pre({ name: 'run_code', agent: turnAgent, arguments: { code: 'console.log("ok")', description: 'Wait' } });
	assert.equal(denied.kind, 'deny');
	assert.match(denied.reason, /background job started this turn/);
});

test('a direct pwsh asking for a foreground timeout above the budget is denied', () => {
	const c = makeCtx();
	const denied = c.pre(pwsh('node tools/gate.mjs', { timeoutMs: 600000 }));
	assert.equal(denied.kind, 'deny');
	assert.match(denied.reason, /run_in_background/);
	assert.equal(c.pre(pwsh('node tools/spec.mjs', { timeoutMs: 120000 })).kind, 'next');
});

test('a direct pwsh that ran long carries the slow foreground hint', () => {
	const c = makeCtx({ slowProgramMs: -1 });
	const exec = pwsh('node tools/gate.mjs', { timeoutMs: 60000 });
	assert.equal(c.pre(exec).kind, 'next');
	const out = c.post(exec, { content: [{ type: 'text', text: 'all gates passed' }] });
	assert.equal(out.kind, 'accept');
	const text = out.content.map((b) => b.text || '').join('');
	assert.match(text, /held the turn/);
	assert.match(text, /run_in_background/);
});

test('a direct pwsh that hit its timeout carries the background hint', () => {
	const c = makeCtx();
	const exec = pwsh('node tools/gate.mjs');
	const out = c.post(exec, { isError: true, content: [{ type: 'text', text: 'Error: command timed out after 60000 ms' }] });
	assert.equal(out.kind, 'accept');
	assert.match(out.content.map((b) => b.text || '').join(''), /run_in_background/);
});

function fakeGoals(view) {
	const goals = {
		state: view,
		pauseCalls: 0,
		resumeCalls: 0,
		get: () => (goals.state ? { ...goals.state } : undefined),
		pause: (agent, ref) => {
			goals.pauseCalls += 1;
			if (!goals.state || goals.state.id !== ref.id || goals.state.revision !== ref.revision) throw new Error('stale goal ref');
			goals.state = { ...goals.state, phase: 'paused', activation: 'disarmed', revision: goals.state.revision + 1 };
			return { ...goals.state };
		},
		resume: (agent, ref) => {
			goals.resumeCalls += 1;
			if (!goals.state || goals.state.id !== ref.id || goals.state.revision !== ref.revision) throw new Error('stale goal ref');
			goals.state = { ...goals.state, phase: 'active', activation: 'armed', revision: goals.state.revision + 1 };
			return { ...goals.state };
		}
	};
	return goals;
}

test('create_goal is allowed by default and can be hard-disabled with allowGoal: false', () => {
	const c = makeCtx();
	assert.equal(c.pre({ name: 'create_goal', agent, arguments: { objective: 'x' } }).kind, 'next');
	const c2 = makeCtx({ allowGoal: false });
	const denied = c2.pre({ name: 'create_goal', agent, arguments: { objective: 'x' } });
	assert.equal(denied.kind, 'deny');
	assert.match(denied.reason, /create_goal is disabled/);
	const nested = c2.pre({ name: 'create_goal', agent, parent: {}, arguments: { objective: 'x' } });
	assert.equal(nested.kind, 'deny');
});

test('create_goal and update_goal resume are denied while a background job is running', () => {
	const running = makeCtx(undefined, undefined, { jobList: () => [{ id: 'j1', status: 'running' }] });
	const denied = running.pre({ name: 'create_goal', agent, arguments: { objective: 'x' } });
	assert.equal(denied.kind, 'deny');
	assert.match(denied.reason, /background job is running/);
	const g = (action) => ({ name: 'update_goal', agent, arguments: { goal_id: 'g1', revision: 2, action } });
	const resume = running.pre(g('resume'));
	assert.equal(resume.kind, 'deny');
	assert.match(resume.reason, /background job is running/);
	assert.equal(running.pre(g('pause')).kind, 'next');
	assert.equal(running.pre(g('complete')).kind, 'next');
	assert.equal(running.pre(g('blocked')).kind, 'next');
	const idle = makeCtx(undefined, undefined, { jobList: () => [{ id: 'j1', status: 'completed' }] });
	assert.equal(idle.pre({ name: 'create_goal', agent, arguments: { objective: 'x' } }).kind, 'next');
	assert.equal(idle.pre(g('resume')).kind, 'next');
});

test('a goal is paused when a background job starts and resumed once jobs settle', () => {
	let running = true;
	const goals = fakeGoals({ id: 'g1', revision: 1, phase: 'active', activation: 'armed' });
	const c = makeCtx(undefined, undefined, { goals, jobList: () => (running ? [{ id: 'j1', status: 'running' }] : []) });
	const start = pwsh('node tools/gate.mjs', { run_in_background: true });
	const out = c.post(start, { content: [{ type: 'text', text: '{"kind":"background","jobId":"pwsh-1"}' }] });
	assert.equal(goals.pauseCalls, 1);
	assert.equal(goals.state.phase, 'paused');
	assert.match(out.content.map((b) => b.text || '').join(''), /goal was paused/);
	// still running: a tool call does not resume it
	assert.equal(c.pre({ name: 'read', agent, arguments: { file_path: 'x' } }).kind, 'next');
	assert.equal(goals.resumeCalls, 0);
	// job settled: the next tool call resumes the goal this plugin paused
	running = false;
	assert.equal(c.pre({ name: 'read', agent, arguments: { file_path: 'x' } }).kind, 'next');
	assert.equal(goals.resumeCalls, 1);
	assert.equal(goals.state.phase, 'active');
	assert.equal(c.pre({ name: 'create_goal', agent, arguments: { objective: 'x' } }).kind, 'next');
});

test('a paused goal the plugin did not pause is never auto-resumed', () => {
	const goals = fakeGoals({ id: 'g1', revision: 1, phase: 'paused', activation: 'disarmed' });
	const c = makeCtx(undefined, undefined, { goals, jobList: () => [] });
	assert.equal(c.pre({ name: 'read', agent, arguments: { file_path: 'x' } }).kind, 'next');
	assert.equal(goals.resumeCalls, 0);
});

test('wait_agent is bounded: default 30s denied, per-call cap, per-agent budget', () => {
	const c = makeCtx();
	const wait = (extra = {}) => ({ name: 'wait_agent', agent, arguments: { ...extra } });
	const bare = c.pre(wait());
	assert.equal(bare.kind, 'deny');
	assert.match(bare.reason, /wait_agent timeout_ms accepts at most/);
	assert.equal(c.pre(wait({ timeout_ms: 60000 })).kind, 'deny');
	assert.equal(c.pre(wait({ timeout_ms: 20000 })).kind, 'next');
	assert.equal(c.pre(wait({ timeout_ms: 15000 })).kind, 'next');
	const over = c.pre(wait({ timeout_ms: 10000 }));
	assert.equal(over.kind, 'deny');
	assert.match(over.reason, /already waited/);
});

test('wait_agent nested inside run_code is bounded too', () => {
	const c = makeCtx();
	const denied = c.pre({ name: 'wait_agent', agent, parent: {}, arguments: { timeout_ms: 30000 } });
	assert.equal(denied.kind, 'deny');
	const ok = c.pre({ name: 'wait_agent', agent, parent: {}, arguments: { timeout_ms: 10000 } });
	assert.equal(ok.kind, 'next');
});

test('a timed-out wait_agent gets the end-turn hint once per turn', () => {
	const turnAgent = { id: 'wait-agent', phase: { kind: 'running', turn: 1 } };
	const c = makeCtx();
	const w = (n) => ({ name: 'wait_agent', agent: turnAgent, arguments: { timeout_ms: 10000, n } });
	const out = c.post(w(1), { content: [{ type: 'text', text: '{"timedOut":true}' }] });
	assert.equal(out.kind, 'accept');
	assert.match(out.content.map((b) => b.text || '').join(''), /still working in the background/);
	assert.equal(c.post(w(2), { content: [{ type: 'text', text: '{"timedOut":true}' }] }).kind, 'next');
	turnAgent.phase = { kind: 'running', turn: 2 };
	assert.equal(c.post(w(3), { content: [{ type: 'text', text: '{"timedOut":true}' }] }).kind, 'accept');
	assert.equal(c.post(w(4), { content: [{ type: 'text', text: '{"timedOut":false}' }] }).kind, 'next');
});
