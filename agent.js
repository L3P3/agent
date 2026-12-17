#!/usr/bin/env node
'use strict';

const child_process = require('child_process');
const os = require('os');

const IS_WINDOWS = process.platform === 'win32';
const SHELL = (
	IS_WINDOWS
	?	process.env.ComSpec || process.env.COMSPEC || 'cmd.exe'
	:	'bash'
);
let HAS_BASH = false;
if (IS_WINDOWS) {
	try {
		child_process.execSync('bash -c "exit 0"', { shell: SHELL, stdio: 'ignore', timeout: 5000 });
		HAS_BASH = true;
	}
	catch (error) {}
}

let config = {};
if (
	'linux,darwin,freebsd,openbsd,sunos'.split(',').indexOf(process.platform) !== -1
) {
	try {
		config = JSON.parse(
			require('fs')
				.readFileSync('/etc/agent.json', 'utf-8')
		);
		if (!config) throw new Error('error: config file is empty');
	}
	catch (err) {
		if (err.code !== 'ENOENT') {
			console.error(err.message);
			process.exit(1);
		}
	}
}

let VERSION = 'unknown';
try {
	VERSION = require('./package.json').version;
}
catch(e) {}
const API = config.api || 'https://l3p3.de/api/llama/v1/chat/completions';
const MODEL = config.model;
const TOOLS = [{
	type: 'function',
	function: {
		name: 'run_shell_command',
		description: 'Execute a ' + (IS_WINDOWS ? 'Windows command prompt (cmd.exe)' : 'bash') + ' command in the local environment and return stdout/stderr. Each output is limited to 4KB by default. The shell is: `' + (IS_WINDOWS ? process.cwd() + '>' : (process.env.USER || 'user') + '@' + os.hostname() + ':' + process.cwd() + '$') + '`.',
		parameters: {
			type: 'object',
			properties: {
				command: {
					type: 'string',
					description: 'The exact shell command to execute.',
				},
				timeout: {
					type: 'integer',
					minimum: 1,
					maximum: 2147483,
					description: 'The maximum time in seconds to wait for the command to finish. Example: For stuff that could take very long, use 86400. For instant stuff, use 5.',
				},
				output_limit: {
					type: 'integer',
					minimum: 1,
					maximum: 1024,
					description: 'Maximum stdout and stderr size in KB each. Defaults to 4 to not waste too many tokens. Only set higher when needed.',
				},
			},
			required: ['command'],
		},
	},
}];
const FONT_COMMAND = '\x1b[92m';
const FONT_NORMAL = '\x1b[0m';

const IS_HTTPS = API.startsWith('https:');
const transport = IS_HTTPS ? require('https') : require('http');
transport.globalAgent.keepAlive = true;
transport.globalAgent.options.keepAlive = true;
transport.globalAgent.options.timeout = 0;
if (
	IS_HTTPS &&
	process.versions.node.split('.')[0] < 8
) {
	transport.globalAgent.options.rejectUnauthorized = false;
	// HACK: older agents calculate the socket pool key before applying agent options
	const addRequest = transport.globalAgent.addRequest;
	transport.globalAgent.addRequest = function (request, options) {
		if (
			options &&
			typeof options === 'object' &&
			options.rejectUnauthorized === undefined
		) {
			options.rejectUnauthorized = false;
		}
		return addRequest.apply(this, arguments);
	};
}

const api_request = body => new Promise((resolve, reject) => {
	const data = JSON.stringify(body);
	const request = transport.request(API, response => {
		response.on('error', reject);
		if (response.statusCode < 200 || response.statusCode >= 300) {
			response.resume();
			reject(new Error(`api request failed with status ${response.statusCode}: ${response.statusMessage}`));
			return;
		}
		let output = '';
		response.setEncoding('utf8');
		response.on('data', chunk => { output += chunk; });
		response.on('end', () => {
			try {
				resolve(JSON.parse(output));
			}
			catch (error) {
				reject(error);
			}
		});
	});
	request.method = 'POST';
	request.setHeader('Content-Type', 'application/json');
	request.setHeader('Content-Length', Buffer.byteLength(data));
	request.setHeader('User-Agent', 'l3p3-agent/' + VERSION);
	request.setTimeout(0);
	request.on('error', reject);
	request.end(data);
});

const command_run = (cmd, timeout, output_limit) => new Promise(resolve => {
	output_limit *= 1024;
	let finished = false;
	let partial_stdout = '';
	let partial_stderr = '';
	const child = child_process.exec(cmd, {
		maxBuffer: output_limit,
		shell: SHELL,
		detached: !IS_WINDOWS,
		env: Object.assign({}, process.env, {
			PAGER: IS_WINDOWS ? '' : 'cat',
			GIT_PAGER: 'cat',
			GH_PAGER: IS_WINDOWS ? '' : 'cat',
			MANPAGER: IS_WINDOWS ? '' : 'cat',
			SYSTEMD_PAGER: 'cat',
		}),
	}, (error, stdout, stderr) => {
		if (finished) return;
		finished = true;
		clearTimeout(timer);
		let output = stdout.trim();
		if (stderr = stderr.trim()) {
			if (output) output += '\n';
			output += '[stderr]\n' + stderr;
		}
		if (error) {
			if (output) output += '\n';
			output += '[exit code ' + error.code + ', ' + error.message + ']';
		}
		resolve(output);
	});
	// Commands are non-interactive: EOF prevents programs waiting for input.
	child.stdin.on('error', () => {});
	child.stdin.end();
	child.stdout.on('data', chunk => {
		partial_stdout = (partial_stdout + chunk).slice(0, output_limit);
	});
	child.stderr.on('data', chunk => {
		partial_stderr = (partial_stderr + chunk).slice(0, output_limit);
	});
	const timer = setTimeout(() => {
		if (finished) return;
		finished = true;
		if (IS_WINDOWS && child.pid) {
			// Kill descendants as well as cmd.exe, which can retain pipes.
			child_process.execFile('taskkill', ['/pid', String(child.pid), '/t', '/f'], { timeout: 5000 }, () => {
				child.kill();
			});
		}
		else {
			try {
				if (child.pid) process.kill(-child.pid, 'SIGKILL');
				else child.kill();
			}
			catch (error) {
				child.kill();
			}
		}
		child.stdout.destroy();
		child.stderr.destroy();
		let output = partial_stdout.trim();
		if (partial_stderr.trim()) {
			if (output) output += '\n';
			output += '[stderr]\n' + partial_stderr.trim();
		}
		if (output) output += '\n';
		resolve(output + '[command timed out after ' + timeout + ' seconds]');
	}, timeout * 1e3);
});

const agent_run = (prompt, quiet) => {
	const messages = [
		{
			role: 'system',
			content: `You are an autonomous agent running locally under ${process.platform}:${process.arch}${IS_WINDOWS ? ':v' + os.release() : ''}. You were developed by L3P3 and are on version ${VERSION}. You accomplish tasks by executing shell commands. Inspect the environment, take necessary actions, and report final results directly to the user when finished. ${IS_WINDOWS ? 'Use Windows command prompt (cmd.exe) syntax, not PowerShell syntax.' + (HAS_BASH ? ' When needed, you may run POSIX commands via bash -c.' : ' Do not use bash syntax.') : 'Use bash syntax. To view/edit files, use the sed command. Do http(s) requests with curl when you like to.'} Do not ask questions, only finish the tasks properly or stop when you think you would do serious damage the user has not intended. Clean up after yourself.`,
		},
		{
			role: 'user',
			content: prompt,
		},
	];

	const next_request = () => {
		const request_body = {
			messages: messages,
			tools: TOOLS,
			tool_choice: 'auto',
			temperature: 0.1
		};
		if (MODEL) request_body.model = MODEL;
		return api_request(request_body).then(response => {
			const message = response.choices[0].message;
			messages.push(message);

			if (message.content) {
				console.log(message.content);
			}

			if (
				!message.tool_calls ||
				!message.tool_calls.length
			) {
				return;
			}

			let tools_done = Promise.resolve();
			for (const tool_call of message.tool_calls) {
				tools_done = tools_done.then(() => {
					let output;
					if (tool_call.function.name === 'run_shell_command') {
						const args = JSON.parse(tool_call.function.arguments);
						if (!quiet) console.log(FONT_COMMAND + (IS_WINDOWS ? '> ' : '$ ') + args.command + FONT_NORMAL);
						const timeout = parseInt(args.timeout);
						const output_limit = parseInt(args.output_limit);
						output = command_run(
							args.command,
							isNaN(timeout) || timeout < 1 ? 60 : Math.min(timeout, 2147483),
							isNaN(output_limit) || output_limit < 1 ? 4 : Math.min(output_limit, 1024)
						);
					}
					else {
						output = Promise.resolve(`[unknown tool: ${tool_call.function.name}]`);
					}
					return output.then(result => {
						if (!quiet) console.log(FONT_COMMAND + result + FONT_NORMAL);
						messages.push({
							role: 'tool',
							tool_call_id: tool_call.id,
							content: result,
						});
					});
				});
			}
			return tools_done.then(next_request);
		});
	};

	return next_request();
}

{
	const args = process.argv.slice(2);
	if (!args.length) {
		console.error('usage: agent [-v] <prompt>');
		process.exit(1);
	}
	const quiet = args[0] !== '-v';
	if (!quiet) args.shift();

	agent_run(
		args.join(' '),
		quiet
	).catch(error => {
		console.error(FONT_NORMAL + '\nerror:', error.message);
		process.exit(1);
	});
}
