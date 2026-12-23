import { ReadBuffer, serializeMessage, type JSONRPCMessage, type Transport } from '@modelcontextprotocol/server';
import net from 'node:net';

const PIPE_PATH_PREFIX = '\\\\.\\pipe\\aion-mcp-stdio-';

/** MCP JSON-RPC transport for a per-session Windows named pipe. */
export class NamedPipeMcpTransport implements Transport {
  private readonly readBuffer = new ReadBuffer();
  private socket: net.Socket | null = null;
  private closed = false;
  private started = false;
  private protocolVersion: string | null = null;
  private supportedProtocolVersions: readonly string[] = [];
  public onclose?: () => void;
  public onerror?: (error: Error) => void;
  public onmessage?: (message: JSONRPCMessage) => void;

  public constructor(
    private readonly pipePath: string,
    private readonly onPeerClosed?: () => void,
  ) {
    if (!pipePath.toLowerCase().startsWith(PIPE_PATH_PREFIX) || !/^[a-f0-9]{64}$/i.test(pipePath.slice(PIPE_PATH_PREFIX.length))) throw new Error('MCP_STDIO_PIPE_PATH_INVALID');
  }

  public async start(): Promise<void> {
    if (this.started) throw new Error('NamedPipeMcpTransport already started');
    this.started = true;
    await new Promise<void>((resolve, reject) => {
      const socket = net.createConnection(this.pipePath);
      this.socket = socket;
      const onConnectError = (error: Error): void => {
        socket.off('connect', onConnect);
        this.finish(error);
        reject(error);
      };
      const onConnect = (): void => {
        socket.off('error', onConnectError);
        socket.on('data', this.onData);
        socket.on('error', this.onSocketError);
        socket.on('end', () => this.finish());
        socket.on('close', () => this.finish());
        resolve();
      };
      socket.once('connect', onConnect);
      socket.once('error', onConnectError);
    });
  }

  public async send(message: JSONRPCMessage): Promise<void> {
    const socket = this.socket;
    if (this.closed || socket === null || !socket.writable) throw new Error('MCP_STDIO_PIPE_CLOSED');
    const serialized = serializeMessage(message);
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const cleanup = (): void => {
        socket.off('error', onError);
        socket.off('drain', onDrain);
      };
      const onError = (error: Error): void => {
        if (settled) return;
        settled = true;
        cleanup();
        this.onerror?.(error);
        reject(error);
      };
      const onDrain = (): void => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      };
      socket.once('error', onError);
      if (socket.write(serialized)) {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      } else if (!settled) socket.once('drain', onDrain);
    });
  }

  public async close(): Promise<void> {
    const socket = this.socket;
    if (this.closed || socket === null || socket.destroyed) {
      this.finish();
      return;
    }
    await new Promise<void>((resolve) => {
      socket.once('close', resolve);
      socket.end();
    });
  }

  public setProtocolVersion(version: string): void {
    this.protocolVersion = version;
  }

  public setSupportedProtocolVersions(versions: string[]): void {
    this.supportedProtocolVersions = versions;
  }

  private readonly onData = (chunk: Buffer): void => {
    try {
      this.readBuffer.append(chunk);
      while (true) {
        const message = this.readBuffer.readMessage();
        if (message === null) return;
        this.onmessage?.(message);
      }
    } catch (error: unknown) {
      const failure = error instanceof Error ? error : new Error('MCP_STDIO_PIPE_MESSAGE_INVALID');
      this.onerror?.(failure);
      void this.close();
    }
  };

  private readonly onSocketError = (error: Error): void => {
    this.onerror?.(error);
  };

  private readonly finish = (error?: Error): void => {
    if (error !== undefined) this.onerror?.(error);
    if (this.closed) return;
    this.closed = true;
    this.readBuffer.clear();
    this.onclose?.();
    this.onPeerClosed?.();
  };
}

