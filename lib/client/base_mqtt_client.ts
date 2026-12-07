import * as Mqtt from '../mqtt/mod.ts';
import * as MqttPackets from '../mqtt_packets/mod.ts';
import type * as MqttProperties from '../mqtt_properties/mod.ts';
import * as MqttUtils from '../mqtt_utils/mod.ts';
import { Session } from './session.ts';
import { TopicAliasManager } from './topic_alias.ts';
import type * as ClientTypes from './client_types.ts';
import {
  ConnectionClosedError,
  ConnectTimeoutError,
  InvalidArgumentError,
  InvalidPacketBeforeConnackError,
  MalformedPacketError,
  MqttClientError,
  PacketTooLargeError,
  SendPacketError,
  StateIsNotOfflineError,
  StateIsNotOnlineError,
  UnsupportedByProtocolVersionError,
} from './error.ts';
import { Deferred } from './promise.ts';
import { Timer } from './timer.ts';
import {
  type BrokerCapabilities,
  brokerCapabilitiesOf,
  unrestrictedBroker,
  validateAuth,
  validateClientOptions,
  validateConnect,
  validateDisconnect,
  validateOptionsArgument,
  validatePublish,
  validatePublishCapabilities,
  validateSubscribe,
  validateSubscribeCapabilities,
  validateUnsubscribe,
} from './validation.ts';
import { IncomingMemoryStore, type IncomingStore } from '../mqtt_store/mod.ts';
import { createCustomEvent, type CustomEventListener, type CustomEventMap } from './events.ts';
import * as MqttStream from '../mqtt_stream_utils/mod.ts';

import type {
  AnyPacket,
  AuthPacket,
  ConnackPacket,
  ConnectPacket,
  DisconnectPacket,
  PingrespPacket,
  PubackPacket,
  PubcompPacket,
  PublishPacket,
  PublishPacketWithId,
  PubrecPacket,
  PubrelPacket,
  SubackPacket,
  SubscribePacket,
  UnsubackPacket,
  UnsubscribePacket,
} from '../mqtt_packets/mod.ts';

/**
 * One connection of the client, from connect() until it is closed. Each connect() makes a new one: work that belongs to a
 * connection and can outlive it, e.g. startConnect() or handleConnack() waiting for something, compares it with the
 * connection of the state to know whether its connection is still the current one, and leaves the next one alone.
 */
type Connection = {
  /**
   * The connect() of the connection, until it settles: it resolves when CONNACK has accepted the connection and the session
   * has been updated, and otherwise settles when the connection is closed (detectClosed()).
   */
  connect?: Deferred<ConnackPacket>;
  /** Why the pending connect() fails when the connection is closed. ConnectionClosedError if not set. */
  connectFailure?: Error;
  /** The disconnect() in progress: it settles when the connection is closed, or when DISCONNECT cannot be sent. */
  disconnect?: Deferred<void>;
  /** Resolves when the connection is closed (detectClosed()): {@link BaseMqttClient.closed}. Never rejects. */
  closed: Deferred<void>;
};

/** Where the client is, with what belongs to the connection in that state. */
type ConnectionState =
  | { kind: 'offline' }
  // The connection is being opened, or CONNECT has been sent and CONNACK has not been received yet.
  | {
    kind: 'connecting';
    connection: Connection;
    // Gives up the connect(): aborts the opening of the connection, or closes the connection. connect() then rejects with
    // `reason` when the client is offline again.
    abort: (reason: Error) => void;
    // The CONNACK with which the broker refused the connection: connect() resolves with it when the connection is closed.
    refusedConnack?: ConnackPacket;
  }
  // CONNACK has accepted the connection. connect() is still pending while the session is being updated.
  | { kind: 'online'; connection: Connection }
  // The client has sent DISCONNECT and waits for the connection to close. Nothing may be sent any more [MQTT-3.14.4-1].
  | { kind: 'disconnecting'; connection: Connection };

/** A packet kept in the session, read to be resent after reconnecting, and its bytes. */
type ResendTarget = { packet: PublishPacketWithId | PubrelPacket; bytes: Uint8Array };

const defaultKeepAlive = 10; // 10 sec
const defaultConnectTimeout = 10 * 1000;
const defaultDisconnectTimeout = 1 * 1000;
const defaultPingrespTimeout = 2 * 1000;

/** Returns `value` if it is a positive number, otherwise `defaultValue`. */
function positiveOrDefault(value: number | undefined, defaultValue: number): number {
  return value !== undefined && value > 0 ? value : defaultValue;
}

/**
 * Creates the Deferred whose promise connect(), publish(), subscribe(), unsubscribe() and auth() return.
 * A rejection reaches callers that await the promise, but never becomes an unhandled rejection
 * (which terminates the process in Deno) when a caller ignores the promise.
 */
function createRequestDeferred<T>(): Deferred<T> {
  const deferred = new Deferred<T>();
  deferred.promise.catch(() => {});
  return deferred;
}

/**
 * Copies the PUBLISH properties given to publish() or the Will properties given to connect(), with the Uint8Array and the
 * arrays in them, so that the caller may change or reuse its objects as soon as the method returns.
 */
function copyMessageProperties<T extends MqttProperties.UserPublishProperties | MqttProperties.WillProperties>(properties: T): T {
  const copy = { ...properties };
  if (properties.correlationData) {
    copy.correlationData = new Uint8Array(properties.correlationData);
  }
  if (properties.userProperties) {
    copy.userProperties = properties.userProperties.map(({ key, val }) => ({ key, val }));
  }
  return copy;
}

/** The will message of CONNECT. */
type Will = NonNullable<ConnectPacket['will']>;

/**
 * Copies the will given to connect(), with the payload as bytes: a string is encoded as UTF-8. The client keeps the copy for
 * the next connect() calls, so the caller may change or reuse its objects as soon as connect() returns.
 */
function copyWill(will: NonNullable<ClientTypes.ConnectOptions['will']>): Will {
  const { payload, properties } = will;
  return {
    retain: will.retain,
    qos: will.qos,
    topic: will.topic,
    // new Uint8Array() makes a plain copy, also of a subclass whose slice() shares the memory, such as Buffer.
    payload: typeof payload === 'string' ? MqttUtils.stringToBytes(payload) : payload && new Uint8Array(payload),
    properties: properties && copyMessageProperties(properties),
  };
}

/**
 * The API shared by {@link MqttClient} and {@link WebSocketMqttClient}: connecting, publishing, subscribing and events.
 *
 * It is exported as a type only, e.g. to write a function that accepts either client.
 * It is not meant to be subclassed; its protected members may change without notice.
 *
 * @example
 * ```ts
 * import { type BaseMqttClient, Mqtt } from '@ymjacky/mqtt5';
 *
 * async function subscribeAll(client: BaseMqttClient, topics: string[]) {
 *   await client.subscribe(topics, { qos: Mqtt.QoS.AtLeastOnce });
 * }
 * ```
 */
export abstract class BaseMqttClient {
  /**
   * The URL of the broker to connect to.
   * @ignore
   */
  protected url: URL;
  #userName?: string;
  // The Password is Binary Data: kept as the bytes that are sent.
  #password?: Uint8Array;
  #clientId: string;
  // Keep Alive sent in CONNECT.
  #keepAlive: number;
  // Keep Alive used for the current connection: the Server Keep Alive in CONNACK if present, otherwise keepAlive.
  #currentKeepAlive: number;
  /**
   * The MQTT protocol version used for the connection.
   * @ignore
   */
  protected protocolVersion: Mqtt.ProtocolVersion;
  // Clean Start of ClientOptions, used by the connect() calls without `clean`.
  readonly #clean: boolean;
  #connectTimeout: number;
  #disconnectTimeout: number;
  #state: ConnectionState = { kind: 'offline' };
  #session: Session;
  #incomingStore: IncomingStore;
  // Tail of the chain that runs received packet handlers one at a time.
  #packetHandling: Promise<void> = Promise.resolve();
  readonly #timers = {
    // Gives up connect() if CONNACK is not received within `connectTimeoutMS` (startConnectTimer()).
    connect: new Timer(),
    // Closes the connection if the broker does not close it after DISCONNECT (startDisconnectTimer()).
    disconnect: new Timer(),
    // Sends PINGREQ when nothing is sent within the keep alive interval (startKeepAliveTimer()).
    keepAlive: new Timer(),
    // Closes the connection if PINGRESP is not received (startPingrespTimer()).
    pingresp: new Timer(),
  };
  /**
   * Logger given by the `logger` option; does nothing by default.
   * @ignore
   */
  protected log: (msg: string, ...args: unknown[]) => void;
  /**
   * ca certificate.
   * @example
   * ```
   * ["-----BEGIN CERTIFICATE-----\n...\n-----END CERTIFICATE-----\n"]
   * ```
   * @ignore
   */
  protected caCerts?: string[];
  /**
   * client certificate.
   * @example
   * ```
   * "-----BEGIN CERTIFICATE-----\n...\n-----END CERTIFICATE-----\n"
   * ```
   * @ignore
   */
  protected cert?: string;
  /**
   * client private key.
   * @example
   * ```
   * "-----BEGIN RSA PRIVATE KEY-----\n...\n-----END RSA PRIVATE KEY-----\n"
   * ```
   * @ignore
   */
  protected privateKey?: string;

  #connectProperties?: MqttProperties.ConnectProperties;
  // The will message of the last connect(), sent again by the connect() calls without `will`.
  #will?: Will;

  /**
   * Dispatches the client events registered with `on()`.
   * @ignore
   */
  protected eventTarget: EventTarget;
  #pingrespTimeoutMs: number;
  #outgoingTopicAliasMaximum?: number;
  #topicAliasManagerAboutSend?: TopicAliasManager;
  #incomingTopicAliasMaximum?: number;
  #topicAliasMapAboutReceive: Map<number, string>;
  // Maximum Packet Size of the broker (CONNACK) for the current connection. No limit if undefined.
  #maximumPacketSizeAboutSend?: number;
  // What the broker accepts (Maximum QoS, Retain Available, ...) for the current connection, from CONNACK.
  #brokerCapabilities: BrokerCapabilities = unrestrictedBroker;
  // Settles when the PUBLISH of the last publish() call has been written or has failed (see waitForPublishTurn()).
  #publishQueue: Promise<void> = Promise.resolve();

  /**
   * Creates a client. Use {@link MqttClient} or {@link WebSocketMqttClient}.
   * @throws {InvalidArgumentError} if `protocolVersion` is not `Mqtt.ProtocolVersion.MqttV5` or
   * `Mqtt.ProtocolVersion.MqttV3_1_1`, if `keepAlive`, `outgoingTopicAliasMaximum` or `incomingTopicAliasMaximum`
   * is not an integer from 0 to 65,535, if
   * `clientId` or `username` is longer than 65,535 bytes in UTF-8 or contains U+0000 or a lone surrogate, if `password` is
   * longer than 65,535 bytes or a string with a lone surrogate, or if the `outgoingStore` cannot be used with the `clientId`.
   */
  constructor(options?: ClientTypes.ClientOptions) {
    this.protocolVersion = options?.protocolVersion ?? Mqtt.ProtocolVersion.MqttV5;
    validateClientOptions(options, this.protocolVersion);

    this.url = options?.url ?? new URL('mqtt://127.0.0.1:1883');
    this.log = options?.logger ?? (() => {});
    this.#userName = options?.username;
    // A Uint8Array is copied: the caller may change it after the constructor returns, and it is sent on every connection.
    const password = options?.password;
    this.#password = typeof password === 'string' ? MqttUtils.stringToBytes(password) : password && new Uint8Array(password);
    this.#clientId = options?.clientId ?? '';
    this.#keepAlive = options?.keepAlive ?? defaultKeepAlive;
    this.#currentKeepAlive = this.#keepAlive;
    this.#clean = options?.clean ?? true;
    this.#connectTimeout = positiveOrDefault(options?.connectTimeoutMS, defaultConnectTimeout);
    this.#disconnectTimeout = positiveOrDefault(options?.disconnectTimeoutMS, defaultDisconnectTimeout);

    this.#incomingStore = options?.incomingStore ?? new IncomingMemoryStore();

    // The store is used whatever `clean` is: the session lasts for the Session Expiry Interval (MQTT 5.0), and
    // the broker tells in CONNACK (Session Present) whether the stored packets are resent or removed.
    const outgoingStore = options?.outgoingStore;
    try {
      outgoingStore?.setClientId?.(this.#clientId);
    } catch (err) {
      throw new InvalidArgumentError(`the outgoingStore cannot be used with the clientId '${this.#clientId}': ${(err as Error).message}`, { cause: err });
    }
    this.#session = new Session(this.#clientId, outgoingStore);

    this.caCerts = options?.caCerts;
    this.cert = options?.cert;
    this.privateKey = options?.privateKey;

    this.eventTarget = new EventTarget();
    this.#pingrespTimeoutMs = positiveOrDefault(options?.pingrespTimeoutMS, defaultPingrespTimeout);

    if (this.protocolVersion === Mqtt.ProtocolVersion.MqttV5 && options?.outgoingTopicAliasMaximum) {
      this.#outgoingTopicAliasMaximum = options.outgoingTopicAliasMaximum;
    }

    if (this.protocolVersion === Mqtt.ProtocolVersion.MqttV5 && options?.incomingTopicAliasMaximum) {
      this.#incomingTopicAliasMaximum = options.incomingTopicAliasMaximum;
    }
    this.#topicAliasMapAboutReceive = new Map<number, string>();
  }

  /**
   * Encodes a packet to send. Its Remaining Length must not be larger than the largest MQTT allows, and the packet
   * must not be larger than the Maximum Packet Size of the broker ([MQTT-3.2.2-15]).
   * DISCONNECT and AUTH that are too large are encoded again without the Reason String and User Properties, which must not
   * be sent when they make the packet too large ([MQTT-3.14.2-3], [MQTT-3.14.2-4], [MQTT-3.15.2-2], [MQTT-3.15.2-3]).
   * @throws {PacketTooLargeError}
   * @throws {MqttPacketSerializeError} if the packet cannot be encoded for another reason.
   */
  private encodePacket(packet: AnyPacket): Uint8Array {
    const name = packet.type.toUpperCase();
    let bytes: Uint8Array;
    try {
      bytes = MqttPackets.packetToBytes(packet, this.protocolVersion);
    } catch (err) {
      // The encoder fails on the Remaining Length when it builds the fixed header, before copying a large payload.
      if (err instanceof MqttPackets.MqttPacketsError.MqttPacketSerializeError && err.cause instanceof MqttUtils.MqttUtilsError.RemainingLengthError) {
        throw new PacketTooLargeError(`${name} has a Remaining Length larger than ${MqttUtils.maxVariableByteInteger} bytes, the largest MQTT allows`, {
          cause: err,
        });
      }
      throw err;
    }
    const max = this.#maximumPacketSizeAboutSend;
    if (typeof max === 'undefined' || bytes.length <= max) {
      return bytes;
    }
    if (
      (packet.type === 'disconnect' || packet.type === 'auth') &&
      (packet.properties?.reasonString !== undefined || packet.properties?.userProperties !== undefined)
    ) {
      this.log(`${name} is too large for the broker: sending it without the Reason String and User Properties`);
      const properties = { ...packet.properties };
      delete properties.reasonString;
      delete properties.userProperties;
      return this.encodePacket({ ...packet, properties });
    }
    throw new PacketTooLargeError(`${name} is ${bytes.length} bytes, larger than the Maximum Packet Size ${max} of the broker`);
  }

  /**
   * Encodes and sends a packet, and restarts the keep alive timer.
   * @param bytes the packet already encoded by the caller, if any.
   * @throws {ConnectionClosedError} if the packet cannot be written, e.g. because the broker has closed the connection.
   * Its `cause` is the error of the transport, e.g. `Deno.errors.BrokenPipe`. The packet may or may not have reached the broker.
   */
  private async sendPacket(packet: AnyPacket, bytes?: Uint8Array): Promise<void> {
    try {
      if (this.#state.kind === 'offline') {
        this.log(`can't send packet because offline.`, packet);
        throw new SendPacketError();
      }
      if (this.#state.kind === 'disconnecting' && packet.type !== 'disconnect') {
        this.log(`can't send packet because DISCONNECT has been sent.`, packet);
        throw new SendPacketError();
      }

      this.log(`sending ${packet.type} packet`, packet);
      const data = bytes ?? this.encodePacket(packet);
      // No PINGREQ after DISCONNECT.
      if (packet.type !== 'disconnect') {
        this.startKeepAliveTimer();
      }
      try {
        await this.write(data);
      } catch (err) {
        // The error of the transport, e.g. Deno.errors.BrokenPipe when the broker has closed the connection: callers get
        // a ConnectionClosedError, as when the connection is closed while they wait for a reply.
        throw (err instanceof MqttClientError) ? err : new ConnectionClosedError({ cause: err });
      }
    } catch (err) {
      this.log('sendPacket: ', err);
      throw err;
    }
  }

  /**
   * Send a packet without waiting for completion, e.g. a response to a
   * received packet. A send failure (e.g. the peer has closed the connection)
   * is only logged by sendPacket(); the closed connection itself is detected
   * by the receive side.
   */
  private sendPacketInBackground(packet: AnyPacket, bytes?: Uint8Array): void {
    this.sendPacket(packet, bytes).catch(() => {
      // already logged in sendPacket()
    });
  }

  /**
   * Opens the transport connection to the broker.
   * @param signal aborted when connect() gives up (connect timeout). Opening that is still in progress then rejects,
   * and a connection that opens later is closed without being used.
   * @ignore
   */
  protected abstract open(signal: AbortSignal): Promise<void>;

  /**
   * Connects to the broker: opens the connection, sends CONNECT and waits for CONNACK.
   *
   * The returned promise resolves with the CONNACK packet even when the broker rejects the connection,
   * so check its `reasonCode` (MQTT 5.0) / `returnCode` (MQTT 3.1.1).
   * When the broker rejects the connection, the client does not become online: it closes the connection, and the promise
   * resolves when the connection is closed.
   * After the client is closed, it can connect again with this method; it does not reconnect automatically.
   * When the broker has kept the session (Session Present), the QoS 1 / QoS 2 messages in flight are resent after the promise
   * resolves, in the order they were published and within the Receive Maximum of the broker; publish() calls made meanwhile
   * are sent after them.
   * When the returned promise rejects, or resolves with a CONNACK that rejects the connection, the client is offline again,
   * so this method can be called again right away.
   * A rejection of an ignored promise does not terminate the process; await the promise to handle failures.
   * The properties and the will message are kept: a later call without them, e.g. `connect()` to reconnect, sends them
   * again (`will: null` stops sending the will message). `clean` applies to its call only.
   *
   * @param options {@link ClientTypes.ConnectOptions}: clean start, MQTT 5.0 properties ({@link MqttProperties.ConnectProperties}) and will message.
   * @returns the received CONNACK packet ({@link MqttPackets.ConnackPacket}). Check its `reasonCode` (MQTT 5.0) or `returnCode` (MQTT 3.1.1):
   * the promise resolves even when the broker refuses the connection.
   * @throws {StateIsNotOfflineError} if the client is already connected or connecting.
   * @throws {InvalidTopicNameError} if the Will Topic or Will Response Topic is not a valid Topic Name. Nothing is sent.
   * @throws {InvalidArgumentError} if `will` is neither an object nor null, the Will QoS is not 0, 1 or 2, or the Will Payload
   * is not a string or a Uint8Array, is longer than 65,535 bytes, or is a string with a lone surrogate, which UTF-8 cannot
   * encode. Nothing is sent, and the kept properties and will message do not change.
   * @throws {InvalidPropertyError} if a CONNECT or Will property is invalid. Nothing is sent.
   * @throws {PacketTooLargeError} if CONNECT is larger than MQTT allows. No connection is opened.
   * @throws {MqttPacketSerializeError} if CONNECT cannot be encoded, e.g. a property that is not one of CONNECT, which connect()
   * does not check, has a value that MQTT cannot send, such as an `assignedClientIdentifier` with U+0000. No connection is opened.
   * @throws {ConnectTimeoutError} if CONNACK is not received within `connectTimeoutMS`, including the time to open the connection.
   * @throws {InvalidPacketBeforeConnackError} if a packet that the client cannot accept is received before CONNACK, e.g. a
   * malformed CONNACK, or a PUBLISH, which the broker must not send before CONNACK. The client closes the connection
   * without sending DISCONNECT.
   * @throws {ConnectionClosedError} if the connection is closed before CONNACK is received, e.g. by `disconnect({ force: true })`.
   * `WebSocketMqttClient` also rejects with it when the connection cannot be opened.
   * @throws {Error} `MqttClient`: the error of opening the connection, e.g. `Deno.errors.ConnectionRefused` when the broker is not running,
   * or `Deno.errors.InvalidData` when the certificate of the broker is not trusted (`mqtts:`).
   * @throws {Error} the error of the session store (`outgoingStore`), if it fails when CONNACK is received. The connection is closed.
   * @example
   * mqtt
   * ```ts
   * import { MqttClient } from '@ymjacky/mqtt5';
   *
   * const client = new MqttClient();
   * await client.connect();
   * ```
   *
   * using properties
   * ```ts
   * import { MqttClient, MqttProperties } from '@ymjacky/mqtt5';
   *
   * const properties: MqttProperties.ConnectProperties = {
   *   sessionExpiryInterval: 300,
   *   receiveMaximum: 10,
   *   maximumPacketSize: 128,
   *   topicAliasMaximum: 20,
   *   requestResponseInformation: false,
   *   requestProblemInformation: false,
   *   userProperties: [
   *     { key: 'userProp1', val: 'userData1' },
   *     { key: 'userProp2', val: 'userData2' },
   *     { key: 'userProp2', val: 'userData3' },
   *   ],
   * };
   * const client = new MqttClient();
   * await client.connect({ properties });
   * ```
   *
   * using will
   * ```ts
   * import { Mqtt, MqttClient } from '@ymjacky/mqtt5';
   *
   * const client = new MqttClient();
   * await client.connect({
   *   will: {
   *     topic: 'topicA',
   *     qos: Mqtt.QoS.AtLeastOnce,
   *     payload: 'will message',
   *     properties: { userProperties: [{ key: 'userProp1', val: 'userData1' }] },
   *   },
   * });
   * ```
   */
  public connect(
    options?: ClientTypes.ConnectOptions,
  ): Promise<ConnackPacket> {
    const deferred = createRequestDeferred<ConnackPacket>();
    this.startConnect(options, deferred).catch((err) => deferred.reject(err));
    return deferred.promise;
  }

  /** Opens the connection and sends CONNECT for connect(). CONNACK, a failure or the connect timeout settles `deferred`. */
  private async startConnect(options: ClientTypes.ConnectOptions | undefined, deferred: Deferred<ConnackPacket>): Promise<void> {
    if (this.#state.kind !== 'offline') {
      throw new StateIsNotOfflineError('connect');
    }

    validateConnect(options, this.protocolVersion);

    // Clean Start applies to this call only: e.g. connect({ clean: true }) to discard the session must not make the next
    // connect() calls discard it too.
    const clean = options?.clean ?? this.#clean;
    // The properties and the will are saved for reconnect: a connect() without them sends them again. `will: null` sends
    // no will message, and forgets the saved one.
    let connectProperties = options?.properties ?? this.#connectProperties;
    const will = options?.will === undefined ? this.#will : options.will === null ? undefined : copyWill(options.will);
    if (this.#incomingTopicAliasMaximum) {
      // Tell the broker that you can receive topic alias
      connectProperties = { ...connectProperties, topicAliasMaximum: this.#incomingTopicAliasMaximum };
    }

    const connectPacket: AnyPacket = {
      type: 'connect',
      clientId: this.#clientId,
      username: this.#userName,
      password: this.#password,
      protocolVersion: this.protocolVersion,
      clean,
      keepAlive: this.#keepAlive,
      properties: connectProperties,
      will,
    };
    // The limits of the previous connection do not apply: the new ones come in CONNACK.
    this.#maximumPacketSizeAboutSend = undefined;
    this.#brokerCapabilities = unrestrictedBroker;
    // Nor do the topic aliases of the broker: they are valid on one connection only.
    this.#topicAliasMapAboutReceive.clear();
    // Encode before opening the connection: if it fails, nothing is opened or changed.
    const bytes = this.encodePacket(connectPacket);

    this.#connectProperties = connectProperties;
    this.#will = will;
    const connection: Connection = { connect: deferred, closed: new Deferred<void>() };
    const opening = new AbortController();
    // Aborts the opening of the connection, or closes the connection. detectClosed() then rejects connect() with `reason`.
    const abort = (reason: Error) => {
      connection.connectFailure = reason;
      opening.abort(reason);
      this.close().catch((err) => this.log('failed to close the connection:', err));
    };
    this.#state = { kind: 'connecting', connection, abort };

    let opened = false;
    try {
      this.startConnectTimer(abort);
      this.log(`opening connection to ${this.url}`);
      await this.open(opening.signal);
      opened = true;

      this.log(`sending ${connectPacket.type} packet`, connectPacket);
      await this.write(bytes);
    } catch (err) {
      const e = err instanceof Error ? err : new Error(String(err));
      this.log(`caught error opening connection: ${e.message}`);

      // The transport may have reported the close already, and connect() may even have been called again.
      if (!this.connectPending(connection)) {
        return;
      }
      // detectClosed() rejects connect(). Keep the reason of a connect timeout, which aborts the opening.
      connection.connectFailure ??= e;
      if (opened) {
        // CONNECT could not be written: close the connection that was opened. The transport then reports the close.
        await this.close();
      } else {
        this.detectClosed();
      }
    }
  }

  /**
   * Returns the number of sent QoS 1 / QoS 2 PUBLISH messages whose acknowledgment flow has not completed yet.
   */
  public async publishInflightCount(): Promise<number> {
    return await this.#session.publishInflightCount();
  }

  /**
   * Publishes a message.
   *
   * The returned promise resolves when the flow for the QoS level completes: right after sending for QoS 0,
   * on PUBACK for QoS 1, and on PUBCOMP for QoS 2. A failure reported by the broker resolves with its reason code
   * in {@link ClientTypes.PublishResult.reasonCode} instead of rejecting.
   * A rejection of an ignored promise does not terminate the process; await the promise to handle failures.
   *
   * Messages are sent in the order publish() is called, whatever their QoS: each PUBLISH is sent after the PUBLISH
   * of the previous call has been written to the connection, or has failed.
   *
   * The payload and the properties are copied when publish() is called: changing or reusing them afterwards does not
   * change the message, also when it is resent after reconnecting.
   *
   * The broker limits, in CONNACK, what the client may send. QoS 1 and QoS 2: no more PUBLISH packets are in flight than its
   * Receive Maximum (MQTT 5.0, 65,535 if it has none), so a call waits until the PUBACK or PUBCOMP of an earlier message
   * arrives, and the calls after it wait too. If the connection is closed while waiting, the call rejects with `StateIsNotOnlineError`.
   * After reconnecting, the messages in flight kept in the session are resent first, also within the Receive Maximum, and the
   * calls wait for them. A QoS 1 or 2 message whose connection is closed while it is being stored in the session is in flight
   * too: it is not sent then, and is resent after reconnecting. So is one whose PUBLISH cannot be written, e.g. because the
   * broker has closed the connection: the call does not reject then, but keeps waiting for the flow to complete after
   * reconnecting.
   * A QoS higher than the Maximum QoS of the broker, and `retain` when the broker does not support retained messages
   * (Retain Available is 0), are rejected with {@link QoSNotSupportedError} and {@link RetainNotSupportedError}: the broker
   * would close the connection.
   *
   * @param topic topic name
   * @param payload payload. A Uint8Array is sent as it is; a string is encoded as UTF-8.
   * @param options {@link ClientTypes.PublishOptions}: QoS, retain and DUP flags, and the MQTT 5.0 PUBLISH properties
   * ({@link MqttProperties.UserPublishProperties}). QoS defaults to `Mqtt.QoS.AtMostOnce`.
   * @returns the result of the publish flow ({@link ClientTypes.PublishResult}): its `reasonCode` is 0x80 (128) or more on failure.
   * @throws {StateIsNotOnlineError} if the client is not connected.
   * @throws {InvalidTopicNameError} if `topic` or the Response Topic is not a valid Topic Name. Nothing is sent.
   * @throws {InvalidArgumentError} if the payload is not a string or a Uint8Array, or is a string with a lone surrogate,
   * which UTF-8 cannot encode, the QoS is not 0, 1 or 2, or `dup` is true with QoS 0. Also if `options` is not an object, or a fourth argument is given:
   * the properties are `options.properties` since 0.3.0. Nothing is sent.
   * @throws {QoSNotSupportedError} if the QoS is higher than the Maximum QoS of the broker (CONNACK). Nothing is sent.
   * @throws {RetainNotSupportedError} if `retain` is true and the broker does not support retained messages. Nothing is sent.
   * @throws {InvalidPropertyError} if a property is invalid. Nothing is sent.
   * @throws {PacketTooLargeError} if PUBLISH is larger than the Maximum Packet Size of the broker or than MQTT allows,
   * or QoS 1 and 2: than the session store can keep. Nothing is sent.
   * QoS 1 and 2 are checked with the Topic Name even when a topic alias would make them smaller: they are kept in the session
   * with it, to be resent after reconnecting. They are also rejected when resent after reconnecting and larger than
   * the Maximum Packet Size of the new connection; the message is removed from the session.
   * @throws {MqttPacketSerializeError} if PUBLISH cannot be encoded. Nothing is sent.
   * @throws {PacketIdsExhaustedError} QoS 1 and 2: if all the packet IDs are in use by requests that have not completed. Nothing is sent.
   * @throws {SessionLostError} QoS 1 and 2: if the broker did not keep the session when reconnecting before the flow completed.
   * @throws {ConnectionClosedError} QoS 0: if PUBLISH cannot be written, e.g. because the broker has closed the connection.
   * The message may or may not have reached the broker. `cause` is the error of the transport, e.g. `Deno.errors.BrokenPipe`.
   * @example
   * ```ts
   * import { Mqtt, MqttClient, MqttProperties } from '@ymjacky/mqtt5';
   *
   * const client = new MqttClient();
   *
   * await client.publish('topicA', 'payload', { qos: Mqtt.QoS.AtMostOnce });
   * await client.publish('topicA', 'payload', { qos: Mqtt.QoS.AtLeastOnce });
   * await client.publish('topicA', 'payload', { qos: Mqtt.QoS.ExactlyOnce });
   * await client.publish('topicA', new TextEncoder().encode('payloadA'), { qos: Mqtt.QoS.ExactlyOnce });
   * await client.publish('topicA', 'payloadA', { qos: Mqtt.QoS.AtLeastOnce, dup: true, retain: true });
   *
   * const properties: MqttProperties.UserPublishProperties = {
   *   payloadFormatIndicator: 1,
   *   messageExpiryInterval: 60,
   *   responseTopic: 'responseTopicA',
   *   correlationData: new TextEncoder().encode('correlationDataA'),
   *   userProperties: [
   *     { key: 'userProp1', val: 'userData1' },
   *     { key: 'userProp2', val: 'userData2' },
   *     { key: 'userProp2', val: 'userData3' },
   *   ],
   *   contentType: 'application/json',
   * };
   * await client.publish('topicA', 'payload', { properties });
   * await client.publish('topicA', 'payload', { qos: Mqtt.QoS.AtLeastOnce, properties });
   * ```
   */
  public publish(
    topic: string,
    payload: string | Uint8Array,
    options?: ClientTypes.PublishOptions,
  ): Promise<ClientTypes.PublishResult> {
    const deferred = createRequestDeferred<ClientTypes.PublishResult>();
    this.sendPublish(topic, payload, options, arguments.length, deferred).catch((err) => deferred.reject(err));
    return deferred.promise;
  }

  /** Sends PUBLISH for publish(). The flow settles `deferred` (right away for QoS 0). `argumentCount` is the number of arguments of the call. */
  private async sendPublish(
    topic: string,
    payload: string | Uint8Array,
    options: ClientTypes.PublishOptions | undefined,
    argumentCount: number,
    deferred: Deferred<ClientTypes.PublishResult>,
  ): Promise<void> {
    // First, also while not connected: the arguments before 0.3.0, e.g. from JavaScript, would send something else.
    validateOptionsArgument('publish', options, argumentCount);
    if (this.#state.kind !== 'online') {
      throw new StateIsNotOnlineError('publish');
    }

    const dup = options?.dup ?? false;
    const qos = options?.qos ?? Mqtt.QoS.AtMostOnce;
    const retain = options?.retain ?? false;
    const properties = options?.properties;
    // Check the topic given by the caller: with a topic alias, the client itself sends an empty Topic Name.
    validatePublish(topic, payload, qos, dup, properties, this.protocolVersion);

    // Copies, taken before the first await: the caller may change or reuse its objects as soon as publish() returns,
    // while the PUBLISH waits for its turn and, for QoS 1 and 2, is kept in the session to be resent after reconnecting.
    // new Uint8Array() makes a plain copy, also of a subclass whose slice() shares the memory, such as Buffer.
    const buffer: Uint8Array = (typeof payload === 'string') ? MqttUtils.stringToBytes(payload) : new Uint8Array(payload);
    const publishProperties = properties && copyMessageProperties(properties);

    const finished = await this.waitForPublishTurn();
    try {
      // The connection may have been closed while waiting.
      if (this.#state.kind !== 'online') {
        throw new StateIsNotOnlineError('publish');
      }
      // Checked here, not before waiting for the turn: the connection may have been closed and opened again meanwhile,
      // and the PUBLISH is sent on the current one.
      validatePublishCapabilities(qos, retain, this.#brokerCapabilities);
      // The PUBLISH is written on this connection or not at all: it may be closed while waiting below, and the client may
      // connect again meanwhile.
      const connectionOpen = this.connectionOpen();

      if (qos !== Mqtt.QoS.AtMostOnce) {
        // Do not send more QoS 1 / QoS 2 PUBLISH packets than the Receive Maximum of the broker allows [MQTT-3.3.4-7]:
        // wait until an acknowledgment ends one. The turn is kept, so the publish() calls after this one wait too, in order.
        await this.#session.waitForSendQuota(connectionOpen);
        // The connection may have been closed while waiting.
        if (!connectionOpen()) {
          throw new StateIsNotOnlineError('publish');
        }
      }

      // Without a topic alias: it is set right before writing.
      let packet: PublishPacket;
      let bytes: Uint8Array | undefined;
      if (qos === Mqtt.QoS.AtMostOnce) {
        packet = { type: 'publish', topic, payload: buffer, dup, retain, qos, properties: publishProperties };
      } else {
        const packetId = await this.#session.acquirePublishPacketId();
        packet = { type: 'publish', topic, payload: buffer, dup, retain, qos, packetId, properties: publishProperties };
        // The session keeps the packet with its Topic Name and without a topic alias, which is valid only on the current
        // connection, to resend it after reconnecting. Encode it in that form before storing it: a packet that cannot be
        // encoded or is too large must not stay there to be resent.
        try {
          bytes = this.encodePacket(packet);
          const storeMaximum = this.#session.maximumStoredPacketSize;
          if (storeMaximum !== undefined && bytes.length > storeMaximum) {
            throw new PacketTooLargeError(`PUBLISH is ${bytes.length} bytes, larger than the ${storeMaximum} bytes the session store can keep`);
          }
          await this.#session.storePublish(packet, deferred);
        } catch (err) {
          // Not stored, so not sent either.
          this.#session.releasePacketId(packetId);
          throw err;
        }
        if (!connectionOpen()) {
          // The connection has been closed while the packet ID was acquired or the packet was stored. The client may be
          // online again on another connection, whose CONNACK is handled after this turn: do not write the packet on it.
          // It is kept in the session as if it had been written before the close: it is resent after reconnecting,
          // or its flow fails with SessionLostError if the broker has not kept the session.
          this.log('the connection was closed while PUBLISH was stored: it is kept in the session to be resent', packet);
          return;
        }
      }

      // No await from here until the packet is written (see encodePublishToWrite()).
      const [sending, sendingBytes] = this.encodePublishToWrite(packet, bytes);
      if (qos === Mqtt.QoS.AtMostOnce) {
        await this.sendPacket(sending, sendingBytes);
        deferred.resolve({ reasonCode: Mqtt.ReasonCode.Success });
        return;
      }
      try {
        await this.sendPacket(sending, sendingBytes);
      } catch (err) {
        if (!(err instanceof ConnectionClosedError)) {
          throw err;
        }
        // The packet could not be written, e.g. because the broker has closed the connection, which the receive side
        // detects. It may or may not have reached the broker, and it is kept in the session: as when the connection is
        // closed while it is stored, it is resent after reconnecting, or its flow fails with SessionLostError if the broker
        // has not kept the session. Rejecting here would make the caller publish it again while it is still resent.
        this.log('PUBLISH could not be written: it is kept in the session to be resent', packet, err);
      }
    } finally {
      finished();
    }
  }

  /**
   * Waits for the turn of a publish() call: until the PUBLISH of every earlier call has been written or has failed.
   * publish() calls are processed one at a time, in the order of the calls. Otherwise a PUBLISH could overtake
   * an earlier one, e.g. a QoS 0 PUBLISH does not wait for the session store as QoS 1 and 2 do.
   * @returns a function to call when the PUBLISH of this call has been written or has failed: the next call starts then.
   */
  private async waitForPublishTurn(): Promise<() => void> {
    const previous = this.#publishQueue;
    const finished = new Deferred<void>();
    this.#publishQueue = finished.promise;
    await previous;
    return () => finished.resolve();
  }

  /**
   * Returns a function that tells whether the connection that is online now is still open. Work that waits on behalf of
   * that connection, e.g. for its send quota, checks it: after a reconnect the client is online again, but on another
   * connection.
   */
  private connectionOpen(): () => boolean {
    const connection = this.#state.kind === 'online' ? this.#state.connection : undefined;
    return () => this.#state.kind === 'online' && this.#state.connection === connection;
  }

  /** Whether `connection` is the connection of the client: false once it has been closed. */
  private isCurrent(connection: Connection): boolean {
    return this.#state.kind !== 'offline' && this.#state.connection === connection;
  }

  /** Whether the connect() of `connection` is still pending: false once it has resolved, or the connection has been closed. */
  private connectPending(connection: Connection): boolean {
    return this.isCurrent(connection) && connection.connect !== undefined;
  }

  /**
   * Sets the topic alias of the connection, if topic aliases are used, and encodes PUBLISH to write it.
   *
   * Call it right before writing, with no await in between. A topic alias is then resolved in the order the packets
   * are written, so it is sent without the Topic Name only after the PUBLISH that registers it (Topic Name and
   * Topic Alias) has been written.
   *
   * A PUBLISH that is too large only because it registers a new alias is sent without the alias,
   * and the alias is released: the broker never receives it.
   * @param packet PUBLISH with its Topic Name and without a topic alias.
   * @param bytes `packet` already encoded, if any.
   * @returns the packet to write and its bytes.
   * @throws {PacketTooLargeError}
   * @throws {MqttPacketSerializeError} if the packet cannot be encoded for another reason.
   */
  private encodePublishToWrite(packet: PublishPacket, bytes?: Uint8Array): [PublishPacket, Uint8Array] {
    const topicAliasManager = this.#topicAliasManagerAboutSend;
    if (topicAliasManager) {
      const [generated, topicAlias] = topicAliasManager.getTopicId(packet.topic);
      const aliased: PublishPacket = {
        ...packet,
        topic: generated ? packet.topic : '',
        properties: { ...packet.properties, topicAlias },
      };
      try {
        return [aliased, this.encodePacket(aliased)];
      } catch (err) {
        if (generated) {
          topicAliasManager.releaseTopic(packet.topic);
        }
        // An alias already registered makes the packet smaller, with an empty Topic Name: it does not fit without the alias either.
        if (!generated || !(err instanceof PacketTooLargeError)) {
          throw err;
        }
        this.log('PUBLISH is too large with a new topic alias, sending it without the alias', err);
      }
    }
    return [packet, bytes ?? this.encodePacket(packet)];
  }

  /**
   * Subscribes to one or more topic filters with one SUBSCRIBE packet, and waits for SUBACK.
   *
   * Each topic filter is a string, or a {@link ClientTypes.Subscription} with its own Subscription Options. `options` holds
   * the Subscription Options of every topic filter: an option that a {@link ClientTypes.Subscription} does not set takes the
   * value of `options`, and then its default (e.g. QoS 0). The SUBSCRIBE properties of `options` are sent once for all the
   * topic filters, so a Subscription Identifier is the same for all of them.
   * With MQTT 3.1.1, only the QoS is sent: No Local, Retain As Published, Retain Handling and the properties are not.
   * A rejection of an ignored promise does not terminate the process; await the promise to handle failures.
   * @param topicFilters a topic filter, or several: each is a string or a {@link ClientTypes.Subscription}.
   * @param options {@link ClientTypes.SubscribeOptions}: the Subscription Options of every topic filter (QoS, and the MQTT 5.0
   * No Local, Retain As Published and Retain Handling), and the MQTT 5.0 SUBSCRIBE properties ({@link MqttProperties.SubscribeProperties}).
   * @returns the reason codes of SUBACK ({@link ClientTypes.SubscribeResult}), one per topic filter in the order of `topicFilters`.
   * @throws {StateIsNotOnlineError} if the client is not connected.
   * @throws {InvalidTopicFilterError} if a topic filter is invalid. Nothing is sent.
   * @throws {InvalidArgumentError} if no topic filter is given, or a QoS, Retain Handling or No Local is invalid, e.g. No Local
   * for a shared subscription, also when it is set in `options` for every topic filter. Also if `options` is not an object, e.g. a
   * QoS, or a third argument is given: the QoS and the properties are in `options` since 0.3.0. Nothing is sent.
   * @throws {InvalidPropertyError} if a property, e.g. the Subscription Identifier, is invalid. Nothing is sent.
   * @throws {WildcardSubscriptionsNotSupportedError} if a topic filter has a wildcard and the broker does not support them. Nothing is sent.
   * @throws {SharedSubscriptionsNotSupportedError} if a topic filter is a shared subscription and the broker does not support them. Nothing is sent.
   * @throws {SubscriptionIdentifiersNotSupportedError} if a Subscription Identifier is set and the broker does not support them. Nothing is sent.
   * @throws {PacketTooLargeError} if SUBSCRIBE is larger than the Maximum Packet Size of the broker or than MQTT allows. Nothing is sent.
   * @throws {PacketIdsExhaustedError} if all the packet IDs are in use by requests that have not completed. Nothing is sent.
   * @throws {ConnectionClosedError} if the connection is closed before SUBACK is received, including when SUBSCRIBE cannot be
   * written. The broker may or may not have processed the request.
   * @example
   * ```ts
   * import { Mqtt, MqttClient } from '@ymjacky/mqtt5';
   *
   * const client = new MqttClient();
   *
   * await client.subscribe('topicA'); // QoS 0
   * await client.subscribe('topicA', { qos: Mqtt.QoS.AtLeastOnce });
   * await client.subscribe(['topicA', 'topicB'], { qos: Mqtt.QoS.AtLeastOnce });
   *
   * // MQTT 5.0 Subscription Options, and a Subscription Identifier
   * await client.subscribe('topicA', {
   *   qos: Mqtt.QoS.AtLeastOnce,
   *   noLocal: true,
   *   retainHandling: Mqtt.RetainHandling.DoNotSend,
   *   properties: { subscriptionIdentifier: 1 },
   * });
   *
   * // A topic filter with its own options: topicB is QoS 2 with No Local, topicA and topicC are QoS 1.
   * await client.subscribe(
   *   ['topicA', { topicFilter: 'topicB', qos: Mqtt.QoS.ExactlyOnce, noLocal: true }, 'topicC'],
   *   { qos: Mqtt.QoS.AtLeastOnce },
   * );
   * ```
   */
  public subscribe(
    topicFilters: string | ClientTypes.Subscription | (string | ClientTypes.Subscription)[],
    options?: ClientTypes.SubscribeOptions,
  ): Promise<ClientTypes.SubscribeResult> {
    const deferred = createRequestDeferred<ClientTypes.SubscribeResult>();
    this.sendSubscribe(topicFilters, options, arguments.length, deferred).catch((err) => deferred.reject(err));
    return deferred.promise;
  }

  /** Sends SUBSCRIBE for subscribe(). SUBACK settles `deferred`. `argumentCount` is the number of arguments of the call. */
  private async sendSubscribe(
    topicFilters: string | ClientTypes.Subscription | (string | ClientTypes.Subscription)[],
    options: ClientTypes.SubscribeOptions | undefined,
    argumentCount: number,
    deferred: Deferred<ClientTypes.SubscribeResult>,
  ): Promise<void> {
    // First, also while not connected: the arguments before 0.3.0, e.g. from JavaScript, would send something else.
    validateOptionsArgument('subscribe', options, argumentCount);
    if (this.#state.kind !== 'online') {
      throw new StateIsNotOnlineError('subscribe');
    }

    const properties = options?.properties;
    // Each option of a topic filter: its own value, then that of `options`, then the default.
    const subs: SubscribePacket['subscriptions'] = (Array.isArray(topicFilters) ? topicFilters : [topicFilters]).map((sub) => {
      const own: ClientTypes.Subscription = (typeof sub === 'object') ? sub : { topicFilter: sub };
      return {
        topicFilter: own.topicFilter,
        qos: own.qos ?? options?.qos ?? Mqtt.QoS.AtMostOnce,
        retainHandling: own.retainHandling ?? options?.retainHandling,
        retainAsPublished: own.retainAsPublished ?? options?.retainAsPublished,
        noLocal: own.noLocal ?? options?.noLocal,
      };
    });
    validateSubscribe(subs, properties, this.protocolVersion);
    validateSubscribeCapabilities(subs, properties, this.#brokerCapabilities);

    const packet: SubscribePacket = {
      type: 'subscribe',
      packetId: await this.#session.acquirePacketId(),
      subscriptions: subs,
      properties: properties,
    };
    await this.#session.storeSubscribe(packet, deferred);
    try {
      await this.sendPacket(packet);
    } catch (err) {
      this.#session.discardSubscribeRequest(packet.packetId);
      throw err;
    }
  }

  /**
   * Unsubscribes from one or more topic filters with one UNSUBSCRIBE packet, and waits for UNSUBACK.
   * With MQTT 3.1.1, the properties are not sent.
   * A rejection of an ignored promise does not terminate the process; await the promise to handle failures.
   * @param topicFilters a topic filter, or several.
   * @param options {@link ClientTypes.UnsubscribeOptions}: the MQTT 5.0 UNSUBSCRIBE properties ({@link MqttProperties.UnsubscribeProperties}).
   * @returns the reason codes of UNSUBACK ({@link ClientTypes.UnsubscribeResult}).
   * @throws {StateIsNotOnlineError} if the client is not connected.
   * @throws {InvalidTopicFilterError} if a topic filter is invalid. Nothing is sent.
   * @throws {InvalidArgumentError} if no topic filter is given. Also if `options` is not an object, has `userProperties`, or a third argument
   * is given: the properties are `options.properties` since 0.3.0. Nothing is sent.
   * @throws {InvalidPropertyError} if a property is invalid. Nothing is sent.
   * @throws {PacketTooLargeError} if UNSUBSCRIBE is larger than the Maximum Packet Size of the broker or than MQTT allows. Nothing is sent.
   * @throws {PacketIdsExhaustedError} if all the packet IDs are in use by requests that have not completed. Nothing is sent.
   * @throws {ConnectionClosedError} if the connection is closed before UNSUBACK is received, including when UNSUBSCRIBE cannot be
   * written. The broker may or may not have processed the request.
   * @example
   * ```ts
   * import { MqttClient } from '@ymjacky/mqtt5';
   *
   * const client = new MqttClient();
   *
   * await client.unsubscribe('topicA');
   * await client.unsubscribe(['topicA', 'topicB', 'topicC']);
   *
   * // MQTT 5.0 properties
   * await client.unsubscribe('topicA', {
   *   properties: {
   *     userProperties: [
   *       { key: 'userProp1', val: 'userData1' },
   *       { key: 'userProp2', val: 'userData2' },
   *     ],
   *   },
   * });
   * ```
   */
  public unsubscribe(
    topicFilters: string | string[],
    options?: ClientTypes.UnsubscribeOptions,
  ): Promise<ClientTypes.UnsubscribeResult> {
    const deferred = createRequestDeferred<ClientTypes.UnsubscribeResult>();
    this.sendUnsubscribe(topicFilters, options, arguments.length, deferred).catch((err) => deferred.reject(err));
    return deferred.promise;
  }

  /** Sends UNSUBSCRIBE for unsubscribe(). UNSUBACK settles `deferred`. `argumentCount` is the number of arguments of the call. */
  private async sendUnsubscribe(
    topicFilters: string | string[],
    options: ClientTypes.UnsubscribeOptions | undefined,
    argumentCount: number,
    deferred: Deferred<ClientTypes.UnsubscribeResult>,
  ): Promise<void> {
    // First, also while not connected: the arguments before 0.3.0, e.g. from JavaScript, would send something else.
    validateOptionsArgument('unsubscribe', options, argumentCount);
    if (this.#state.kind !== 'online') {
      throw new StateIsNotOnlineError('unsubscribe');
    }

    const properties = options?.properties;
    const unsubs = Array.isArray(topicFilters) ? topicFilters : [topicFilters];
    validateUnsubscribe(unsubs, properties, this.protocolVersion);

    const packet: UnsubscribePacket = {
      type: 'unsubscribe',
      packetId: await this.#session.acquirePacketId(),
      topicFilters: unsubs,
      properties,
    };

    await this.#session.storeUnsubscribe(packet, deferred);
    try {
      await this.sendPacket(packet);
    } catch (err) {
      this.#session.discardSubscribeRequest(packet.packetId);
      throw err;
    }
  }

  /**
   * Disconnects from the broker.
   *
   * Normally sends DISCONNECT and waits for the connection to close (closes it after `disconnectTimeoutMS`).
   * DISCONNECT is sent after the PUBLISH packets of the publish() calls made before, so they are not lost;
   * their QoS 1 and 2 flows may not complete before the connection closes. If the connection is closed while DISCONNECT waits
   * for them, nothing is sent, also when the client has connected again meanwhile: the new connection stays open.
   * Nothing is sent after DISCONNECT: until the connection is closed, publish(), subscribe() and unsubscribe() reject with
   * `StateIsNotOnlineError` as when the client is not connected, and received messages are not acknowledged
   * (the broker sends QoS 1 and 2 messages again after reconnecting, if it keeps the session).
   * The broker discards the will message on DISCONNECT with the Reason Code 0x00 (Normal disconnection, the default); with
   * `reasonCode: Mqtt.ReasonCode.DisconnectWithWillMessage` (MQTT 5.0), it publishes the will message.
   * With `force`, closes the connection without sending DISCONNECT, so the broker publishes the will message;
   * `reasonCode` and `properties` are not sent then.
   * Resolves immediately if the client is not connected.
   * While connect() is in progress, waits for it and then disconnects; if connect() fails, resolves, as the client is
   * offline then. With `force`, gives up connect() at once instead: connect() rejects with `ConnectionClosedError`.
   * If a disconnect is already in progress, waits for the same close without sending DISCONNECT again;
   * with `force`, closes the connection now instead of waiting for the broker. `reasonCode` and `properties` of this call are ignored.
   * The Reason String and User Properties are left out if they make DISCONNECT larger than the Maximum Packet Size of the broker.
   * If a property is invalid, or DISCONNECT cannot be encoded, the promise rejects, nothing is sent and the connection stays open.
   *
   * @param options {@link ClientTypes.DisconnectOptions}: `force`, and the MQTT 5.0 Reason Code and DISCONNECT properties
   * ({@link MqttProperties.DisconnectProperties}). With MQTT 3.1.1, the Reason Code and the properties are not sent.
   * @throws {InvalidArgumentError} if `options` is not an object, e.g. `true`, or a second argument is given: the options are an
   * object since 0.3.0, e.g. `{ force: true }`. Nothing is sent, also while not connected.
   * @throws {InvalidPropertyError} if a property is invalid, e.g. a Session Expiry Interval other than 0 when that of CONNECT
   * was 0 or absent: the broker would not treat DISCONNECT as valid, and would publish the will message. Nothing is sent.
   * @throws {MqttPacketSerializeError} if DISCONNECT cannot be encoded, e.g. `reasonCode` is not a Reason Code of DISCONNECT
   * (MQTT 5.0 3.14.2.1). Nothing is sent.
   * @example
   * normal disconnection
   * ```ts
   * import { MqttClient } from '@ymjacky/mqtt5';
   *
   * const client = new MqttClient();
   *
   * await client.disconnect();
   * ```
   *
   * using disconnect properties.
   * ```ts
   * import { MqttClient, MqttProperties } from '@ymjacky/mqtt5';
   *
   * const client = new MqttClient();
   * // The Session Expiry Interval can be changed in DISCONNECT because CONNECT has one other than 0.
   * await client.connect({ properties: { sessionExpiryInterval: 3600 } });
   *
   * const properties: MqttProperties.DisconnectProperties = {
   *   reasonString: 'trouble',
   *   sessionExpiryInterval: 300,
   * };
   * await client.disconnect({ properties });
   * ```
   *
   * disconnecting normally, and having the broker publish the will message (MQTT 5.0)
   * ```ts
   * import { Mqtt, MqttClient } from '@ymjacky/mqtt5';
   *
   * const client = new MqttClient();
   *
   * await client.disconnect({ reasonCode: Mqtt.ReasonCode.DisconnectWithWillMessage });
   * ```
   *
   * force disconnect
   * ```ts
   * import { MqttClient } from '@ymjacky/mqtt5';
   *
   * const client = new MqttClient();
   *
   * await client.disconnect({ force: true });
   * ```
   */
  public async disconnect(options?: ClientTypes.DisconnectOptions): Promise<void> {
    // First, also while not connected: the arguments before 0.3.0, e.g. from JavaScript, would send something else.
    validateOptionsArgument('disconnect', options, arguments.length);
    const force = options?.force ?? false;
    const reasonCode = options?.reasonCode;
    const properties = options?.properties;
    const state = this.#state;
    if (state.kind === 'offline') {
      return;
    }
    const { connection } = state;
    // A disconnect is already in progress: wait for the same close instead of sending DISCONNECT again.
    if (connection.disconnect) {
      const inProgress = connection.disconnect;
      if (force && state.kind === 'connecting') {
        // Do not wait for the connect() in progress.
        state.abort(new ConnectionClosedError());
      } else if (force) {
        // Do not wait for the broker or disconnectTimeoutMS to close the connection.
        await this.close();
      }
      return inProgress.promise;
    }

    const deferred = new Deferred<void>();
    connection.disconnect = deferred;

    if (state.kind === 'connecting') {
      if (force) {
        // Give up the connect() in progress: it rejects with ConnectionClosedError, and detectClosed() resolves this call.
        this.log('A disconnect request was accepted while connecting: giving up connect()');
        state.abort(new ConnectionClosedError());
        return deferred.promise;
      }
      this.log('A disconnect request was accepted while connecting: waiting for connect()');
      try {
        await connection.connect?.promise;
      } catch {
        // connect() failed: there is no connection to close, and the client is offline, which is what was asked for.
        // The error is reported by connect().
      }
      if (!this.isCurrent(connection)) {
        // The connection has been closed, which resolved this call.
        return deferred.promise;
      }
    }

    try {
      if (force) {
        await this.doDisconnect(true);
      } else {
        // Checked before waiting for the publish() calls made before: if a property is invalid, nothing is sent and the
        // connection stays open. The rules depend on the CONNECT of the connection, which is known now.
        validateDisconnect(properties, this.#connectProperties, this.protocolVersion);
        // Nothing may be sent after DISCONNECT [MQTT-3.14.4-1]. Take a turn in the publish queue: the messages of the
        // publish() calls made before are sent first, and the calls made after wait until DISCONNECT is sent, and reject.
        const publishTurnFinished = await this.waitForPublishTurn();
        try {
          // The connection may have been closed while waiting, which resolved this call. Leave alone the connection that
          // the client may have opened since then.
          if (this.isCurrent(connection)) {
            await this.doDisconnect(false, reasonCode, properties);
          }
        } finally {
          publishTurnFinished();
        }
      }
    } catch (err) {
      // DISCONNECT was not sent (e.g. a property cannot be encoded), so the connection may stay open.
      // Do not leave this and later calls waiting for a close that may not come.
      if (connection.disconnect === deferred) {
        connection.disconnect = undefined;
      }
      deferred.resolve();
      throw err;
    }

    return deferred.promise;
  }

  /**
   * Closes the connection when `force` is true, otherwise sends DISCONNECT and waits for the broker to close it.
   * From DISCONNECT on, the client is `disconnecting`: it sends nothing more, and publish(), subscribe() and unsubscribe() reject.
   * @throws if DISCONNECT cannot be encoded. Nothing is sent then, and the client stays online.
   * @ignore
   */
  protected async doDisconnect(
    force: boolean = false,
    reasonCode?: Mqtt.ReasonCode,
    properties?: MqttProperties.Properties,
  ): Promise<void> {
    const state = this.#state;
    if (force) {
      if (state.kind === 'online' || state.kind === 'disconnecting') {
        await this.close();
      }
      return;
    }
    if (state.kind !== 'online') {
      // Not connected, or DISCONNECT has been sent already.
      return;
    }

    const disconnectPacket: DisconnectPacket = {
      type: 'disconnect',
      ...(reasonCode !== undefined && { reasonCode }),
      ...(properties && { properties }),
    };
    const bytes = this.encodePacket(disconnectPacket);

    this.#state = { kind: 'disconnecting', connection: state.connection };
    this.#timers.keepAlive.stop();
    this.#timers.pingresp.stop();
    // Started before writing: the connection is closed in time also when the write does not complete.
    this.startDisconnectTimer();
    try {
      await this.sendPacket(disconnectPacket, bytes);
    } catch (err) {
      // The connection does not work any more: close it instead of waiting for the broker to do it.
      this.log('DISCONNECT could not be written, closing the connection', err);
      await this.close();
    }
  }

  /**
   * Sends AUTH (MQTT 5.0 enhanced authentication). Receive AUTH from the broker with the `auth` event.
   * The returned promise resolves when AUTH is sent.
   * A rejection of an ignored promise does not terminate the process; await the promise to handle failures.
   * @param reasonCode a {@link Mqtt.ReasonCode}, e.g. `Mqtt.ReasonCode.ContinueAuthentication` or `Mqtt.ReasonCode.ReAuthenticate`.
   * @param properties AUTH properties ({@link MqttProperties.AuthProperties}), such as `authenticationMethod` and `authenticationData`.
   * They must include `authenticationMethod`: every AUTH carries the Authentication Method (MQTT 5.0 3.15.2.2.2).
   * The Reason String and User Properties are left out if they make AUTH larger than the Maximum Packet Size of the broker.
   * @throws {UnsupportedByProtocolVersionError} if the client uses MQTT 3.1.1, which has no AUTH. Nothing is sent.
   * @throws {InvalidArgumentError} if `reasonCode` is not one that AUTH can carry: 0x00 (Success), 0x18 (Continue
   * authentication) or 0x19 (Re-authenticate). Nothing is sent.
   * @throws {InvalidPropertyError} if a property is invalid, e.g. a string with U+0000 or an `authenticationData` that is not a
   * Uint8Array. Nothing is sent.
   * @throws {SendPacketError} if the client is not connected.
   * @throws {ConnectionClosedError} if AUTH cannot be written, e.g. because the broker has closed the connection. `cause` is the
   * error of the transport, e.g. `Deno.errors.BrokenPipe`.
   * @throws {PacketTooLargeError} if AUTH is larger than the Maximum Packet Size of the broker even without the Reason String
   * and User Properties. Nothing is sent.
   * @throws {MqttPacketSerializeError} if `properties` has no `authenticationMethod` (its `cause` is
   * `MqttPacketsError.MissingPropertyError`). Nothing is sent.
   */
  public auth(
    reasonCode?: Mqtt.ReasonCode,
    properties?: MqttProperties.AuthProperties,
  ): Promise<void> {
    const deferred = createRequestDeferred<void>();
    if (this.protocolVersion === Mqtt.ProtocolVersion.MqttV3_1_1) {
      // Packet type 15 is Reserved in MQTT 3.1.1 (2.2.1): the broker would close the connection on it [MQTT-4.8.0-1].
      deferred.reject(new UnsupportedByProtocolVersionError('auth() needs MQTT 5.0: MQTT 3.1.1 has no AUTH'));
      return deferred.promise;
    }
    try {
      validateAuth(reasonCode, properties);
    } catch (err) {
      // InvalidArgumentError, InvalidPropertyError
      deferred.reject(err as Error);
      return deferred.promise;
    }
    const packet: AuthPacket = {
      type: 'auth',
      reasonCode,
      properties,
    };
    this.sendPacket(packet).then(() => deferred.resolve(), (err) => deferred.reject(err));
    return deferred.promise;
  }

  /**
   * Writes bytes to the connection that is open, and settles when they have been written.
   * @throws {SendPacketError} if no connection has been opened.
   * @ignore
   */
  protected abstract write(bytes: Uint8Array): Promise<void>;

  /**
   * Closes the transport connection.
   * @ignore
   */
  protected abstract close(): Promise<void>;

  /**
   * Handles a malformed packet per protocol version: closes the connection (MQTT 3.1.1)
   * or sends DISCONNECT with the MalformedPacket reason code (MQTT 5.0).
   * @ignore
   */
  protected async handleMalformedPacket(error: Error): Promise<void> {
    try {
      this.log('handling malformed packet', error);
      // Note: We don't send PUBACK/PUBREC/AUTH responses for malformed packets
      // because we cannot trust the packet type or content in malformed data
      await this.disconnectWithError(Mqtt.ReasonCode.MalformedPacket);
    } catch (handlingError) {
      // If we can't even send error responses, just log and close
      this.log('Error while handling malformed packet:', handlingError);
    }
  }

  /**
   * Handles a packet that can be read but is a Protocol Error, e.g. a property that is included more than once:
   * sends DISCONNECT with the ProtocolError reason code (MQTT 5.0 4.13), or closes the connection (MQTT 3.1.1).
   */
  private async handleProtocolViolation(error: Error): Promise<void> {
    try {
      this.log('handling a packet that is a protocol error', error);
      await this.disconnectWithError(Mqtt.ReasonCode.ProtocolError);
    } catch (handlingError) {
      this.log('Error while handling a packet that is a protocol error:', handlingError);
    }
  }

  /**
   * Handles a packet larger than the Maximum Packet Size sent in CONNECT, which the broker must not send [MQTT-3.1.2-24]:
   * sends DISCONNECT with the PacketTooLarge reason code (MQTT 5.0 3.1.2.11.4). The packet is not received.
   */
  private async handlePacketTooLarge(error: Error): Promise<void> {
    try {
      this.log('handling a packet larger than the Maximum Packet Size', error);
      await this.disconnectWithError(Mqtt.ReasonCode.PacketTooLarge);
    } catch (handlingError) {
      this.log('Error while handling a packet larger than the Maximum Packet Size:', handlingError);
    }
  }

  /**
   * Ends the connection because of an error: sends DISCONNECT with `reasonCode` (MQTT 5.0),
   * or closes the connection (MQTT 3.1.1). The broker publishes the Will Message.
   * Before CONNACK, the connection is closed without DISCONNECT with either version, and connect() rejects with
   * InvalidPacketBeforeConnackError when the client is offline again (detectClosed()).
   */
  private async disconnectWithError(reasonCode: Mqtt.ReasonCode): Promise<void> {
    const state = this.#state;
    if (state.kind === 'connecting') {
      this.log(`Closing connection before CONNACK because of an error, reason code ${reasonCode}`);
      // Keep the reason of a connect timeout, which may have closed the connection already.
      state.connection.connectFailure ??= new InvalidPacketBeforeConnackError(reasonCode);
      await this.close();
      return;
    }
    if (this.protocolVersion === Mqtt.ProtocolVersion.MqttV3_1_1) {
      // MQTT v3.1.1: DISCONNECT has no reason code and unconditionally signals a
      // clean disconnect, which also causes the broker to discard the Will message.
      // Since this is an abnormal condition, close the connection directly instead of
      // sending a misleading DISCONNECT.
      this.log('Closing connection (v3.1.1) because of an error');
      await this.close();
    } else {
      this.log(`Sending DISCONNECT (v5.0) with reason code ${reasonCode}`);
      await this.doDisconnect(false, reasonCode);
    }
  }

  /**
   * Decode the bytes of a single complete MQTT packet and dispatch it.
   * Called by subclasses once a packet has been framed off the transport.
   *
   * Decoding and dispatching are done before the method returns, so packets are processed in the order this method is
   * called, also when the caller does not wait for the returned promise. A malformed packet, or one that is a Protocol
   * Error, is handled per protocol version, and the returned promise resolves when that handling completes. It rejects
   * with any other error.
   * @ignore
   */
  protected async handleReceivedBytes(receiveBytes: Uint8Array): Promise<void> {
    this.log('receive bytes', receiveBytes);

    let packet: AnyPacket;
    try {
      packet = MqttPackets.decode(receiveBytes, this.protocolVersion);
    } catch (decodeError) {
      if (!(decodeError instanceof MqttPackets.MqttPacketsError.MqttPacketParseError)) {
        // Not caused by malformed data from the peer; treat as a fatal/unexpected error.
        throw decodeError;
      }

      if (decodeError.cause instanceof MqttUtils.MqttUtilsError.ProtocolViolationError) {
        this.log(`Packet that is a protocol error received: ${decodeError.cause.message}`);
        this.log(`Raw bytes (first 20): ${receiveBytes.slice(0, 20)}`);
        await this.handleProtocolViolation(decodeError);
        return;
      }

      this.log(`Malformed packet received: ${decodeError.message}`);
      this.log(`Raw bytes (first 20): ${receiveBytes.slice(0, 20)}`);

      // Send appropriate response based on protocol version
      await this.handleMalformedPacket(decodeError);
      return;
    }

    this.log('receive packet', packet);
    this.packetReceived(packet);
  }

  /**
   * Creates the buffer that splits the bytes received on a new connection into packets. With MQTT 5.0, a packet larger than
   * the Maximum Packet Size sent in CONNECT is not received: the buffer throws, and handleFramingError() ends the connection.
   * Called by subclasses when they open a connection, after CONNECT has been encoded.
   * @ignore
   */
  protected createFrameBuffer(): MqttStream.MqttFrameBuffer {
    // MQTT 3.1.1 CONNECT has no properties: the broker does not know of a limit.
    const maximumPacketSize = this.protocolVersion > Mqtt.ProtocolVersion.MqttV3_1_1 ? this.#connectProperties?.maximumPacketSize : undefined;
    return new MqttStream.MqttFrameBuffer(maximumPacketSize);
  }

  /**
   * Handle an error raised while framing packets off the transport.
   *
   * A MalformedPacketError means the byte stream framing is desynchronized
   * (e.g. an invalid Remaining Length), and a PacketTooLargeToReceiveError that
   * the next packet is larger than the Maximum Packet Size of CONNECT. Both are
   * handled per protocol version and the returned promise resolves when that
   * handling completes. Subclasses must stop interpreting further bytes on the
   * connection afterwards. The returned promise rejects with any other error,
   * which is not caused by data from the peer.
   * @ignore
   */
  protected async handleFramingError(streamError: unknown): Promise<void> {
    if (streamError instanceof MqttStream.PacketTooLargeToReceiveError) {
      this.log(`Packet too large received (framing error): ${streamError.message}`);
      await this.handlePacketTooLarge(streamError);
      return;
    }
    if (!(streamError instanceof MalformedPacketError)) {
      throw streamError;
    }

    this.log(`Malformed packet received (framing error): ${streamError.message}`);
    await this.handleMalformedPacket(streamError);
  }

  /**
   * Called by subclasses when the connection is closed: stops the timers and emits the `closed` event.
   * @ignore
   */
  protected detectClosed(): void {
    this.log('connection closed.');
    // A connect() that has not settled yet ends with this connection. Taken before the `closed` event is emitted:
    // a listener may call connect() again, which makes a new connection.
    const state = this.#state;
    const connection = state.kind === 'offline' ? undefined : state.connection;
    const refusedConnack = state.kind === 'connecting' ? state.refusedConnack : undefined;
    this.#state = { kind: 'offline' };
    this.#timers.connect.stop();
    this.#timers.disconnect.stop();
    this.#timers.keepAlive.stop();
    this.#timers.pingresp.stop();

    // SUBACK and UNSUBACK will not arrive: SUBSCRIBE and UNSUBSCRIBE are not resent after reconnecting.
    this.#session.abortSubscribeRequests();
    // A publish() or the resending waiting for the send quota stops waiting: the connection is closed.
    this.#session.wakeSendQuotaWaiters();

    connection?.disconnect?.resolve();
    connection?.closed.resolve();

    this.eventTarget.dispatchEvent(
      createCustomEvent('closed', {}),
    );

    // Settled after the client is offline, so that connect() can be called again right away.
    if (refusedConnack) {
      connection?.connect?.resolve(refusedConnack);
    } else {
      connection?.connect?.reject(connection.connectFailure ?? new ConnectionClosedError());
    }
  }

  /**
   * Dispatch a received packet to its handler.
   *
   * Handlers run one at a time in the order packets were received, so a
   * handler awaiting e.g. a store never lets a later packet overtake it. A
   * failure inside a handler is logged instead of becoming an unhandled
   * rejection. A packet that a broker must not send, or must not send
   * before CONNACK, is a protocol error, which ends the connection.
   * @ignore
   */
  protected packetReceived(packet: AnyPacket): void {
    let handle: () => void | Promise<void>;
    switch (packet.type) {
      case 'connack':
        handle = () => this.handleConnack(packet);
        break;
      case 'publish':
        handle = () => this.handlePublish(packet);
        break;
      case 'puback':
        handle = () => this.handlePuback(packet);
        break;
      case 'pubrec':
        handle = () => this.handlePubrec(packet);
        break;
      case 'pubrel':
        handle = () => this.handlePubrel(packet);
        break;
      case 'pubcomp':
        handle = () => this.handlePubcomp(packet);
        break;
      case 'suback':
        handle = () => this.handleSuback(packet);
        break;
      case 'unsuback':
        handle = () => this.handleUnsuback(packet);
        break;
      case 'pingresp':
        handle = () => this.handlePingresp(packet);
        break;
      case 'disconnect':
        handle = () => this.handleDisconnect(packet);
        break;
      case 'auth':
        handle = () => this.handleAuth(packet);
        break;
      default:
        // CONNECT, SUBSCRIBE, UNSUBSCRIBE and PINGREQ are sent by a client only.
        handle = () => this.handleUnexpectedPacket(packet);
        break;
    }

    this.#packetHandling = this.#packetHandling
      // Checked when the packet is handled, not when it is received: by then, a CONNACK received just before it has been
      // handled, and the client is online.
      .then(() => this.mustNotBeSentBeforeConnack(packet) ? this.handlePacketBeforeConnack(packet) : handle())
      .catch((err) => {
        this.log(`Error while handling ${packet.type} packet:`, err);
      });
  }

  /**
   * Handles CONNACK: updates the session and settings from the broker, resends unacknowledged packets
   * and resolves `connect()`.
   */
  private async handleConnack(packet: ConnackPacket): Promise<void> {
    const state = this.#state;
    if (state.kind !== 'connecting' || state.connection.connectFailure || !state.connection.connect) {
      // No connect() is waiting for it, e.g. it has timed out and the connection is being closed.
      this.log('CONNACK is ignored: connect() is not waiting for it', packet);
      return;
    }
    const { connection } = state;
    const pendingConnect = state.connection.connect;
    this.#timers.connect.stop();

    const accepted = this.protocolVersion > Mqtt.ProtocolVersion.MqttV3_1_1
      ? packet.reasonCode === Mqtt.ReasonCode.Success
      : packet.returnCode === Mqtt.V3_1_1_ConnectReturnCode.ConnectionAccepted;
    if (!accepted) {
      this.log(`connection refused by the broker. reasonCode:${packet.reasonCode} returnCode:${packet.returnCode}`);
      // The client does not become online, and does not wait for the broker to close the connection.
      // connect() resolves with this CONNACK when the connection is closed (detectClosed()): the client is offline then,
      // so connect() can be called again right away.
      state.refusedConnack = packet;
      this.eventTarget.dispatchEvent(
        createCustomEvent('connack', { detail: packet }),
      );
      await this.close();
      return;
    }

    this.#state = { kind: 'online', connection };
    // What the broker accepts is set together with the state, with no await in between: publish(), subscribe() and
    // unsubscribe() can be called from now on, and check it. A property that is absent means that it is supported;
    // MQTT 3.1.1 has none of these properties.
    this.#brokerCapabilities = brokerCapabilitiesOf(packet.properties);
    this.#maximumPacketSizeAboutSend = packet.properties?.maximumPacketSize;
    // publish() can be called from now on. Take a turn in the publish queue before any await: the calls wait until
    // the session and the settings of the connection are updated and the packets kept in the session are resent.
    // Otherwise a new PUBLISH could be written before the resent ones, or get the packet ID of a stored packet
    // that is not registered yet, when the store has packets of a previous process.
    const publishTurn = this.waitForPublishTurn();
    // False once the connection has been closed, which settles connect(): then nothing is done for this CONNACK any more,
    // as connect() may have been called again.
    const connectPending = () => this.connectPending(connection);

    let resendTargets: ResendTarget[] | undefined;
    const publishTurnFinished = await publishTurn;
    try {
      resendTargets = await this.startSession(packet, connectPending);
    } catch (err) {
      if (connectPending()) {
        // The session cannot be used as it is, e.g. the store could not be cleared or read: do not go on with this connection.
        // connect() rejects with the error when the connection is closed (detectClosed()).
        this.log('cannot update the session on CONNACK, ending the connection', err);
        connection.connectFailure = err instanceof Error ? err : new Error(String(err));
        await this.disconnectWithError(Mqtt.ReasonCode.UnspecifiedError);
      } else {
        this.log('error after the connection of the CONNACK was closed:', err);
      }
    } finally {
      // On success, the turn is kept for the resending below.
      if (!resendTargets) {
        publishTurnFinished();
      }
    }
    if (!resendTargets) {
      return;
    }
    // Taken before connect() resolves and the `connack` event is emitted: the resending belongs to this connection only.
    const connectionOpen = this.connectionOpen();

    connection.connect = undefined;
    pendingConnect.resolve(packet);

    this.eventTarget.dispatchEvent(
      createCustomEvent('connack', { detail: packet }),
    );

    this.startKeepAliveTimer();

    // The packets kept in the session are resent after connect() has resolved, not before: a PUBLISH may have to wait for
    // the send quota, which only the acknowledgments handled after this CONNACK give back. The turn is kept until they have
    // been sent, so the publish() calls made meanwhile are sent after them.
    this.resendInOrder(resendTargets, connectionOpen)
      .catch((err) => this.log('error while resending the packets kept in the session:', err))
      .finally(publishTurnFinished);
  }

  /**
   * Updates the session and the settings of the connection from a CONNACK that accepts the connection,
   * and reads the packets kept in the session to resend.
   * @param connectPending whether connect() is still waiting: false once the connection has been closed.
   * @returns the packets to resend, in the order they were stored; undefined if the connection was closed meanwhile.
   */
  private async startSession(packet: ConnackPacket, connectPending: () => boolean): Promise<ResendTarget[] | undefined> {
    if (!connectPending()) {
      return undefined;
    }
    // A new connection starts with the whole send quota of the Receive Maximum of the broker (65,535 if absent). Reset here,
    // with the turn of the publish queue: no publish() of the previous connection is sending any more.
    this.#session.resetSendQuota(packet.properties?.receiveMaximum);
    // server generates clientId
    if (packet.properties?.assignedClientIdentifier) {
      this.#clientId = packet.properties.assignedClientIdentifier;
    }
    if (!packet.sessionPresent) {
      await this.#session.clearAllStores(this.#clientId);
      if (!connectPending()) {
        return undefined;
      }
    }

    // The Server Keep Alive replaces the Keep Alive sent in CONNECT for this connection, even when it is higher or 0.
    this.#currentKeepAlive = packet.properties?.serverKeepAlive ?? this.#keepAlive;

    // Topic aliases are valid per connection, and an absent Topic Alias Maximum means 0 (no aliases allowed).
    const topicAliasMaximum = Math.min(this.#outgoingTopicAliasMaximum ?? 0, packet.properties?.topicAliasMaximum ?? 0);
    this.#topicAliasManagerAboutSend = topicAliasMaximum > 0 ? new TopicAliasManager(topicAliasMaximum) : undefined;

    return this.readResendTargets(connectPending);
  }

  /**
   * Reads the PUBLISH and PUBREL packets kept in the session, to resend them on the connection that has just been
   * established, and encodes them. Done before connect() resolves, so that connect() rejects when the store cannot be read.
   * A packet that cannot be sent on this connection, e.g. larger than the Maximum Packet Size of the broker,
   * is removed from the session, and its publish() rejects with the error.
   * @param connectPending whether the connection is still the one to resend on: false once it has been closed.
   * @returns the packets to resend and their bytes, in the order they were stored; undefined if the connection was closed meanwhile.
   */
  private async readResendTargets(connectPending: () => boolean): Promise<ResendTarget[] | undefined> {
    const targets: ResendTarget[] = [];
    const unsendable: { packetId: number; err: Error }[] = [];
    for await (const packet of this.#session.resendTargets()) {
      if (!connectPending()) {
        return undefined;
      }
      try {
        targets.push({ packet, bytes: this.encodePacket(packet) });
      } catch (err) {
        this.log(`can't resend ${packet.type} packet, removing it from the session`, packet, err);
        unsendable.push({ packetId: packet.packetId, err: err as Error });
      }
    }
    if (!connectPending()) {
      return undefined;
    }
    // Removed after the iteration: an OutgoingStore does not have to support removing packets while iterating.
    for (const { packetId, err } of unsendable) {
      await this.#session.discardPublishFlow(packetId, err);
    }
    return connectPending() ? targets : undefined;
  }

  /**
   * Resends the packets kept in the session, in the order they were stored [MQTT-4.6.0-1], after connect() has resolved.
   * A PUBLISH waits for the send quota of the Receive Maximum of the broker, as publish() does [MQTT-3.3.4-7]: the
   * acknowledgments of the packets resent before it give it back. A PUBREL is not limited, but its flow uses the quota
   * until PUBCOMP.
   * Stops when the connection is closed: the packets that are left stay in the session, to be resent after reconnecting.
   * @param connectionOpen whether the connection to resend on is still open.
   */
  private async resendInOrder(targets: ResendTarget[], connectionOpen: () => boolean): Promise<void> {
    for (const { packet, bytes } of targets) {
      if (packet.type === 'publish') {
        await this.#session.waitForSendQuota(connectionOpen);
      }
      if (!connectionOpen()) {
        return;
      }
      // False if the flow has ended meanwhile: then the packet is not resent.
      if (this.#session.useSendQuota(packet.packetId)) {
        this.sendPacketInBackground(packet, bytes);
      }
    }
  }

  /**
   * Handles PUBLISH: resolves the topic alias, sends PUBACK / PUBREC per QoS and emits the `publish` event.
   * A PUBLISH whose Topic Name cannot be known, e.g. with an invalid Topic Alias, ends the connection, and is not handled
   * otherwise: no PUBACK / PUBREC and no `publish` event.
   */
  private async handlePublish(packet: PublishPacket): Promise<void> {
    const topicNameError = this.resolveTopicName(packet);
    if (topicNameError !== undefined) {
      this.log(`PUBLISH whose Topic Name cannot be known received, ending the connection (reason code ${topicNameError})`, packet);
      await this.disconnectWithError(topicNameError);
      return;
    }

    if (packet.qos === Mqtt.QoS.AtMostOnce) {
      this.eventTarget.dispatchEvent(
        createCustomEvent('publish', { detail: packet }),
      );
    } else if (packet.qos === Mqtt.QoS.AtLeastOnce) {
      this.sendPacketInBackground(
        {
          type: 'puback',
          packetId: packet.packetId,
        },
      );

      this.eventTarget.dispatchEvent(
        createCustomEvent('publish', { detail: packet }),
      );
    } else if (packet.qos === Mqtt.QoS.ExactlyOnce) {
      // A PUBLISH with DUP whose packet ID is stored is a message that has been emitted already: the broker sends it
      // again when it has not received PUBREC, e.g. the connection was closed. It is answered again, and not emitted again.
      const emitMessage = !packet.dup ||
        !(await this.#incomingStore.has(packet.packetId));

      if (emitMessage) {
        await this.#incomingStore.store(packet.packetId);
      }

      this.sendPacketInBackground(
        {
          type: 'pubrec',
          packetId: packet.packetId,
        },
      );

      if (emitMessage) {
        this.eventTarget.dispatchEvent(
          createCustomEvent('publish', { detail: packet }),
        );
      }
    }
  }

  /**
   * Sets the Topic Name of a received PUBLISH from its Topic Alias, as MQTT 5.0 3.3.4 says: an empty Topic Name is
   * replaced with the Topic Name of the alias, and a Topic Name sent with an alias sets the alias (or changes it) for the
   * connection.
   * @returns the Reason Code to end the connection with if the Topic Name cannot be known, or undefined:
   * - TopicAliasInvalid (0x94) if the Topic Alias is 0 [MQTT-3.3.2-8], or greater than the Topic Alias Maximum sent in
   *   CONNECT [MQTT-3.1.2-26]. Without it, the Topic Alias Maximum is 0, and the broker must not send any alias
   *   [MQTT-3.1.2-27].
   * - ProtocolError (0x82) if the Topic Name is empty, and there is no Topic Alias (MQTT 5.0 3.3.2.1; with MQTT 3.1.1, a
   *   Topic Name must be at least one character long [MQTT-4.7.3-1]) or the alias has not been set on this connection.
   */
  private resolveTopicName(packet: PublishPacket): Mqtt.ReasonCode | undefined {
    const topicAlias = packet.properties?.topicAlias;
    if (topicAlias === undefined) {
      return packet.topic === '' ? Mqtt.ReasonCode.ProtocolError : undefined;
    }
    // The value sent in CONNECT for the current connection, also when it is given in the CONNECT properties of connect().
    const topicAliasMaximum = this.#connectProperties?.topicAliasMaximum ?? 0;
    if (topicAlias === 0 || topicAlias > topicAliasMaximum) {
      return Mqtt.ReasonCode.TopicAliasInvalid;
    }
    if (packet.topic !== '') {
      this.#topicAliasMapAboutReceive.set(topicAlias, packet.topic);
      return undefined;
    }
    const topic = this.#topicAliasMapAboutReceive.get(topicAlias);
    if (topic === undefined) {
      return Mqtt.ReasonCode.ProtocolError;
    }
    packet.topic = topic;
    return undefined;
  }

  /**
   * Ends the flow of a sent PUBLISH on its acknowledgment (PUBACK, PUBCOMP, or PUBREC with an error Reason Code),
   * and resolves its publish() with the Reason Code and the Reason String.
   * If the packet cannot be removed from the store, the acknowledgment is handled as not received: the connection is
   * closed, and the stored packet is resent after reconnecting, to be acknowledged again. publish() keeps waiting.
   */
  private async completePublishFlow(packet: PubackPacket | PubrecPacket | PubcompPacket): Promise<void> {
    let deferred: Deferred<ClientTypes.PublishResult> | undefined;
    try {
      deferred = await this.#session.endPublishFlow(packet.packetId);
    } catch (err) {
      this.log(`cannot remove the flow from the store on ${packet.type}, closing the connection to continue it after reconnecting`, packet, err);
      await this.disconnectWithError(Mqtt.ReasonCode.UnspecifiedError);
      return;
    }
    // Also on success: MQTT 5.0 allows a Reason String with Reason Code 0x00. MQTT 3.1.1 has neither.
    deferred?.resolve({ reasonCode: packet.reasonCode ?? Mqtt.ReasonCode.Success, reasonString: packet.properties?.reasonString });
  }

  /** Handles PUBACK: completes a QoS 1 publish. */
  private async handlePuback(packet: PubackPacket): Promise<void> {
    if (await this.#session.packetIdInUse(packet.packetId)) {
      await this.completePublishFlow(packet);
    } else {
      this.log(`Unknown packetId received, ignoring it. (packetId:${packet.packetId})`, 'puback');
    }
  }

  /** Handles PUBREC: sends PUBREL for a QoS 2 publish. */
  private async handlePubrec(packet: PubrecPacket): Promise<void> {
    if (await this.#session.packetIdInUse(packet.packetId)) {
      // MUST send a PUBREL packet when it receives a PUBREC packet from the receiver with a Reason Code value less than 0x80.
      // This PUBREL packet MUST contain the same Packet Identifier as the original PUBLISH packet
      // see: https://docs.oasis-open.org/mqtt/mqtt/v5.0/os/mqtt-v5.0-os.html#_Toc3901237
      if (
        packet.reasonCode && packet.reasonCode >= Mqtt.ReasonCode.UnspecifiedError // UnspecifiedError: 128
      ) {
        await this.completePublishFlow(packet);
        return;
      }

      const pubrel: PubrelPacket = {
        type: 'pubrel',
        packetId: packet.packetId,
      };

      // Store PUBREL before sending it, as PUBLISH is. It replaces the stored PUBLISH, which must not be resent
      // after PUBREL has been sent [MQTT-4.3.3-6], and the flow cannot complete before it is stored.
      try {
        await this.#session.storePubrel(pubrel);
      } catch (err) {
        // PUBREL is not sent. The stored PUBLISH is resent after reconnecting, the broker answers it with PUBREC again,
        // and storing PUBREL is tried again. Nothing is resent while the connection is open, so close it.
        // publish() keeps waiting for the flow.
        this.log('cannot store PUBREL, closing the connection to continue the flow after reconnecting', pubrel, err);
        await this.disconnectWithError(Mqtt.ReasonCode.UnspecifiedError);
        return;
      }
      this.sendPacketInBackground(pubrel);
    } else {
      this.log(`Unknown packetId received. (packetId:${packet.packetId})`, 'pubrec');
      if (this.protocolVersion > Mqtt.ProtocolVersion.MqttV3_1_1) {
        const pubrel: PubrelPacket = {
          type: 'pubrel',
          packetId: packet.packetId,
          reasonCode: Mqtt.ReasonCode.PacketIdentifierNotFound,
        };
        this.sendPacketInBackground(pubrel);
      } else {
        const pubrel: PubrelPacket = {
          type: 'pubrel',
          packetId: packet.packetId,
        };
        this.sendPacketInBackground(pubrel);
      }
    }
  }

  /** Handles PUBREL: sends PUBCOMP for a received QoS 2 publish. */
  private async handlePubrel(packet: PubrelPacket): Promise<void> {
    if (await this.#incomingStore.has(packet.packetId)) {
      await this.#incomingStore.discard(packet.packetId);

      this.sendPacketInBackground(
        {
          type: 'pubcomp',
          packetId: packet.packetId,
        },
      );
    } else {
      this.log(`Unknown packetId received (packetId:${packet.packetId})`, 'pubrel');
      if (this.protocolVersion > Mqtt.ProtocolVersion.MqttV3_1_1) {
        const pubcomp: PubcompPacket = {
          type: 'pubcomp',
          packetId: packet.packetId,
          reasonCode: Mqtt.ReasonCode.PacketIdentifierNotFound,
        };
        this.sendPacketInBackground(pubcomp);
      } else {
        const pubcomp: PubcompPacket = {
          type: 'pubcomp',
          packetId: packet.packetId,
        };
        this.sendPacketInBackground(pubcomp);
      }
    }
  }

  /** Handles PUBCOMP: completes a QoS 2 publish. */
  private async handlePubcomp(packet: PubcompPacket): Promise<void> {
    if (await this.#session.packetIdInUse(packet.packetId)) {
      await this.completePublishFlow(packet);
    } else {
      this.log(`Unknown packetId received, ignoring it. (packetId:${packet.packetId})`, 'pubcomp');
    }
  }

  /** Handles SUBACK: resolves `subscribe()`. */
  private async handleSuback(packet: SubackPacket): Promise<void> {
    if (await this.#session.packetIdInUse(packet.packetId)) {
      // MQTT 5.0 SUBACK has Reason Codes, MQTT 3.1.1 SUBACK has Return Codes: the decoder sets one of them.
      const reasonCodes = packet.reasonCodes ?? packet.returnCodes ?? [];

      // Take the deferred before releasing the packet ID: a subscribe() that gets the ID again must not lose its own.
      const deferred = this.#session.getSubscribeDeferred(packet.packetId);
      this.#session.releasePacketId(packet.packetId);
      if (deferred) {
        deferred.resolve({ reasonCodes, reasonString: packet.properties?.reasonString });
      }
    } else {
      this.log(`Unknown packetId received, ignoring it. (packetId:${packet.packetId})`, 'suback');
    }
  }

  /** Handles UNSUBACK: resolves `unsubscribe()`. */
  private async handleUnsuback(packet: UnsubackPacket): Promise<void> {
    if (await this.#session.packetIdInUse(packet.packetId)) {
      // Take the deferred before releasing the packet ID: an unsubscribe() that gets the ID again must not lose its own.
      const deferred = this.#session.getUnsubscribeDeferred(packet.packetId);
      this.#session.releasePacketId(packet.packetId);
      if (deferred) {
        if (packet.reasonCodes) {
          deferred.resolve({ reasonCodes: packet.reasonCodes, reasonString: packet.properties?.reasonString });
        } else {
          deferred.resolve({});
        }
      }
    } else {
      this.log(`Unknown packetId received, ignoring it. (packetId:${packet.packetId})`, 'unsuback');
    }
  }

  /** Handles PINGRESP: stops the PINGRESP timeout. */
  private handlePingresp(_packet: PingrespPacket): void {
    this.#timers.pingresp.stop();
  }

  /**
   * Handles DISCONNECT from the broker: emits the `disconnect` event and closes the connection.
   * The event is emitted first, so before `closed`: a `closed` listener, e.g. one that reconnects, knows why the broker disconnected.
   */
  private async handleDisconnect(packet: DisconnectPacket): Promise<void> {
    this.eventTarget.dispatchEvent(
      createCustomEvent('disconnect', { detail: packet }),
    );
    await this.close();
  }

  /** Handles AUTH: emits the `auth` event. */
  private handleAuth(packet: AuthPacket): void {
    this.eventTarget.dispatchEvent(
      createCustomEvent('auth', { detail: packet }),
    );
  }

  /**
   * Handles a packet that only a client sends (CONNECT, SUBSCRIBE, UNSUBSCRIBE, PINGREQ): a protocol error.
   * Ends the connection as for a malformed packet, with the ProtocolError reason code (MQTT 5.0).
   */
  private async handleUnexpectedPacket(packet: AnyPacket): Promise<void> {
    this.log(`${packet.type} packet must not be sent by a broker, ending the connection`, packet);
    await this.disconnectWithError(Mqtt.ReasonCode.ProtocolError);
  }

  /**
   * Whether the packet is one that the broker must not send while connect() waits for CONNACK. With MQTT 5.0, the broker
   * sends AUTH only before CONNACK [MQTT-3.2.0-1]; with MQTT 3.1.1, CONNACK is the first packet it sends [MQTT-3.2.0-1],
   * and AUTH is never received: the decoder rejects its packet type 15, which is Reserved there, as a malformed packet.
   * DISCONNECT is not counted: the broker must not send it before CONNACK either [MQTT-3.14.0-1], but the client closes
   * the connection on it anyway, and emits the `disconnect` event, which tells why.
   */
  private mustNotBeSentBeforeConnack(packet: AnyPacket): boolean {
    if (this.#state.kind !== 'connecting') {
      return false;
    }
    switch (packet.type) {
      case 'connack':
      case 'disconnect':
      case 'auth':
        return false;
      default:
        return true;
    }
  }

  /**
   * Handles a packet that the broker must not send before CONNACK, e.g. PUBLISH: a protocol error. It is not handled
   * otherwise, e.g. no `publish` event and no PUBACK. Before CONNACK, the connection is closed without DISCONNECT, and
   * connect() rejects with InvalidPacketBeforeConnackError.
   */
  private async handlePacketBeforeConnack(packet: AnyPacket): Promise<void> {
    this.log(`${packet.type} packet must not be sent before CONNACK, ending the connection`, packet);
    await this.disconnectWithError(Mqtt.ReasonCode.ProtocolError);
  }

  /** Closes the connection if the broker does not close it within `disconnectTimeoutMS` after DISCONNECT. */
  private startDisconnectTimer(): void {
    this.#timers.disconnect.start(this.#disconnectTimeout, () => {
      // Nobody awaits this callback: a rejection must not be left unhandled.
      this.close().catch((err) => this.log('failed to close the connection:', err));
    });
  }

  /**
   * Gives up connect() if CONNACK is not received within `connectTimeoutMS`: aborts the opening of the connection,
   * or closes the connection. connect() rejects with ConnectTimeoutError when the client is offline again (detectClosed()).
   */
  private startConnectTimer(abortConnect: (reason: Error) => void): void {
    this.#timers.connect.start(this.#connectTimeout, () => {
      this.log('CONNACK was not received within connectTimeoutMS');
      abortConnect(new ConnectTimeoutError());
    });
  }

  /** Sends PINGREQ when nothing is sent within the keep alive interval. */
  private startKeepAliveTimer(): void {
    if (!this.#currentKeepAlive) {
      return;
    }

    this.#timers.keepAlive.start(this.#currentKeepAlive * 1000, async () => {
      try {
        await this.sendPacket({ type: 'pingreq' });
      } catch (err) {
        // Nobody awaits this callback: a rejection would be unhandled, which terminates the process.
        // The connection does not work any more, so close it instead of waiting for PINGRESP.
        this.log('PINGREQ could not be sent, closing the connection', err);
        await this.close().catch((closeError) => this.log('failed to close the connection:', closeError));
        return;
      }
      // The connection may have been closed while PINGREQ was written.
      if (this.#state.kind === 'online') {
        this.startPingrespTimer();
      }
    });
  }

  /**
   * Disconnects if PINGRESP is not received within `pingrespTimeoutMS`.
   * The timer of an earlier PINGREQ that is not answered yet keeps running: restarted on every PINGREQ, it would never
   * expire when `pingrespTimeoutMS` is not shorter than the keep alive interval.
   */
  private startPingrespTimer(): void {
    if (this.#timers.pingresp.running) {
      return;
    }
    this.#timers.pingresp.start(this.#pingrespTimeoutMs, () => {
      this.log('PINGRESP was not received within pingrespTimeoutMS');
      // Nobody awaits this callback: a rejection must not be left unhandled.
      this.disconnect({ force: true }).catch((err) => this.log('failed to close the connection:', err));
    });
  }

  /**
   * Registers an event listener. `event.detail` holds the received packet.
   *
   * | Event        | `event.detail`     | When                                                             |
   * | ------------ | ------------------ | ---------------------------------------------------------------- |
   * | `publish`    | `PublishPacket`    | A message is received.                                           |
   * | `connack`    | `ConnackPacket`    | CONNACK is received.                                             |
   * | `disconnect` | `DisconnectPacket` | The broker sends DISCONNECT (MQTT 5.0). Emitted before `closed`. |
   * | `auth`       | `AuthPacket`       | The broker sends AUTH (MQTT 5.0 enhanced authentication).        |
   * | `closed`     | -                  | The connection is closed, for any reason.                        |
   *
   * Catch the errors in the listener: the client does not use its return value, and does not catch what it throws.
   * An error thrown by the listener, or the rejection of the promise of an `async` listener, is then not handled by anyone:
   * Deno terminates the process, and a browser reports it in the console. This matters most for an `async` listener that
   * calls the client, e.g. one that calls connect() on `closed` to reconnect: connect() rejects when the broker is not running.
   *
   * @param type event type
   * @param callback listener. It must catch its own errors.
   * @example
   * Catch the errors in the listener.
   * ```ts
   * import { MqttClient } from '@ymjacky/mqtt5';
   *
   * const client = new MqttClient();
   *
   * client.on('publish', async (event) => {
   *   try {
   *     const message = JSON.parse(new TextDecoder().decode(event.detail.payload));
   *     await fetch('https://example.com/messages', { method: 'POST', body: JSON.stringify(message) });
   *   } catch (err) {
   *     console.error('could not handle the message:', err);
   *   }
   * });
   * ```
   *
   * Wait for receipt of a connack packet.
   * ```ts
   * import { MqttClient } from '@ymjacky/mqtt5';
   *
   * const client = new MqttClient();
   *
   * client.on('connack', (event) => {
   *   const connackPacket = event.detail;
   *   console.log(connackPacket);
   * });
   * ```
   *
   * Wait for receipt of a publish message.
   * ```ts
   * import { MqttClient } from '@ymjacky/mqtt5';
   *
   * const client = new MqttClient();
   *
   * client.on('publish', (event) => {
   *   const packet = event.detail;
   *   const receiveMessage = new TextDecoder().decode(packet.payload);
   *   console.log(`topic: ${packet.topic}`, `message: ${receiveMessage}`);
   * });
   * ```
   *
   * Wait for events when disconnected from the broker or disconnected by itself.
   * ```ts
   * import { MqttClient } from '@ymjacky/mqtt5';
   *
   * const client = new MqttClient();
   *
   * client.on('closed', () => {
   *   console.log('closed');
   * });
   * ```
   *
   * Waiting to receive Disconnect packets sent by the Broker
   * ```ts
   * import { MqttClient } from '@ymjacky/mqtt5';
   *
   * const client = new MqttClient();
   *
   * client.on('disconnect', (event) => {
   *   const disconnectPacket = event.detail;
   *   console.log(disconnectPacket.reasonCode);
   * });
   * ```
   * wait for Auth packet.
   * ```ts
   * import { MqttClient } from '@ymjacky/mqtt5';
   *
   * const client = new MqttClient();
   *
   * client.on('auth', (event) => {
   *   const authPacket = event.detail;
   *   console.log(authPacket);
   * });
   * ```
   */
  public on = <T extends keyof CustomEventMap>(
    type: T,
    callback: CustomEventListener<CustomEventMap[T]>,
  ): void => {
    this.eventTarget.addEventListener(type, callback as EventListener);
  };

  /**
   * Removes an event listener registered with {@link BaseMqttClient.on}.
   * @param type event type
   * @param callback the listener passed to `on()`
   */
  public off = <T extends keyof CustomEventMap>(
    type: T,
    callback: CustomEventListener<CustomEventMap[T]>,
  ): void => {
    this.eventTarget.removeEventListener(type, callback as EventListener);
  };

  /**
   * The client identifier: the one specified in the client options, or, after connecting with an empty ID to an MQTT 5.0 broker,
   * the one assigned by the broker (Assigned Client Identifier). Read-only.
   */
  public get clientId(): string {
    return this.#clientId;
  }

  /**
   * The state of the client (see {@link ClientTypes.ClientState}). Read-only.
   * publish(), subscribe() and unsubscribe() reject with `StateIsNotOnlineError` unless it is `online`, and connect() rejects
   * with `StateIsNotOfflineError` unless it is `offline`.
   *
   * It is `online` as soon as CONNACK has accepted the connection, which is before connect() resolves: connect() still
   * updates the session first. The publish() calls made meanwhile wait until it has been updated and the messages kept in
   * the session have been resent.
   * @example
   * ```ts
   * import { MqttClient } from '@ymjacky/mqtt5';
   *
   * const client = new MqttClient();
   * await client.connect();
   * if (client.state === 'online') {
   *   await client.publish('topicA', 'hello');
   * }
   * ```
   */
  public get state(): ClientTypes.ClientState {
    return this.#state.kind;
  }

  /**
   * A promise that resolves when the current connection is closed, for any reason: at the same time as the `closed` event.
   * It never rejects. When the client is offline, it is already resolved.
   *
   * Each connection has its own promise: read it again after calling connect(). Unlike a `closed` listener registered
   * too late, it is not missed: it is resolved also when the connection has been closed before it is read.
   * @example
   * Reconnect in a loop, instead of in a `closed` listener: an error of connect() is caught where it is awaited.
   * ```ts
   * import { MqttClient } from '@ymjacky/mqtt5';
   *
   * const client = new MqttClient();
   * for (let attempt = 0; attempt < 10; attempt++) {
   *   try {
   *     await client.connect();
   *   } catch (err) {
   *     console.log('cannot connect:', err);
   *   }
   *   // Also resolved right away when connect() has failed or the broker has refused the connection.
   *   await client.closed;
   *   await new Promise((resolve) => setTimeout(resolve, 1000));
   * }
   * ```
   */
  public get closed(): Promise<void> {
    return this.#state.kind === 'offline' ? Promise.resolve() : this.#state.connection.closed.promise;
  }

  /**
   * Calls {@link BaseMqttClient.disconnect} (without options), so that the client can be declared with
   * `await using`: it is disconnected when the scope is left, also when an error is thrown. Resolves immediately if the
   * client is not connected.
   *
   * The method exists only where the runtime has `Symbol.asyncDispose` when this library is loaded: Deno, and the browsers
   * that support `await using`. Safari does not support it yet; there, call disconnect() in a `finally` block instead.
   * @example
   * ```ts
   * import { Mqtt, MqttClient } from '@ymjacky/mqtt5';
   *
   * {
   *   await using client = new MqttClient({ clientId: 'clientA' });
   *   await client.connect();
   *   await client.publish('topicA', 'hello', { qos: Mqtt.QoS.AtLeastOnce });
   * } // client.disconnect() is called here
   * ```
   */
  // Only the type: the method is defined right after the class, only where Symbol.asyncDispose exists.
  declare readonly [Symbol.asyncDispose]: () => Promise<void>;
}

// `await using` calls [Symbol.asyncDispose](). This file is shared with the browser, and Safari has no Symbol.asyncDispose
// yet: a method written in the class as `[Symbol.asyncDispose]()` would be named "undefined" there. So the method is added
// only where the symbol exists, with the attributes of a method written in the class (not enumerable).
if (typeof Symbol.asyncDispose === 'symbol') {
  Object.defineProperty(BaseMqttClient.prototype, Symbol.asyncDispose, {
    value: async function asyncDispose(this: BaseMqttClient): Promise<void> {
      await this.disconnect();
    },
    writable: true,
    configurable: true,
  });
}
