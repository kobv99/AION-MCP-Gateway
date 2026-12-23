'use strict';

const { randomBytes } = require('node:crypto');
const { existsSync } = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');

const baseDirectory = __dirname;
const appInSlot = path.join(baseDirectory, 'slots', 'A', 'aion-mcp-gateway.exe');
const appBesideBridge = path.join(baseDirectory, 'aion-mcp-gateway.exe');
const appPath = existsSync(appInSlot) ? appInSlot : appBesideBridge;
if (!existsSync(appPath)) fail('Packaged AION executable is missing.');

const pipePath = '\\\\.\\pipe\\aion-mcp-stdio-' + randomBytes(32).toString('hex');
const server = net.createServer();
let socket = null;
let child = null;
let stopping = false;
let shutdownExitCode = null;

server.on('connection', (connection) => {
  if (socket !== null) {
    connection.destroy();
    return;
  }
  socket = connection;
  connection.pipe(process.stdout);
  process.stdin.pipe(connection);
  connection.once('close', () => {
    process.stdin.unpipe(connection);
    if (!stopping) stopChild(0);
  });
  connection.once('error', (error) => {
    process.stderr.write('AION MCP bridge pipe error: ' + error.message + '\n');
    stopChild(1);
  });
});

server.once('error', (error) => fail('Could not create the private MCP pipe: ' + error.message));
server.listen(pipePath, () => {
  const environment = { ...process.env };
  delete environment.ELECTRON_RUN_AS_NODE;
  child = spawn(appPath, [
    '--mcp-stdio',
    '--mcp-stdio-pipe',
    pipePath,
    ...process.argv.slice(2),
  ], {
    cwd: process.cwd(),
    env: environment,
    windowsHide: true,
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  child.stderr.pipe(process.stderr);
  child.once('error', (error) => fail('Could not start the AION MCP host: ' + error.message));
  child.once('exit', (code) => {
    if (socket !== null && !socket.destroyed) socket.end();
    if (shutdownExitCode === null) stopChild(code ?? 1);
    else process.exitCode = shutdownExitCode;
  });
});

process.stdin.once('end', () => {
  if (socket !== null && !socket.destroyed) socket.end();
  else stopChild(0);
});
process.stdin.once('error', (error) => {
  process.stderr.write('AION MCP bridge stdin error: ' + error.message + '\n');
  stopChild(1);
});
process.stdout.once('error', (error) => {
  process.stderr.write('AION MCP bridge stdout error: ' + error.message + '\n');
  stopChild(1);
});
process.once('SIGTERM', () => stopChild(0));
process.once('SIGINT', () => stopChild(0));

function stopChild(exitCode) {
  if (shutdownExitCode === null) shutdownExitCode = exitCode;
  if (stopping) return;
  stopping = true;
  if (socket !== null && !socket.destroyed) socket.destroy();
  if (server.listening) server.close();
  if (child !== null && child.exitCode === null && child.signalCode === null) {
    child.kill();
    const timer = setTimeout(() => {
      if (child !== null && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }, 5000);
    timer.unref();
  }
  if (child === null || child.exitCode !== null || child.signalCode !== null) process.exitCode = shutdownExitCode;
}

function fail(message) {
  process.stderr.write('AION MCP bridge: ' + message + '\n');
  stopChild(1);
}
