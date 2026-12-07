import { ClientErrors, type ClientTypes, Mqtt, MqttClient, MqttPackets, Store } from '../../../deno/mod.ts';
import * as MqttStream from '../../../lib/mqtt_stream_utils/mod.ts';
import { packetIdOf, TestBroker } from '../broker/test_broker.ts';
import { connackBytes, type RawConnection, RawServer, waitUntil } from '../broker/raw_server.ts';
import { assert, assertEquals, assertRejects } from '@std/assert';

// How the client behaves when the connection is refused, cannot be established, is lost or has to be ended.

function logger(msg: string, ...args: unknown[]): void {
  console.log('[Test Client]', msg, ...args);
}

function delay(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

// Whether the promise has settled `ms` from now.
async function stateOf(promise: Promise<unknown>, ms = 50): Promise<'resolved' | 'rejected' | 'pending'> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const pending = new Promise<'pending'>((resolve) => {
    timer = setTimeout(() => resolve('pending'), ms);
  });
  try {
    return await Promise.race([promise.then(() => 'resolved' as const, () => 'rejected' as const), pending]);
  } finally {
    clearTimeout(timer);
  }
}

// A client whose connection opens, but on which CONNECT cannot be written, e.g. the broker resets the connection
// right after accepting it.
class ConnectWriteFailingClient extends MqttClient {
  failNextConnect = false;
  // Whether the writes on the connection that is open fail.
  private failWrites = false;
  protected override async open(signal: AbortSignal): Promise<void> {
    await super.open(signal);
    this.failWrites = this.failNextConnect;
    this.failNextConnect = false;
  }
  protected override write(bytes: Uint8Array): Promise<void> {
    if (this.failWrites) {
      return Promise.reject(new Error('write failed'));
    }
    return super.write(bytes);
  }
}

// The MQTT 5.0 packets that the client has sent on a raw connection.
function receivedPackets(connection: RawConnection): MqttPackets.AnyPacket[] {
  const frames = new MqttStream.MqttFrameBuffer();
  frames.append(connection.received);
  const packets: MqttPackets.AnyPacket[] = [];
  for (let bytes = frames.takePacket(); bytes; bytes = frames.takePacket()) {
    packets.push(MqttPackets.decode(bytes, Mqtt.ProtocolVersion.MqttV5));
  }
  return packets;
}

// The types of the packets that the client has sent on a raw connection, e.g. ['connect', 'publish'].
function receivedPacketTypes(connection: RawConnection): string[] {
  return receivedPackets(connection).map((packet) => packet.type);
}

// An outgoing store whose store() takes time, as with a store on a database, and completes when the test says so.
class GatedStore extends Store.MemoryStore {
  storing = Promise.withResolvers<void>();
  gate = Promise.withResolvers<void>();
  override async store(packet: MqttPackets.PublishPacketWithId | MqttPackets.PubrelPacket): Promise<void> {
    this.storing.resolve();
    await this.gate.promise;
    await super.store(packet);
  }
}

// Rejects if the promise does not settle within `ms`, instead of letting the test hang.
async function settleWithin<T>(promise: Promise<T>, label: string, ms = 1000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} did not settle within ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

Deno.test({ name: '@connection state: keep alive', only: false }, async (context) => {
  await context.step(
    'the connection is closed when PINGRESP is not received, also when pingrespTimeoutMS is longer than the keep alive interval',
    async () => {
      const broker = new TestBroker();
      // PINGREQ every second, PINGRESP awaited for 1.5 s: the next PINGREQ is sent while the first is not answered.
      const client = new MqttClient({ clientId: 'cid', logger: logger, keepAlive: 1, pingrespTimeoutMS: 1500 });
      try {
        broker.listen();
        broker.on('connect', (event) => {
          const packet = event.detail;
          broker.sendConnack(packet.clientId, false, packet.protocolVersion);
        });
        let pingreqCount = 0;
        broker.on('pingreq', () => {
          // do not reply PINGRESP
          pingreqCount++;
        });
        const closed = Promise.withResolvers<void>();
        client.on('closed', () => closed.resolve());

        await client.connect();
        const start = Date.now();
        await settleWithin(closed.promise, 'the connection without PINGRESP', 4500);
        const elapsed = Date.now() - start;

        // The first PINGREQ is sent after 1 s and given up 1.5 s later; a second one is sent in between.
        assert(elapsed >= 2400 && elapsed < 3400, `closed after ${elapsed} ms`);
        assertEquals(pingreqCount, 2);
      } finally {
        await client.disconnect({ force: true });
        await broker.destroy();
      }
    },
  );
}); // @connection state: keep alive

Deno.test({ name: '@connection state: packets a broker must not send', only: false }, async (context) => {
  for (
    const [version, protocolVersion, expected] of [
      ['v5.0 sends DISCONNECT with the ProtocolError reason code', Mqtt.ProtocolVersion.MqttV5, [`DISCONNECT ${Mqtt.ReasonCode.ProtocolError}`, 'closed']],
      ['v3.1.1 closes without sending DISCONNECT', Mqtt.ProtocolVersion.MqttV3_1_1, ['closed']],
    ] as const
  ) {
    await context.step(
      `PINGREQ from the broker ends the connection: ${version}`,
      async () => {
        const broker = new TestBroker();
        const client = new MqttClient({ clientId: 'cid', logger: logger, protocolVersion, disconnectTimeoutMS: 200 });
        try {
          broker.listen();
          broker.on('connect', (event) => {
            const packet = event.detail;
            broker.sendConnack(packet.clientId, false, packet.protocolVersion);
          });
          // The broker does not close the connection on DISCONNECT: the client closes it after disconnectTimeoutMS.
          const seenByBroker: string[] = [];
          const closedAtBroker = Promise.withResolvers<void>();
          broker.on('disconnect', (event) => {
            seenByBroker.push(`DISCONNECT ${event.detail.reasonCode}`);
          });
          broker.on('closed', () => {
            seenByBroker.push('closed');
            closedAtBroker.resolve();
          });
          const closed = Promise.withResolvers<void>();
          client.on('closed', () => closed.resolve());

          await client.connect();
          await broker.sendRawBytes('cid', new Uint8Array([0xc0, 0x00])); // PINGREQ

          await settleWithin(closed.promise, "the 'closed' event of the client");
          // The socket is not left open.
          await settleWithin(closedAtBroker.promise, 'the connection seen by the broker');
          assertEquals(seenByBroker, [...expected]);
        } finally {
          await broker.destroy();
        }
      },
    );
  }
}); // @connection state: packets a broker must not send

Deno.test({ name: '@connection state: connection refused by the broker', only: false }, async (context) => {
  for (
    const [version, protocolVersion, refusal] of [
      ['v5.0', Mqtt.ProtocolVersion.MqttV5, Mqtt.ReasonCode.NotAuthorized],
      ['v3.1.1', Mqtt.ProtocolVersion.MqttV3_1_1, Mqtt.V3_1_1_ConnectReturnCode.NotAuthorized],
    ] as const
  ) {
    await context.step(
      `after a CONNACK that refuses the connection, the client is not online and closes the connection itself (${version})`,
      async () => {
        const broker = new TestBroker();
        const client = new MqttClient({ clientId: 'cid', logger: logger, protocolVersion });
        try {
          broker.listen();
          // Refuses, and does not close the connection (a broker has to, but may be slow to).
          broker.on('connect', (event) => {
            const packet = event.detail;
            broker.sendConnack(packet.clientId, false, packet.protocolVersion, refusal);
          });
          const seenByBroker: string[] = [];
          broker.on('publish', () => {
            seenByBroker.push('PUBLISH');
          });
          broker.on('disconnect', () => {
            seenByBroker.push('DISCONNECT');
          });
          broker.on('closed', () => {
            seenByBroker.push('closed');
          });
          const events: string[] = [];
          client.on('connack', () => {
            events.push('connack');
          });
          client.on('closed', () => {
            events.push('closed');
          });

          const connack = await settleWithin(client.connect(), 'connect()');
          events.push('connect() resolved');
          assertEquals(connack.reasonCode ?? connack.returnCode, refusal);

          // connect() resolves when the connection is closed: the client is offline.
          assertEquals(events, ['connack', 'closed', 'connect() resolved']);
          await assertRejects(() => client.publish('topicA', 'x'), ClientErrors.StateIsNotOnlineError);
          await waitUntil(() => seenByBroker.length > 0, 'the close of the refused connection');
          assertEquals(seenByBroker, ['closed']);
        } finally {
          await client.disconnect({ force: true });
          await broker.destroy();
        }
      },
    );
  }

  await context.step(
    'after a CONNACK that refuses the connection, connect() can be called again right away',
    async () => {
      const broker = new TestBroker();
      const client = new MqttClient({ clientId: 'cid', logger: logger });
      try {
        broker.listen();
        let connects = 0;
        broker.on('connect', async (event) => {
          const packet = event.detail;
          if (++connects === 1) {
            await broker.sendConnack(packet.clientId, false, packet.protocolVersion, Mqtt.ReasonCode.NotAuthorized);
            await broker.closeConnectionFromBroker(packet.clientId);
          } else {
            broker.sendConnack(packet.clientId, false, packet.protocolVersion);
          }
        });

        const refused = await client.connect();
        assertEquals(refused.reasonCode, Mqtt.ReasonCode.NotAuthorized);

        // e.g. with other credentials. Not StateIsNotOfflineError.
        const connack = await settleWithin(client.connect(), 'the second connect()');
        assertEquals(connack.reasonCode, Mqtt.ReasonCode.Success);
        assertEquals(await client.publish('topicA', 'x'), { reasonCode: 0 });
      } finally {
        await client.disconnect({ force: true });
        await broker.destroy();
      }
    },
  );
}); // @connection state: connection refused by the broker

Deno.test({ name: '@connection state: connect() failures', only: false }, async (context) => {
  await context.step(
    "TLS: a certificate that is not trusted rejects connect() with the TLS error, and 'closed' is emitted once",
    async () => {
      const server = new RawServer({ port: 8883, tls: true });
      // No caCerts: the certificate of the test server is not trusted.
      const client = new MqttClient({ url: new URL('mqtts://127.0.0.1:8883'), clientId: 'cid', logger: logger });
      try {
        let closedCount = 0;
        client.on('closed', () => {
          closedCount++;
        });

        // Not ConnectionClosedError, which would look like a failure worth retrying.
        await assertRejects(() => settleWithin(client.connect(), 'connect()'), Deno.errors.InvalidData, 'certificate');
        await delay(100);
        assertEquals(closedCount, 1);

        // The connection is not left open.
        const connection = await server.connection(0);
        await settleWithin(connection.closed, 'the connection whose TLS handshake failed');
      } finally {
        await server.close();
      }
    },
  );

  await context.step(
    'when CONNECT cannot be written, the opened connection is closed',
    async () => {
      const server = new RawServer({ port: 1883 });
      const client = new ConnectWriteFailingClient({ clientId: 'cid', logger: logger });
      try {
        let closedCount = 0;
        client.on('closed', () => {
          closedCount++;
        });

        client.failNextConnect = true;
        await assertRejects(() => client.connect(), Error, 'write failed');
        assertEquals(closedCount, 1);

        const connection = await server.connection(0);
        await settleWithin(connection.closed, 'the connection on which CONNECT could not be written');
        assertEquals(closedCount, 1);
      } finally {
        await server.close();
      }
    },
  );

  await context.step(
    'a connection on which CONNECT could not be written does not affect the next connection',
    async () => {
      const server = new RawServer({ port: 1883 });
      const client = new ConnectWriteFailingClient({ clientId: 'cid', logger: logger });
      try {
        const events: string[] = [];
        client.on('closed', () => {
          events.push('closed');
        });

        client.failNextConnect = true;
        await assertRejects(() => client.connect(), Error, 'write failed');
        const first = await server.connection(0);

        // Connect again right away.
        const connecting = client.connect();
        const second = await server.connection(1);
        await waitUntil(() => second.received.length > 0, 'CONNECT on the second connection');
        await second.send(connackBytes());
        await settleWithin(connecting, 'the second connect()');
        events.push('connected');

        await first.closed;
        await delay(100);

        // Still online.
        assertEquals(events, ['closed', 'connected']);
        const received = second.received.length;
        assertEquals(await client.publish('topicA', 'x'), { reasonCode: 0 });
        await waitUntil(() => second.received.length > received, 'PUBLISH on the second connection');
      } finally {
        await client.disconnect({ force: true });
        await server.close();
      }
    },
  );
}); // @connection state: connect() failures

Deno.test({ name: '@connection state: session store while CONNACK is handled', only: false }, async (context) => {
  // Fails once.
  let failures = 0;
  class FailingClearStore extends Store.MemoryStore {
    override clear(): Promise<void> {
      return failures++ === 0 ? Promise.reject(new Error('store failed')) : super.clear();
    }
  }
  class FailingResendStore extends Store.MemoryStore {
    override async *resendIterator(): AsyncIterableIterator<MqttPackets.PublishPacketWithId | MqttPackets.PubrelPacket> {
      if (failures++ === 0) {
        throw new Error('store failed');
      }
      yield* super.resendIterator();
    }
  }

  for (
    const [operation, sessionPresent, createStore] of [
      ['clearing the store (Session Present 0)', false, () => new FailingClearStore()],
      ['reading the packets to resend (Session Present 1)', true, () => new FailingResendStore()],
    ] as const
  ) {
    await context.step(
      `a failure of the store when ${operation} rejects connect() and ends the connection`,
      async () => {
        failures = 0;
        const broker = new TestBroker();
        const client = new MqttClient({ clientId: 'cid', logger: logger, clean: false, outgoingStore: createStore(), disconnectTimeoutMS: 100 });
        try {
          broker.listen();
          broker.on('connect', (event) => {
            const packet = event.detail;
            broker.sendConnack(packet.clientId, sessionPresent, packet.protocolVersion);
          });
          // The broker does not close the connection on DISCONNECT: the client closes it after disconnectTimeoutMS.
          const seenByBroker: string[] = [];
          broker.on('disconnect', (event) => {
            seenByBroker.push(`DISCONNECT ${event.detail.reasonCode}`);
          });
          broker.on('closed', () => {
            seenByBroker.push('closed');
          });
          const events: string[] = [];
          client.on('connack', () => {
            events.push('connack');
          });
          client.on('closed', () => {
            events.push('closed');
          });

          await assertRejects(() => settleWithin(client.connect(), 'connect()'), Error, 'store failed');
          assertEquals(events, ['closed']);
          await waitUntil(() => seenByBroker.includes('closed'), 'the close of the connection');
          assertEquals(seenByBroker, [`DISCONNECT ${Mqtt.ReasonCode.UnspecifiedError}`, 'closed']);

          // The client is offline: it can connect again, and the store works this time.
          const connack = await settleWithin(client.connect(), 'the second connect()');
          assertEquals(connack.reasonCode, Mqtt.ReasonCode.Success);
          assertEquals(events, ['closed', 'connack']);
        } finally {
          await client.disconnect({ force: true });
          await broker.destroy();
        }
      },
    );
  }

  await context.step(
    'a connection closed while its CONNACK is handled does not resolve the connect() of the next connection',
    async () => {
      // clear() takes time, as with a store on a database, and completes when the test says so.
      class GatedClearStore extends Store.MemoryStore {
        clearing = Promise.withResolvers<void>();
        gate = Promise.withResolvers<void>();
        override async clear(): Promise<void> {
          this.clearing.resolve();
          await this.gate.promise;
          await super.clear();
        }
      }

      const server = new RawServer({ port: 1883 });
      const store = new GatedClearStore();
      const client = new MqttClient({ clientId: 'cid', logger: logger, outgoingStore: store });
      let closedCount = 0;
      try {
        // Reconnects when the connection is closed.
        let reconnecting: Promise<MqttPackets.ConnackPacket> | undefined;
        client.on('closed', () => {
          if (++closedCount === 1) {
            reconnecting = client.connect();
          }
        });
        let connackCount = 0;
        client.on('connack', () => {
          connackCount++;
        });

        const connecting = client.connect();
        const first = await server.connection(0);
        await waitUntil(() => first.received.length > 0, 'CONNECT on the first connection');
        await first.send(connackBytes());
        // The client is clearing the store for the CONNACK when the connection is closed.
        await settleWithin(store.clearing.promise, 'clear()');
        first.close();

        // The first connect() ends with its connection.
        await assertRejects(() => settleWithin(connecting, 'the first connect()'), ClientErrors.ConnectionClosedError);

        // The client reconnects; the broker has not answered the second CONNECT yet.
        const second = await server.connection(1);
        await waitUntil(() => second.received.length > 0, 'CONNECT on the second connection');
        assert(reconnecting);
        const connectLength = second.received.length;

        // clear() completes now: the CONNACK of the first connection does not answer the second connect(),
        // and nothing is sent for it on the second connection.
        store.gate.resolve();
        assertEquals(await stateOf(reconnecting, 200), 'pending');
        assertEquals(connackCount, 0);
        assertEquals(second.received.length, connectLength);

        // The second connect() is answered by its own CONNACK.
        await second.send(connackBytes(true));
        assertEquals((await settleWithin(reconnecting, 'the second connect()')).sessionPresent, true);
        assertEquals(connackCount, 1);
      } finally {
        store.gate.resolve();
        await client.disconnect({ force: true });
        await server.close();
      }
    },
  );
}); // @connection state: session store while CONNACK is handled

Deno.test({ name: '@connection state: default ports', only: false }, async (context) => {
  for (const [url, port, tls] of [['mqtt://127.0.0.1', 1883, false], ['mqtts://127.0.0.1', 8883, true]] as const) {
    await context.step(
      `a URL without a port (${url}) connects to the default port ${port}`,
      async () => {
        const broker = new TestBroker();
        const client = new MqttClient({
          url: new URL(url),
          clientId: 'cid',
          logger: logger,
          caCerts: [Deno.readTextFileSync('test/deno/test_certs/ca.crt.pem')],
        });
        try {
          if (tls) {
            broker.listenTls(); // 8883
          } else {
            broker.listen(); // 1883
          }
          broker.on('connect', (event) => {
            const packet = event.detail;
            broker.sendConnack(packet.clientId, false, packet.protocolVersion);
          });

          const connack = await settleWithin(client.connect(), 'connect()');
          assertEquals(connack.reasonCode, Mqtt.ReasonCode.Success);
        } finally {
          await client.disconnect({ force: true });
          await broker.destroy();
        }
      },
    );
  }
}); // @connection state: default ports

Deno.test({ name: '@connection state: DISCONNECT from the broker', only: false }, async (context) => {
  await context.step(
    "'disconnect' is emitted before 'closed'",
    async () => {
      const broker = new TestBroker();
      const client = new MqttClient({ clientId: 'cid', logger: logger });
      try {
        broker.listen();
        broker.on('connect', (event) => {
          const packet = event.detail;
          broker.sendConnack(packet.clientId, false, packet.protocolVersion);
        });
        const events: string[] = [];
        const closed = Promise.withResolvers<void>();
        client.on('disconnect', (event) => {
          events.push(`disconnect ${event.detail.reasonCode}`);
        });
        client.on('closed', () => {
          events.push('closed');
          closed.resolve();
        });

        await client.connect();
        await broker.sendDisconnect('cid', Mqtt.ReasonCode.SessionTakenOver);
        await settleWithin(closed.promise, "the 'closed' event");
        await delay(50);

        // A 'closed' listener that reconnects needs the reason first, e.g. not to reconnect when the session was taken over.
        assertEquals(events, [`disconnect ${Mqtt.ReasonCode.SessionTakenOver}`, 'closed']);
      } finally {
        await broker.destroy();
      }
    },
  );
}); // @connection state: DISCONNECT from the broker

// The broker of these tests does not close the connection on DISCONNECT: the client closes it after disconnectTimeoutMS,
// and is disconnecting meanwhile.
Deno.test({ name: '@connection state: after DISCONNECT is sent', only: false }, async (context) => {
  await context.step(
    'publish(), subscribe() and unsubscribe() reject, and nothing is sent after DISCONNECT',
    async () => {
      const broker = new TestBroker();
      const client = new MqttClient({ clientId: 'cid', logger: logger, disconnectTimeoutMS: 300 });
      try {
        broker.listen();
        broker.on('connect', (event) => {
          const packet = event.detail;
          broker.sendConnack(packet.clientId, false, packet.protocolVersion);
        });
        const seenByBroker: string[] = [];
        const disconnectReceived = Promise.withResolvers<void>();
        for (const type of ['publish', 'subscribe', 'unsubscribe', 'pingreq'] as const) {
          broker.on(type, (event) => {
            seenByBroker.push(event.detail.type);
          });
        }
        broker.on('disconnect', () => {
          seenByBroker.push('disconnect');
          disconnectReceived.resolve();
        });
        broker.on('closed', () => {
          seenByBroker.push('closed');
        });

        await client.connect();
        // Called before disconnect(): sent before DISCONNECT. Called after it: rejected.
        const before = client.publish('topicA', 'before');
        const disconnecting = client.disconnect();
        const after = client.publish('topicA', 'after');
        assertEquals(await before, { reasonCode: 0 });
        await assertRejects(() => after, ClientErrors.StateIsNotOnlineError);

        await settleWithin(disconnectReceived.promise, 'DISCONNECT');
        await assertRejects(() => client.publish('topicA', 'x'), ClientErrors.StateIsNotOnlineError);
        await assertRejects(() => client.publish('topicA', 'x', { qos: Mqtt.QoS.AtLeastOnce }), ClientErrors.StateIsNotOnlineError);
        await assertRejects(() => client.subscribe('topicA'), ClientErrors.StateIsNotOnlineError);
        await assertRejects(() => client.unsubscribe('topicA'), ClientErrors.StateIsNotOnlineError);
        await assertRejects(() => client.auth(Mqtt.ReasonCode.ReAuthenticate), ClientErrors.SendPacketError);
        assertEquals(await client.publishInflightCount(), 0);
        // Still connecting is not possible either: the connection is not closed yet.
        await assertRejects(() => client.connect(), ClientErrors.StateIsNotOfflineError);

        await settleWithin(disconnecting, 'disconnect()');
        await waitUntil(() => seenByBroker.includes('closed'), 'the close of the connection');
        assertEquals(seenByBroker, ['publish', 'disconnect', 'closed']);
      } finally {
        await client.disconnect({ force: true });
        await broker.destroy();
      }
    },
  );

  await context.step(
    'no PINGREQ and no acknowledgment is sent after DISCONNECT, and a QoS 2 message received then is completed after reconnecting',
    async () => {
      const broker = new TestBroker();
      // The keep alive interval passes while the client waits for the connection to close.
      const client = new MqttClient({ clientId: 'cid', logger: logger, clean: false, keepAlive: 1, disconnectTimeoutMS: 1500 });
      try {
        broker.listen();
        let connects = 0;
        broker.on('connect', (event) => {
          const packet = event.detail;
          broker.sendConnack(packet.clientId, connects++ > 0, packet.protocolVersion); // the broker keeps the session
        });
        const seenByBroker: string[] = [];
        for (const type of ['pingreq', 'puback', 'pubrec', 'pubcomp'] as const) {
          broker.on(type, (event) => {
            seenByBroker.push(event.detail.type);
          });
        }
        const payload = new TextEncoder().encode('x');
        broker.on('disconnect', async () => {
          seenByBroker.push('disconnect');
          // Messages that the broker had sent before it received DISCONNECT.
          await broker.sendPublish('cid', 1, 'qos1', Mqtt.ProtocolVersion.MqttV5, payload, Mqtt.QoS.AtLeastOnce);
          await broker.sendPublish('cid', 2, 'qos2', Mqtt.ProtocolVersion.MqttV5, payload, Mqtt.QoS.ExactlyOnce);
        });
        broker.on('closed', () => {
          seenByBroker.push('closed');
        });
        const messages: string[] = [];
        client.on('publish', (event) => {
          messages.push(event.detail.topic);
        });

        await client.connect();
        const start = Date.now();
        await settleWithin(client.disconnect(), 'disconnect()', 3000);
        assert(Date.now() - start >= 1400, 'the connection was closed before disconnectTimeoutMS');
        await waitUntil(() => seenByBroker.includes('closed'), 'the close of the connection');

        // The messages are emitted, but not acknowledged: the broker sends them again.
        assertEquals(messages, ['qos1', 'qos2']);
        assertEquals(seenByBroker, ['disconnect', 'closed']);

        // After reconnecting, the broker sends the QoS 2 message again (DUP): the flow is completed, and the message is not emitted again.
        await client.connect();
        await broker.sendPublish('cid', 2, 'qos2', Mqtt.ProtocolVersion.MqttV5, payload, Mqtt.QoS.ExactlyOnce, true);
        await waitUntil(() => seenByBroker.includes('pubrec'), 'PUBREC');
        await broker.sendPubrel('cid', 2, Mqtt.ProtocolVersion.MqttV5);
        await waitUntil(() => seenByBroker.includes('pubcomp'), 'PUBCOMP');
        assertEquals(seenByBroker, ['disconnect', 'closed', 'pubrec', 'pubcomp']);
        assertEquals(messages, ['qos1', 'qos2']);
      } finally {
        await client.disconnect({ force: true });
        await broker.destroy();
      }
    },
  );

  await context.step(
    'publish() rejects after the client has sent DISCONNECT because of a malformed packet',
    async () => {
      const broker = new TestBroker();
      const client = new MqttClient({ clientId: 'cid', logger: logger, disconnectTimeoutMS: 300 });
      try {
        broker.listen();
        broker.on('connect', (event) => {
          const packet = event.detail;
          broker.sendConnack(packet.clientId, false, packet.protocolVersion);
        });
        const seenByBroker: string[] = [];
        const disconnectReceived = Promise.withResolvers<void>();
        broker.on('publish', () => {
          seenByBroker.push('publish');
        });
        broker.on('disconnect', (event) => {
          seenByBroker.push(`disconnect ${event.detail.reasonCode}`);
          disconnectReceived.resolve();
        });
        broker.on('closed', () => {
          seenByBroker.push('closed');
        });

        await client.connect();
        await broker.sendRawBytes('cid', new Uint8Array([0x40, 0x01, 0x00])); // PUBACK that is too short
        await settleWithin(disconnectReceived.promise, 'DISCONNECT');

        await assertRejects(() => client.publish('topicA', 'x'), ClientErrors.StateIsNotOnlineError);
        // disconnect() waits for the same close, without sending DISCONNECT again.
        await settleWithin(client.disconnect(), 'disconnect()');
        await waitUntil(() => seenByBroker.includes('closed'), 'the close of the connection');
        assertEquals(seenByBroker, [`disconnect ${Mqtt.ReasonCode.MalformedPacket}`, 'closed']);
      } finally {
        await client.disconnect({ force: true });
        await broker.destroy();
      }
    },
  );

  await context.step(
    'when DISCONNECT cannot be written, the connection is closed and disconnect() resolves',
    async () => {
      // The connection does not work any more, e.g. it has been reset, and the client has not noticed it yet.
      class WriteFailingClient extends MqttClient {
        private writesFail = false;
        failWrites() {
          this.writesFail = true;
        }
        protected override write(bytes: Uint8Array): Promise<void> {
          return this.writesFail ? Promise.reject(new Error('write failed')) : super.write(bytes);
        }
      }

      const broker = new TestBroker();
      const client = new WriteFailingClient({ clientId: 'cid', logger: logger, disconnectTimeoutMS: 5000 });
      try {
        broker.listen();
        broker.on('connect', (event) => {
          const packet = event.detail;
          broker.sendConnack(packet.clientId, false, packet.protocolVersion);
        });
        const closedAtBroker = Promise.withResolvers<void>();
        broker.on('closed', () => closedAtBroker.resolve());
        let closedCount = 0;
        client.on('closed', () => {
          closedCount++;
        });

        await client.connect();
        client.failWrites();

        // Not after disconnectTimeoutMS.
        await settleWithin(client.disconnect(), 'disconnect()');
        assertEquals(closedCount, 1);
        await settleWithin(closedAtBroker.promise, 'the connection seen by the broker');
      } finally {
        await client.disconnect({ force: true });
        await broker.destroy();
      }
    },
  );
}); // @connection state: after DISCONNECT is sent

Deno.test({ name: '@connection state: disconnect() and the next connection', only: false }, async (context) => {
  await context.step(
    'disconnect() that waits for an earlier publish() sends nothing on the connection opened after its own was closed',
    async () => {
      const server = new RawServer({ port: 1883 });
      const store = new GatedStore();
      const client = new MqttClient({ clientId: 'cid', logger: logger, outgoingStore: store, disconnectTimeoutMS: 300 });
      try {
        // Reconnects when the first connection is closed.
        let reconnecting: Promise<MqttPackets.ConnackPacket> | undefined;
        let closedCount = 0;
        client.on('closed', () => {
          if (++closedCount === 1) {
            reconnecting = client.connect();
          }
        });

        const connecting = client.connect();
        const first = await server.connection(0);
        await waitUntil(() => first.received.length > 0, 'CONNECT on the first connection');
        await first.send(connackBytes());
        await settleWithin(connecting, 'the first connect()');

        // publish() waits for the store, and disconnect() waits for the publish() made before it.
        const publishing = client.publish('topicA', 'x', { qos: Mqtt.QoS.AtLeastOnce });
        publishing.catch(() => {
          // How the publish() ends does not matter here.
        });
        await settleWithin(store.storing.promise, 'store()');
        const disconnecting = client.disconnect();

        // Meanwhile the first connection is closed, and the client reconnects: it is online on the second connection.
        first.close();
        const second = await server.connection(1);
        await waitUntil(() => second.received.length > 0, 'CONNECT on the second connection');
        await second.send(connackBytes());
        await delay(100);

        // The store completes: the turn of disconnect() comes, after its connection has been closed.
        store.gate.resolve();
        await settleWithin(disconnecting, 'disconnect()');
        assert(reconnecting);
        await settleWithin(reconnecting, 'the second connect()');

        // Nothing is sent for that disconnect() on the second connection, which stays open (longer than disconnectTimeoutMS).
        await delay(500);
        assertEquals(receivedPacketTypes(second).filter((type) => type === 'disconnect'), []);
        assertEquals(second.isClosed, false);
        assertEquals(closedCount, 1);
      } finally {
        store.gate.resolve();
        await client.disconnect({ force: true });
        await server.close();
      }
    },
  );
}); // @connection state: disconnect() and the next connection

Deno.test({ name: '@connection state: publish() and the next connection', only: false }, async (context) => {
  // Calls publish() with QoS 1 and closes the connection while the message is being stored; the client reconnects.
  // The store completes when the client is online on the second connection, whose CONNACK has `sessionPresent`.
  async function closeWhileStoring(
    server: RawServer,
    store: GatedStore,
    client: MqttClient,
    sessionPresent: boolean,
  ): Promise<{ publishing: Promise<ClientTypes.PublishResult>; first: RawConnection; second: RawConnection }> {
    let reconnecting: Promise<MqttPackets.ConnackPacket> | undefined;
    let closedCount = 0;
    client.on('closed', () => {
      if (++closedCount === 1) {
        reconnecting = client.connect();
      }
    });

    const connecting = client.connect();
    const first = await server.connection(0);
    await waitUntil(() => first.received.length > 0, 'CONNECT on the first connection');
    await first.send(connackBytes());
    await settleWithin(connecting, 'the first connect()');

    const publishing = client.publish('topicA', 'x', { qos: Mqtt.QoS.AtLeastOnce });
    // Settled by the test that awaits it.
    publishing.catch(() => {});
    await settleWithin(store.storing.promise, 'store()');

    first.close();
    const second = await server.connection(1);
    await waitUntil(() => second.received.length > 0, 'CONNECT on the second connection');
    await second.send(connackBytes(sessionPresent));
    await delay(100);

    store.gate.resolve();
    assert(reconnecting);
    await settleWithin(reconnecting, 'the second connect()');
    return { publishing, first, second };
  }

  await context.step(
    'a message stored while its connection is closed is sent once on the next connection, resent from the session',
    async () => {
      const server = new RawServer({ port: 1883 });
      const store = new GatedStore();
      const client = new MqttClient({ clientId: 'cid', logger: logger, clean: false, outgoingStore: store });
      try {
        const { publishing, first, second } = await closeWhileStoring(server, store, client, true);
        await delay(100);

        // Not written on the second connection by publish() before its CONNACK was handled, and then resent:
        // sent once, after the CONNACK.
        assertEquals(receivedPacketTypes(first), ['connect']);
        assertEquals(receivedPacketTypes(second), ['connect', 'publish']);
        const publish = receivedPackets(second)[1];
        assert(publish?.type === 'publish');
        assertEquals(publish.topic, 'topicA');

        // The flow completes on the second connection.
        await second.send(MqttPackets.packetToBytes({ type: 'puback', packetId: packetIdOf(publish) }, Mqtt.ProtocolVersion.MqttV5));
        assertEquals((await settleWithin(publishing, 'publish()')).reasonCode, 0);
      } finally {
        store.gate.resolve();
        await client.disconnect({ force: true });
        await server.close();
      }
    },
  );

  await context.step(
    'a message stored while its connection is closed is not sent on the next connection when the broker has a new session',
    async () => {
      const server = new RawServer({ port: 1883 });
      const store = new GatedStore();
      const client = new MqttClient({ clientId: 'cid', logger: logger, outgoingStore: store });
      try {
        const { publishing, first, second } = await closeWhileStoring(server, store, client, false);

        // The session is cleared on the CONNACK of the second connection: the flow cannot complete.
        await assertRejects(() => settleWithin(publishing, 'publish()'), ClientErrors.SessionLostError);
        await delay(100);
        assertEquals(receivedPacketTypes(first), ['connect']);
        assertEquals(receivedPacketTypes(second), ['connect']);
      } finally {
        store.gate.resolve();
        await client.disconnect({ force: true });
        await server.close();
      }
    },
  );
}); // @connection state: publish() and the next connection

Deno.test({ name: '@connection state: QoS 2 PUBLISH sent again by the broker', only: false }, async (context) => {
  await context.step(
    'PUBREC is sent again for a QoS 2 PUBLISH with DUP, and the message is emitted once',
    async () => {
      const broker = new TestBroker();
      const client = new MqttClient({ clientId: 'cid', logger: logger });
      try {
        broker.listen();
        broker.on('connect', (event) => {
          const packet = event.detail;
          broker.sendConnack(packet.clientId, false, packet.protocolVersion);
        });
        let pubrecCount = 0;
        broker.on('pubrec', () => {
          pubrecCount++;
        });
        let messageCount = 0;
        client.on('publish', () => {
          messageCount++;
        });

        await client.connect();
        const payload = new TextEncoder().encode('x');
        await broker.sendPublish('cid', 1, 'topicA', Mqtt.ProtocolVersion.MqttV5, payload, Mqtt.QoS.ExactlyOnce);
        await waitUntil(() => pubrecCount === 1, 'PUBREC');
        assertEquals(messageCount, 1);

        // The broker did not receive the PUBREC: it sends the PUBLISH again.
        await broker.sendPublish('cid', 1, 'topicA', Mqtt.ProtocolVersion.MqttV5, payload, Mqtt.QoS.ExactlyOnce, true);
        await waitUntil(() => pubrecCount === 2, 'PUBREC for the PUBLISH with DUP');
        assertEquals(messageCount, 1);
      } finally {
        await client.disconnect({ force: true });
        await broker.destroy();
      }
    },
  );
}); // @connection state: QoS 2 PUBLISH sent again by the broker

Deno.test({ name: '@connection state: keep alive, PINGREQ cannot be written', only: false }, async (context) => {
  await context.step(
    'the connection is closed, without an unhandled rejection',
    async () => {
      // The connection does not work any more, and the client has not noticed it yet.
      class WriteFailingClient extends MqttClient {
        private writesFail = false;
        failWrites() {
          this.writesFail = true;
        }
        protected override write(bytes: Uint8Array): Promise<void> {
          return this.writesFail ? Promise.reject(new Error('write failed')) : super.write(bytes);
        }
      }

      const broker = new TestBroker();
      const client = new WriteFailingClient({ clientId: 'cid', logger: logger, keepAlive: 1 });
      // Nobody awaits the keep alive timer: a rejection there would be unhandled, which terminates the process.
      const unhandled: string[] = [];
      const onUnhandledRejection = (event: PromiseRejectionEvent) => {
        event.preventDefault();
        unhandled.push(String(event.reason));
      };
      globalThis.addEventListener('unhandledrejection', onUnhandledRejection);
      try {
        broker.listen();
        broker.on('connect', (event) => {
          const packet = event.detail;
          broker.sendConnack(packet.clientId, false, packet.protocolVersion);
        });
        const closed = Promise.withResolvers<void>();
        client.on('closed', () => closed.resolve());

        await client.connect();
        client.failWrites();

        // PINGREQ after 1 s.
        const result = await settleWithin(closed.promise, "the 'closed' event", 2000).catch((err) => err);
        assertEquals(unhandled, []);
        assertEquals(result, undefined);
      } finally {
        globalThis.removeEventListener('unhandledrejection', onUnhandledRejection);
        await client.disconnect({ force: true });
        await broker.destroy();
      }
    },
  );
}); // @connection state: keep alive, PINGREQ cannot be written

Deno.test({ name: '@connection state: a packet cannot be written', only: false }, async (context) => {
  // A client whose writes fail after failWrites(), as when the broker has closed the connection and the client has not
  // noticed it yet. The writes on the next connection work again.
  class BrokenPipeClient extends MqttClient {
    private writesFail = false;
    failWrites() {
      this.writesFail = true;
    }
    protected override async open(signal: AbortSignal): Promise<void> {
      await super.open(signal);
      this.writesFail = false;
    }
    protected override write(bytes: Uint8Array): Promise<void> {
      return this.writesFail ? Promise.reject(new Deno.errors.BrokenPipe('broken pipe')) : super.write(bytes);
    }
  }

  // Connects on the first connection of the server, which accepts it.
  async function connectFirst(server: RawServer, client: MqttClient): Promise<RawConnection> {
    const connecting = client.connect();
    const first = await server.connection(0);
    await waitUntil(() => first.received.length > 0, 'CONNECT on the first connection');
    await first.send(connackBytes());
    await settleWithin(connecting, 'the first connect()');
    return first;
  }

  // Closes the first connection; the client reconnects on the second one, whose CONNACK has `sessionPresent`.
  async function reconnect(server: RawServer, client: MqttClient, first: RawConnection, sessionPresent: boolean): Promise<RawConnection> {
    const closed = Promise.withResolvers<void>();
    client.on('closed', () => closed.resolve());
    first.close();
    await settleWithin(closed.promise, "the 'closed' event");
    const reconnecting = client.connect();
    const second = await server.connection(1);
    await waitUntil(() => second.received.length > 0, 'CONNECT on the second connection');
    await second.send(connackBytes(sessionPresent));
    await settleWithin(reconnecting, 'the second connect()');
    return second;
  }

  await context.step(
    'QoS 1: publish() does not reject, and the message kept in the session is resent after reconnecting',
    async () => {
      const server = new RawServer({ port: 1883 });
      const client = new BrokenPipeClient({ clientId: 'cid', logger: logger, clean: false });
      try {
        const first = await connectFirst(server, client);

        client.failWrites();
        const publishing = client.publish('topicA', 'x', { qos: Mqtt.QoS.AtLeastOnce });
        // Settled by the test that awaits it.
        publishing.catch(() => {});
        assertEquals(await stateOf(publishing), 'pending');
        assertEquals(await client.publishInflightCount(), 1);

        const second = await reconnect(server, client, first, true);
        await waitUntil(() => receivedPacketTypes(second).length === 2, 'PUBLISH on the second connection');
        assertEquals(receivedPacketTypes(first), ['connect']);
        assertEquals(receivedPacketTypes(second), ['connect', 'publish']);
        const publish = receivedPackets(second)[1];
        assert(publish?.type === 'publish');
        assertEquals(publish.topic, 'topicA');
        assertEquals(publish.dup, true);

        // The flow completes on the second connection.
        await second.send(MqttPackets.packetToBytes({ type: 'puback', packetId: packetIdOf(publish) }, Mqtt.ProtocolVersion.MqttV5));
        assertEquals((await settleWithin(publishing, 'publish()')).reasonCode, Mqtt.ReasonCode.Success);
        assertEquals(await client.publishInflightCount(), 0);
      } finally {
        await client.disconnect({ force: true });
        await server.close();
      }
    },
  );

  await context.step(
    'QoS 2: publish() does not reject, and rejects with SessionLostError when the broker has a new session',
    async () => {
      const server = new RawServer({ port: 1883 });
      const client = new BrokenPipeClient({ clientId: 'cid', logger: logger });
      try {
        const first = await connectFirst(server, client);

        client.failWrites();
        const publishing = client.publish('topicA', 'x', { qos: Mqtt.QoS.ExactlyOnce });
        // Settled by the test that awaits it.
        publishing.catch(() => {});
        assertEquals(await stateOf(publishing), 'pending');

        const second = await reconnect(server, client, first, false);
        await assertRejects(() => settleWithin(publishing, 'publish()'), ClientErrors.SessionLostError);
        await delay(100);
        assertEquals(receivedPacketTypes(second), ['connect']);
      } finally {
        await client.disconnect({ force: true });
        await server.close();
      }
    },
  );

  await context.step(
    'QoS 0 publish(), subscribe(), unsubscribe() and auth() reject with ConnectionClosedError, whose cause is the error of the transport',
    async () => {
      const server = new RawServer({ port: 1883 });
      const client = new BrokenPipeClient({ clientId: 'cid', logger: logger });
      try {
        await connectFirst(server, client);

        client.failWrites();
        const calls: [string, () => Promise<unknown>][] = [
          ['publish()', () => client.publish('topicA', 'x', { qos: Mqtt.QoS.AtMostOnce })],
          ['subscribe()', () => client.subscribe('topicA')],
          ['unsubscribe()', () => client.unsubscribe('topicA')],
          ['auth()', () => client.auth(Mqtt.ReasonCode.ReAuthenticate, { authenticationMethod: 'method' })],
        ];
        for (const [label, call] of calls) {
          const err = await assertRejects(() => settleWithin(call(), label), ClientErrors.ConnectionClosedError);
          assert(err.cause instanceof Deno.errors.BrokenPipe, `the cause of the rejection of ${label}`);
        }
      } finally {
        await client.disconnect({ force: true });
        await server.close();
      }
    },
  );
}); // @connection state: a packet cannot be written

Deno.test({ name: '@connection state: topic aliases of the broker', only: false }, async (context) => {
  await context.step(
    'a topic alias registered on a previous connection is not used on the next connection',
    async () => {
      const broker = new TestBroker();
      const client = new MqttClient({ clientId: 'cid', logger: logger, incomingTopicAliasMaximum: 10, disconnectTimeoutMS: 100 });
      try {
        broker.listen();
        broker.on('connect', (event) => {
          const packet = event.detail;
          broker.sendConnack(packet.clientId, false, packet.protocolVersion);
        });
        const messages: string[] = [];
        client.on('publish', (event) => {
          messages.push(`${event.detail.topic}:${new TextDecoder().decode(event.detail.payload)}`);
        });
        const send = (topic: string, payload: string) =>
          broker.sendPublish('cid', 0, topic, Mqtt.ProtocolVersion.MqttV5, new TextEncoder().encode(payload), Mqtt.QoS.AtMostOnce, false, false, {
            topicAlias: 1,
          });

        await client.connect();
        await send('topicA', '1st'); // registers the alias
        await send('', '2nd');
        await waitUntil(() => messages.length === 2, 'the messages on the first connection');
        await client.disconnect();

        // A topic alias is valid on one connection only. The broker of this test uses it without registering it again.
        await client.connect();
        await send('', '3rd'); // dropped, as any alias that is not registered
        await send('topicB', '4th');
        await send('', '5th');
        await waitUntil(() => messages.some((message) => message.endsWith('5th')), 'the messages on the second connection');
        assertEquals(messages, ['topicA:1st', 'topicA:2nd', 'topicB:4th', 'topicB:5th']);
      } finally {
        await client.disconnect({ force: true });
        await broker.destroy();
      }
    },
  );
}); // @connection state: topic aliases of the broker

Deno.test({ name: '@connection state: disconnect() while connecting', only: false }, async (context) => {
  await context.step(
    'disconnect({ force: true }) gives up a connect() that waits for CONNACK at once, and resolves',
    async () => {
      // Accepts the connection and never answers CONNECT.
      const server = new RawServer({ port: 1883 });
      const client = new MqttClient({ clientId: 'cid', logger: logger, connectTimeoutMS: 5000 });
      try {
        const events: string[] = [];
        client.on('closed', () => {
          events.push('closed');
        });

        const connecting = client.connect();
        const first = await server.connection(0);
        await waitUntil(() => first.received.length > 0, 'CONNECT');

        // Not after connectTimeoutMS, and not rejected with the error of connect().
        await settleWithin(client.disconnect({ force: true }), 'disconnect({ force: true })', 500);
        events.push('disconnect({ force: true }) resolved');

        // connect() fails, the connection is closed, and the client is offline.
        await assertRejects(() => settleWithin(connecting, 'connect()'), ClientErrors.ConnectionClosedError);
        assertEquals(events, ['closed', 'disconnect({ force: true }) resolved']);
        await settleWithin(first.closed, 'the connection');

        // It can connect again right away.
        const reconnecting = client.connect();
        const second = await server.connection(1);
        await waitUntil(() => second.received.length > 0, 'CONNECT on the second connection');
        await second.send(connackBytes());
        assertEquals((await settleWithin(reconnecting, 'the second connect()')).reasonCode, Mqtt.ReasonCode.Success);
      } finally {
        await client.disconnect({ force: true });
        await server.close();
      }
    },
  );

  await context.step(
    'disconnect({ force: true }) gives up a connect() whose connection is still being opened at once, and resolves',
    async () => {
      const connect = Deno.connect;
      try {
        // The TCP connection does not open, e.g. the broker's address does not answer.
        const { promise: opening, resolve: open } = Promise.withResolvers<Deno.TcpConn>();
        Deno.connect = (() => opening) as unknown as typeof Deno.connect;

        const client = new MqttClient({ clientId: 'cid', logger: logger, connectTimeoutMS: 5000 });
        const connecting = client.connect();
        await delay(50);

        await settleWithin(client.disconnect({ force: true }), 'disconnect({ force: true })', 500);
        await assertRejects(() => settleWithin(connecting, 'connect()'), ClientErrors.ConnectionClosedError);

        // The connection that opens later is closed.
        let lateConnectionClosed = false;
        open({ close: () => lateConnectionClosed = true } as unknown as Deno.TcpConn);
        await delay(0);
        assert(lateConnectionClosed);
      } finally {
        Deno.connect = connect;
      }
    },
  );

  await context.step(
    'disconnect() waits for connect(), and disconnect({ force: true }) called meanwhile gives up connect(): both resolve',
    async () => {
      // Accepts the connection and never answers CONNECT.
      const server = new RawServer({ port: 1883 });
      const client = new MqttClient({ clientId: 'cid', logger: logger, connectTimeoutMS: 5000 });
      try {
        const connecting = client.connect();
        const connection = await server.connection(0);
        await waitUntil(() => connection.received.length > 0, 'CONNECT');

        const disconnecting = client.disconnect();
        assertEquals(await stateOf(disconnecting, 100), 'pending');

        await settleWithin(client.disconnect({ force: true }), 'disconnect({ force: true })', 500);
        await settleWithin(disconnecting, 'disconnect()', 500);
        await assertRejects(() => settleWithin(connecting, 'connect()'), ClientErrors.ConnectionClosedError);
        // Nothing was sent after CONNECT.
        const connectLength = connection.received.length;
        await settleWithin(connection.closed, 'the connection');
        assertEquals(connection.received.length, connectLength);
      } finally {
        await client.disconnect({ force: true });
        await server.close();
      }
    },
  );

  await context.step(
    'disconnect() resolves when the connect() it waits for fails',
    async () => {
      // Accepts the connection and never answers CONNECT.
      const server = new RawServer({ port: 1883 });
      const client = new MqttClient({ clientId: 'cid', logger: logger, connectTimeoutMS: 300 });
      try {
        const connecting = client.connect();
        const connection = await server.connection(0);
        await waitUntil(() => connection.received.length > 0, 'CONNECT');

        // Not rejected with ConnectTimeoutError: the client is offline, which is what disconnect() is for.
        await settleWithin(client.disconnect(), 'disconnect()');
        await assertRejects(() => connecting, ClientErrors.ConnectTimeoutError);
      } finally {
        await client.disconnect({ force: true });
        await server.close();
      }
    },
  );
}); // @connection state: disconnect() while connecting
