import { Mqtt, MqttClient } from '@ymjacky/mqtt5';

const logger = (msg: string, ...args: unknown[]) => {
  console.log('[WillUser]', msg, ...args);
};
async function main() {
  const client = new MqttClient({
    url: new URL('mqtt://127.0.0.1:1883'),
    clientId: 'WillUser',
    clean: true,
    logger: logger,
    protocolVersion: Mqtt.ProtocolVersion.MqttV5,
    keepAlive: 60,
  });

  await client.connect({
    will: {
      topic: 'topicA',
      qos: Mqtt.QoS.AtLeastOnce,
      payload: 'will message',
      properties: { userProperties: [{ key: 'userProp1', val: 'userData1' }] },
    },
  });

  setTimeout(() => {
    client.disconnect({ force: true });
  }, 10 * 1000);
}

main();
