import { BaseMqttClient } from './base_mqtt_client.ts';
import type * as ClientTypes from './client_types.ts';
import * as MqttStream from '../mqtt_stream_utils/mod.ts';
import { Deferred } from './promise.ts';
import { ConnectionClosedError, InvalidArgumentError, SendPacketError } from './error.ts';

// Time to wait for the peer to complete the WebSocket closing handshake, in milliseconds.
const closingHandshakeTimeout = 1 * 1000;

/**
 * MQTT client that connects over WebSocket (`ws://`) or WebSocket Secure (`wss://`), using the `mqtt` subprotocol.
 * Works in Deno and the browser.
 *
 * For `wss://`, the broker certificate is verified against the runtime's trust store; `caCerts`, `cert` and
 * `privateKey` are ignored.
 *
 * @example
 * ```ts
 * import { Mqtt, WebSocketMqttClient } from '@ymjacky/mqtt5';
 *
 * const client = new WebSocketMqttClient({
 *   url: new URL('ws://127.0.0.1:8080'),
 *   clientId: 'clientA',
 *   protocolVersion: Mqtt.ProtocolVersion.MqttV5,
 * });
 * await client.connect();
 * ```
 */
export class WebSocketMqttClient extends BaseMqttClient {
  /**
   * The underlying WebSocket.
   * @ignore
   */
  protected conn?: WebSocket;
  #frameBuffer = new MqttStream.MqttFrameBuffer();
  // Reports that `conn` is closed. Set until it is closed.
  #connectionClosed?: () => void;
  // Gives up `conn` when the peer does not complete the closing handshake started by close().
  #closingTimer?: ReturnType<typeof setTimeout>;

  /**
   * Creates a client. It does not connect until {@link WebSocketMqttClient.connect} is called.
   * @param options client options. `url` is required and must use `ws:` or `wss:`.
   * @throws {InvalidArgumentError} if `url` is not specified, if `protocolVersion` is not `Mqtt.ProtocolVersion.MqttV5` or
   * `Mqtt.ProtocolVersion.MqttV3_1_1`, if `keepAlive`, `outgoingTopicAliasMaximum` or `incomingTopicAliasMaximum`
   * is not an integer from 0 to 65,535, if
   * `clientId` or `username` is longer than 65,535 bytes in UTF-8 or contains U+0000 or a lone surrogate, if `password` is
   * longer than 65,535 bytes or a string with a lone surrogate, or if the `outgoingStore` cannot be used with the `clientId`.
   */
  constructor(options?: ClientTypes.ClientOptions) {
    if (!options?.url) {
      throw new InvalidArgumentError('url is required');
    }
    super(options);
  }

  /**
   * Opens the WebSocket connection. It is not aborted with a signal: close() also stops a WebSocket that is still opening,
   * and the `close` event then reports it.
   * @ignore
   */
  protected override open(): Promise<void> {
    const deferred = new Deferred<void>();

    // Discard any partial packet left over from a previous connection.
    this.#frameBuffer = this.createFrameBuffer();
    this.conn = new WebSocket(this.url, 'mqtt');
    this.conn.binaryType = 'arraybuffer';

    const conn = this.conn;
    const closed = () => {
      // Stop listening: a WebSocket given up by close() still reports events when its TCP connection ends.
      conn.onopen = null;
      conn.onmessage = null;
      conn.onerror = null;
      conn.onclose = null;
      if (this.#connectionClosed === closed) {
        this.#connectionClosed = undefined;
        clearTimeout(this.#closingTimer);
        this.#closingTimer = undefined;
      }
      this.detectClosed();
      // Closed before it opened: it could not be opened, or close() stopped it (connect timeout).
      deferred.reject(new ConnectionClosedError());
    };
    this.#connectionClosed = closed;

    this.conn.onclose = (_e: CloseEvent) => {
      closed();
    };

    // An error thrown from an event handler is an uncaught error, which terminates the process.
    const fatalError = (err: unknown) => {
      this.log('fatal error handling a received message', err);
      this.close();
    };
    this.conn.onmessage = (e: MessageEvent<unknown>) => {
      try {
        this.#frameBuffer.append(new Uint8Array(e.data as ArrayBuffer));

        while (true) {
          let receiveBytes: Uint8Array | undefined;
          try {
            receiveBytes = this.#frameBuffer.takePacket();
          } catch (streamError) {
            // Rejects for an error that is not a framing error.
            this.handleFramingError(streamError).catch(fatalError);

            // We can no longer safely interpret further bytes on this
            // connection. `this.conn.onclose` will call detectClosed() once the
            // connection actually closes (either from handleMalformedPacket()'s
            // close()/DISCONNECT-then-timer, or from the broker).
            return;
          }
          if (!receiveBytes) {
            return; // wait for the next message
          }

          // Not awaited: the packets are dispatched in order when it returns, and a malformed one is handled meanwhile.
          this.handleReceivedBytes(receiveBytes).catch(fatalError);
        }
      } catch (err) {
        fatalError(err);
      }
    };

    this.conn.onerror = (e: Event) => {
      if (e instanceof ErrorEvent) {
        this.log('error occurred.', e.message);
      }
      if (this.conn) {
        this.conn.close();
      }
    };

    this.conn.onopen = (_e: Event) => {
      deferred.resolve();
    };
    return deferred.promise;
  }

  /**
   * Writes bytes to the WebSocket. `WebSocket.send()` only queues them: the returned promise does not wait for them to be sent.
   * @throws {SendPacketError} if no connection has been opened.
   * @ignore
   */
  protected override write(bytes: Uint8Array): Promise<void> {
    if (!this.conn) {
      return Promise.reject(new SendPacketError());
    }
    try {
      this.log('writing bytes', bytes);
      // Throws e.g. when the WebSocket is not open.
      this.conn.send(bytes);
    } catch (err) {
      return Promise.reject(err);
    }
    return Promise.resolve();
  }

  /**
   * Closes the connection.
   *
   * `WebSocket.close()` only starts the closing handshake, and the `close` event is emitted when the peer answers it.
   * A peer that has become unreachable never does, so the connection is given up when the handshake is not completed in
   * time: the client is offline then, as after a `close` event. The WebSocket API cannot end the TCP connection
   * of such a WebSocket; the runtime keeps it until the connection ends.
   * @ignore
   */
  protected override close(): Promise<void> {
    const closed = this.#connectionClosed;
    if (this.conn && closed && this.#closingTimer === undefined) {
      this.conn.close();
      this.#closingTimer = setTimeout(() => {
        this.log('the closing handshake was not completed in time, giving up the connection');
        closed();
      }, closingHandshakeTimeout);
    }

    return Promise.resolve();
  }
}
