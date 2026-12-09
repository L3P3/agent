'use strict';

const assert = require('assert');
const child_process = require('child_process');
const EventEmitter = require('events').EventEmitter;
const fs = require('fs');
const stream = require('stream');
const vm = require('vm');

const source = fs.readFileSync(__dirname + '/agent.js', 'utf8');
const library = source.slice(0, source.lastIndexOf('\n{\n\tconst args')) +
	'\nthis.testExports = { agent_run: agent_run, command_run: command_run };';

function load(platform, bashAvailable) {
	const requests = [];
	const commands = [];
	const kills = [];
	const responses = [];
	const timers = [];
	let probes = 0;
	const transport = {
		globalAgent: { options: {} },
		request: function (url, onResponse) {
			const request = new EventEmitter();
			request.setHeader = request.setTimeout = function () {};
			request.end = function (data) {
				requests.push(JSON.parse(data));
				process.nextTick(function () {
					const response = new EventEmitter();
					response.statusCode = 200;
					response.setEncoding = function () {};
					onResponse(response);
					response.emit('data', JSON.stringify(responses.shift() || { choices: [{ message: {} }] }));
					response.emit('end');
				});
			};
			return request;
		},
	};
	const windowsChildProcess = {
		execSync: function (command, options) {
			probes++;
			assert.strictEqual(command, 'bash -c "exit 0"');
			assert.strictEqual(options.shell, 'cmd.exe');
			if (!bashAvailable) throw new Error('bash unavailable');
		},
		exec: function (command, options, callback) {
			commands.push({ command: command, options: options });
			const child = {
				stdin: new stream.PassThrough(),
				stdout: new stream.PassThrough(),
				stderr: new stream.PassThrough(),
				kill: function () {},
			};
			process.nextTick(function () { callback(null, 'ok', ''); });
			return child;
		},
	};
	const context = {
		Buffer: Buffer,
		Promise: Promise,
		console: console,
		setTimeout: function (callback, delay) {
			timers.push(delay);
			return setTimeout(callback, delay);
		},
		clearTimeout: clearTimeout,
		process: {
			platform: platform,
			arch: process.arch,
			versions: process.versions,
			env: Object.assign({}, process.env, { PAGER: 'unwanted-pager' }),
			cwd: process.cwd.bind(process),
			kill: function (pid, signal) {
				kills.push({ pid: pid, signal: signal });
				return process.kill(pid, signal);
			},
		},
		require: function (name) {
			if (name === 'child_process') return platform === 'win32' ? windowsChildProcess : child_process;
			if (name === 'https' || name === 'http') return transport;
			if (name === 'fs') return { readFileSync: function () { const error = new Error('missing'); error.code = 'ENOENT'; throw error; } };
			if (name === './package.json') return require('./package.json');
			return require(name);
		},
	};
	vm.runInNewContext(library, context, { filename: 'agent.js' });
	return { agent: context.testExports, requests: requests, commands: commands, kills: kills, probes: probes, responses: responses, timers: timers };
}

const withBash = load('win32', true);
const withoutBash = load('win32', false);
const unix = load(process.platform, false);

function runToolWithTimeout(timeout) {
	withBash.responses.push({ choices: [{ message: { tool_calls: [{
		id: 'test',
		function: { name: 'run_shell_command', arguments: JSON.stringify({ command: 'echo test', timeout: timeout }) },
	}] } }] });
	return withBash.agent.agent_run('test', true);
}

Promise.resolve()
	.then(function () {
		assert.strictEqual(withBash.probes, 1);
		assert.strictEqual(withoutBash.probes, 1);
		if (process.platform !== 'win32') assert.strictEqual(unix.probes, 0);
		return Promise.all([withBash.agent.agent_run('test', true), withoutBash.agent.agent_run('test', true)]);
	})
	.then(function () {
		assert.strictEqual(Object.prototype.hasOwnProperty.call(withBash.requests[0], 'model'), false);
		assert(withBash.requests[0].messages[0].content.indexOf('via bash -c') !== -1);
		assert(withoutBash.requests[0].messages[0].content.indexOf('Do not use bash syntax') !== -1);
		return withBash.agent.command_run('echo test', 5);
	})
	.then(function (output) {
		assert.strictEqual(output, 'ok');
		assert.strictEqual(withBash.commands[0].options.env.PAGER, '');
		assert.strictEqual(withBash.commands[0].options.env.GIT_PAGER, 'cat');
		assert.strictEqual(withBash.commands[0].options.env.GH_PAGER, '');
		return runToolWithTimeout(0);
	})
	.then(function () {
		assert.strictEqual(withBash.timers[withBash.timers.length - 1], 60000);
		return runToolWithTimeout(9999999999);
	})
	.then(function () {
		assert.strictEqual(withBash.timers[withBash.timers.length - 1], 2147483000);
		if (process.platform === 'win32') return;
		return unix.agent.command_run('printf "%s|%s|%s|%s|%s" "$PAGER" "$GIT_PAGER" "$GH_PAGER" "$MANPAGER" "$SYSTEMD_PAGER"', 5)
			.then(function (result) {
				assert.strictEqual(result, 'cat|cat|cat|cat|cat');
				return unix.agent.command_run('cat', 5);
			})
			.then(function (result) {
				assert.strictEqual(result, '');
				return unix.agent.command_run('echo started; sleep 30 & wait', 1);
			})
			.then(function (result) {
				assert(result.indexOf('started') !== -1);
				assert(result.indexOf('[command timed out after 1 seconds]') !== -1);
				assert.strictEqual(unix.kills.length, 1);
				assert(unix.kills[0].pid < 0);
				assert.strictEqual(unix.kills[0].signal, 'SIGKILL');
			});
	})
	.then(function () { console.log('Tests passed'); })
	.catch(function (error) { console.error(error); process.exitCode = 1; });