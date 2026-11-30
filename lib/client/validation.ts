/**
 * Checks of the values given to the client constructor, publish(), subscribe(), unsubscribe(), connect(), disconnect() and
 * auth(), done before anything is sent.
 * Only the values that are used are checked: MQTT 3.1.1 packets have no properties and no Retain Handling,
 * and MQTT 3.1.1 has no topic aliases, so they are not checked there.
 * The packet encoders check only the rules of the data types and of the field and property values, for every packet (e.g. a
 * UTF-8 Encoded String must not contain U+0000 or a lone surrogate, a QoS must be 0, 1 or 2, a Receive Maximum must not be 0),
 * and fail with
 * MqttPacketSerializeError, which does not tell where the wrong value is: a string is not named, and a property is named only
 * by its key (`messageExpiryInterval`, not `will.properties.messageExpiryInterval`). These checks come first and name it.
 * @module
 */

import * as Mqtt from '../mqtt/mod.ts';
import type * as MqttProperties from '../mqtt_properties/mod.ts';
import * as MqttUtils from '../mqtt_utils/mod.ts';
import { authReasonCodes } from '../mqtt_packets/field_values.ts';
import type { Subscription } from '../mqtt_packets/mod.ts';
import type { ClientOptions, ConnectOptions } from './client_types.ts';
import {
  InvalidArgumentError,
  InvalidPropertyError,
  InvalidTopicFilterError,
  InvalidTopicNameError,
  QoSNotSupportedError,
  RetainNotSupportedError,
  SharedSubscriptionsNotSupportedError,
  SubscriptionIdentifiersNotSupportedError,
  WildcardSubscriptionsNotSupportedError,
} from './error.ts';

const sharedSubscriptionPrefix = '$share/';

const maxTwoByteInteger = 0xFFFF;
const maxFourByteInteger = 0xFFFF_FFFF;
/** The maximum length in bytes of a UTF-8 Encoded String and of Binary Data: their length is a Two Byte Integer. */
const maxDataLength = 0xFFFF;

const textEncoder = new TextEncoder();

/** The length in bytes of a string encoded as UTF-8. */
function utf8Length(str: string): number {
  return textEncoder.encode(str).length;
}

/**
 * Whether the string has a lone surrogate. UTF-8 cannot encode it [MQTT-1.5.4-1]: TextEncoder would send U+FFFD in its place,
 * so the string that is sent would not be the one that was given.
 */
function hasLoneSurrogate(str: string): boolean {
  return MqttUtils.indexOfLoneSurrogate(str) !== -1;
}

/**
 * Checks that a string has no lone surrogate (see {@link hasLoneSurrogate}). The message tells where it is, but not the
 * string, which may be long or a credential.
 * @param name what the value is, used in the error message, e.g. `payload`.
 * @throws {InvalidArgumentError}
 */
function validateNoLoneSurrogate(str: string, name: string): void {
  const index = MqttUtils.indexOfLoneSurrogate(str);
  if (index !== -1) {
    throw new InvalidArgumentError(`${name} must not contain a lone surrogate, which UTF-8 cannot encode (found at index ${index})`);
  }
}

/** Whether the packets of the protocol version have properties and the other MQTT 5.0 fields. */
function isMqtt5(protocolVersion: Mqtt.ProtocolVersion): boolean {
  return protocolVersion > Mqtt.ProtocolVersion.MqttV3_1_1;
}

/**
 * Checks a value that must be 0, 1 or 2, e.g. a QoS or a Retain Handling.
 * @throws {InvalidArgumentError}
 */
function validateZeroToTwo(value: number, name: string): void {
  if (value !== 0 && value !== 1 && value !== 2) {
    throw new InvalidArgumentError(`${name} must be 0, 1 or 2 (got ${value})`);
  }
}

/**
 * Checks a Topic Name: at least one character, at most 65,535 bytes, no U+0000, no lone surrogate and no wildcard characters
 * ([MQTT-4.7.3-1], [MQTT-4.7.3-2], [MQTT-4.7.3-3], [MQTT-1.5.4-1], [MQTT-3.3.2-2]).
 * @param topic the Topic Name to check.
 * @param name what the value is, used in the error message, e.g. `topic`.
 * @throws {InvalidTopicNameError}
 */
export function validateTopicName(topic: string, name: string): void {
  if (topic.length === 0) {
    throw new InvalidTopicNameError(`${name} must be at least one character long`);
  }
  if (utf8Length(topic) > maxDataLength) {
    throw new InvalidTopicNameError(`${name} must be at most ${maxDataLength} bytes long in UTF-8`);
  }
  if (topic.includes('\u0000')) {
    throw new InvalidTopicNameError(`${name} ${JSON.stringify(topic)} must not contain U+0000`);
  }
  if (hasLoneSurrogate(topic)) {
    throw new InvalidTopicNameError(`${name} ${JSON.stringify(topic)} must not contain a lone surrogate, which UTF-8 cannot encode`);
  }
  if (topic.includes('+') || topic.includes('#')) {
    throw new InvalidTopicNameError(`${name} ${JSON.stringify(topic)} must not contain the wildcard characters + and #`);
  }
}

/** Whether the Topic Filter is a Shared Subscription. `$share` is special in MQTT 5.0 only. */
function isSharedSubscription(topicFilter: string, protocolVersion: Mqtt.ProtocolVersion): boolean {
  return isMqtt5(protocolVersion) && topicFilter.startsWith(sharedSubscriptionPrefix);
}

/**
 * Checks the wildcard characters of a Topic Filter: `#` only as the whole last level and `+` only as a whole level
 * ([MQTT-4.7.1-1], [MQTT-4.7.1-2]).
 */
function validateWildcards(topicFilter: string, quoted: string): void {
  const levels = topicFilter.split('/');
  levels.forEach((level, i) => {
    if (level.includes('#') && (level !== '#' || i !== levels.length - 1)) {
      throw new InvalidTopicFilterError(`${quoted}: # must be the whole last level`);
    }
    if (level.includes('+') && level !== '+') {
      throw new InvalidTopicFilterError(`${quoted}: + must be a whole level`);
    }
  });
}

/**
 * Checks a Topic Filter: at least one character, at most 65,535 bytes, no U+0000, no lone surrogate and the rules of
 * {@link validateWildcards} ([MQTT-4.7.3-1], [MQTT-4.7.3-3], [MQTT-4.7.3-2], [MQTT-1.5.4-1]).
 * In MQTT 5.0, a filter that starts with `$share/` must have the form `$share/{ShareName}/{filter}`,
 * where ShareName is at least one character and contains no `/`, `+` or `#` ([MQTT-4.8.2-1], [MQTT-4.8.2-2]).
 * @throws {InvalidTopicFilterError}
 */
export function validateTopicFilter(topicFilter: string, protocolVersion: Mqtt.ProtocolVersion): void {
  if (topicFilter.length === 0) {
    throw new InvalidTopicFilterError('a topic filter must be at least one character long');
  }
  if (utf8Length(topicFilter) > maxDataLength) {
    throw new InvalidTopicFilterError(`a topic filter must be at most ${maxDataLength} bytes long in UTF-8`);
  }
  const quoted = JSON.stringify(topicFilter);
  if (topicFilter.includes('\u0000')) {
    throw new InvalidTopicFilterError(`${quoted} must not contain U+0000`);
  }
  if (hasLoneSurrogate(topicFilter)) {
    throw new InvalidTopicFilterError(`${quoted} must not contain a lone surrogate, which UTF-8 cannot encode`);
  }
  if (!isSharedSubscription(topicFilter, protocolVersion)) {
    validateWildcards(topicFilter, quoted);
    return;
  }

  const rest = topicFilter.slice(sharedSubscriptionPrefix.length);
  const slash = rest.indexOf('/');
  if (slash <= 0) {
    throw new InvalidTopicFilterError(`${quoted}: a shared subscription must have the form $share/{ShareName}/{filter}`);
  }
  const shareName = rest.slice(0, slash);
  if (shareName.includes('+') || shareName.includes('#')) {
    throw new InvalidTopicFilterError(`${quoted}: ShareName must not contain + or #`);
  }
  const filter = rest.slice(slash + 1);
  if (filter.length === 0) {
    throw new InvalidTopicFilterError(`${quoted}: the topic filter after $share/{ShareName}/ must be at least one character long`);
  }
  validateWildcards(filter, quoted);
}

/** Checks one property value. `name` is the property's path, used in the error message. */
type PropertyRule = (value: unknown, name: string) => void;

/** Whether the value is an integer from `min` to `max`. NaN, Infinity and values that are not numbers are not. */
function isIntegerIn(value: unknown, min: number, max: number): boolean {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}

/** An integer from `min` to `max`. */
function integerIn(min: number, max: number): PropertyRule {
  return (value, name) => {
    if (!isIntegerIn(value, min, max)) {
      throw new InvalidPropertyError(`${name} must be an integer from ${min} to ${max} (got ${value})`);
    }
  };
}

/** A UTF-8 Encoded String: at most 65,535 bytes, no U+0000 and no lone surrogate ([MQTT-1.5.4-1], [MQTT-1.5.4-2]). */
const utf8String: PropertyRule = (value, name) => {
  if (typeof value !== 'string') {
    throw new InvalidPropertyError(`${name} must be a string`);
  }
  if (utf8Length(value) > maxDataLength) {
    throw new InvalidPropertyError(`${name} must be at most ${maxDataLength} bytes long in UTF-8`);
  }
  if (value.includes('\u0000')) {
    throw new InvalidPropertyError(`${name} ${JSON.stringify(value)} must not contain U+0000`);
  }
  if (hasLoneSurrogate(value)) {
    throw new InvalidPropertyError(`${name} ${JSON.stringify(value)} must not contain a lone surrogate, which UTF-8 cannot encode`);
  }
};

/** Binary Data: a Uint8Array of at most 65,535 bytes. */
const binaryData: PropertyRule = (value, name) => {
  if (!(value instanceof Uint8Array)) {
    throw new InvalidPropertyError(`${name} must be a Uint8Array`);
  }
  if (value.length > maxDataLength) {
    throw new InvalidPropertyError(`${name} must be at most ${maxDataLength} bytes long (got ${value.length})`);
  }
};

/** User Properties: UTF-8 String Pairs. */
const userProperties: PropertyRule = (value, name) => {
  if (!Array.isArray(value)) {
    throw new InvalidPropertyError(`${name} must be an array of { key, val }`);
  }
  value.forEach((pair, i) => {
    utf8String(pair?.key, `${name}[${i}].key`);
    utf8String(pair?.val, `${name}[${i}].val`);
  });
};

/** A Response Topic is a Topic Name. */
const responseTopic: PropertyRule = (value, name) => {
  if (typeof value !== 'string') {
    throw new InvalidPropertyError(`${name} must be a string`);
  }
  validateTopicName(value, name);
};

/**
 * The rules of the properties a client sends. A property without a rule (e.g. a boolean, which is encoded as 0 or 1)
 * is not checked.
 */
const propertyRules: Partial<Record<keyof MqttProperties.Properties, PropertyRule>> = {
  payloadFormatIndicator: integerIn(0, 1), // id: 0x01
  messageExpiryInterval: integerIn(0, maxFourByteInteger), // id: 0x02
  contentType: utf8String, // id: 0x03
  responseTopic, // id: 0x08
  correlationData: binaryData, // id: 0x09
  subscriptionIdentifier: integerIn(1, MqttUtils.maxVariableByteInteger), // id: 0x0B
  sessionExpiryInterval: integerIn(0, maxFourByteInteger), // id: 0x11
  authenticationMethod: utf8String, // id: 0x15
  authenticationData: binaryData, // id: 0x16
  willDelayInterval: integerIn(0, maxFourByteInteger), // id: 0x18
  serverReference: utf8String, // id: 0x1C
  reasonString: utf8String, // id: 0x1F
  receiveMaximum: integerIn(1, maxTwoByteInteger), // id: 0x21, 0 is a Protocol Error
  topicAliasMaximum: integerIn(0, maxTwoByteInteger), // id: 0x22
  userProperties, // id: 0x26
  maximumPacketSize: integerIn(1, maxFourByteInteger), // id: 0x27, 0 is a Protocol Error
};

/**
 * Checks MQTT 5.0 properties. A Response Topic must be a valid Topic Name.
 * @param name the path of the properties, used in the error message, e.g. `properties`.
 * @throws {InvalidPropertyError}
 * @throws {InvalidTopicNameError} if the Response Topic is not a valid Topic Name.
 */
export function validateProperties(properties: object | undefined, name: string): void {
  if (typeof properties === 'undefined') {
    return;
  }
  for (const [key, value] of Object.entries(properties)) {
    const rule = propertyRules[key as keyof MqttProperties.Properties];
    if (rule && typeof value !== 'undefined') {
      rule(value, `${name}.${key}`);
    }
  }
}

/**
 * Checks the topic, payload, QoS, DUP flag and properties of publish(). `qos` and `dup` are the values that are sent.
 * The topic is the one given by the caller, before topic alias resolution.
 * @throws {InvalidTopicNameError}
 * @throws {InvalidArgumentError}
 * @throws {InvalidPropertyError}
 */
export function validatePublish(
  topic: string,
  payload: string | Uint8Array,
  qos: number,
  dup: boolean,
  properties: MqttProperties.UserPublishProperties | undefined,
  protocolVersion: Mqtt.ProtocolVersion,
): void {
  validateTopicName(topic, 'topic');
  if (typeof payload === 'string') {
    // A Uint8Array is sent as it is: a payload may be any bytes. A string is encoded as UTF-8, which cannot encode a lone
    // surrogate: TextEncoder would send U+FFFD in its place, so the subscribers would not get the string that was given.
    validateNoLoneSurrogate(payload, 'payload');
  } else if (!(payload instanceof Uint8Array)) {
    // Another value, e.g. from JavaScript, would be copied with new Uint8Array() and sent as other bytes: a number as that
    // many zero bytes, an object as an empty payload.
    throw new InvalidArgumentError('payload must be a string or a Uint8Array');
  }
  validateZeroToTwo(qos, 'qos');
  if (dup && qos === Mqtt.QoS.AtMostOnce) {
    // [MQTT-3.3.1-2]
    throw new InvalidArgumentError('dup must be false for QoS 0');
  }
  if (isMqtt5(protocolVersion)) {
    validateProperties(properties, 'properties');
  }
}

/**
 * What the broker accepts from the client on a connection, as it said in CONNACK. The broker treats what it does not
 * accept as a Protocol Error and closes the connection.
 */
export type BrokerCapabilities = {
  /** The Maximum QoS of CONNACK. Every QoS level is supported if undefined. */
  maximumQoS?: Mqtt.QoS;
  /** The Retain Available of CONNACK: whether retained messages are supported. */
  retainAvailable: boolean;
  /** The Wildcard Subscription Available of CONNACK: whether topic filters with `+` or `#` are supported. */
  wildcardSubscriptionAvailable: boolean;
  /** The Subscription Identifiers Available of CONNACK: whether Subscription Identifiers are supported. */
  subscriptionIdentifiersAvailable: boolean;
  /** The Shared Subscription Available of CONNACK: whether `$share/...` subscriptions are supported. */
  sharedSubscriptionAvailable: boolean;
};

/** What a broker that restricts nothing accepts: before CONNACK, with MQTT 3.1.1, and for a CONNACK without these properties. */
export const unrestrictedBroker: Readonly<BrokerCapabilities> = {
  retainAvailable: true,
  wildcardSubscriptionAvailable: true,
  subscriptionIdentifiersAvailable: true,
  sharedSubscriptionAvailable: true,
};

/** The capabilities of the broker from the properties of its CONNACK. An absent property means that it is supported. */
export function brokerCapabilitiesOf(properties: MqttProperties.ConnackProperties | undefined): BrokerCapabilities {
  return {
    maximumQoS: properties?.maximumQoS,
    retainAvailable: properties?.retainAvailable ?? true,
    wildcardSubscriptionAvailable: properties?.wildcardSubscriptionAvailable ?? true,
    subscriptionIdentifiersAvailable: properties?.subscriptionIdentifiersAvailable ?? true,
    sharedSubscriptionAvailable: properties?.sharedSubscriptionAvailable ?? true,
  };
}

/**
 * Checks that the broker accepts the QoS and the Retain flag of a PUBLISH.
 * @param qos the QoS that is sent.
 * @param retain the Retain flag that is sent.
 * @throws {QoSNotSupportedError} if `qos` is higher than the Maximum QoS [MQTT-3.2.2-11].
 * @throws {RetainNotSupportedError} if `retain` is true and retained messages are not supported [MQTT-3.2.2-14].
 */
export function validatePublishCapabilities(qos: number, retain: boolean, capabilities: BrokerCapabilities): void {
  if (capabilities.maximumQoS !== undefined && qos > capabilities.maximumQoS) {
    throw new QoSNotSupportedError(qos, capabilities.maximumQoS);
  }
  if (retain && !capabilities.retainAvailable) {
    throw new RetainNotSupportedError();
  }
}

/**
 * Checks that the broker supports what the subscriptions and properties of a SUBSCRIBE use: wildcards, shared subscriptions
 * and a Subscription Identifier (MQTT 5.0 3.2.2.3.11 to 3.2.2.3.13). The Topic Filters are valid: see {@link validateSubscribe}.
 * @throws {WildcardSubscriptionsNotSupportedError}
 * @throws {SharedSubscriptionsNotSupportedError}
 * @throws {SubscriptionIdentifiersNotSupportedError}
 */
export function validateSubscribeCapabilities(
  subscriptions: Subscription[],
  properties: MqttProperties.SubscribeProperties | undefined,
  capabilities: BrokerCapabilities,
): void {
  for (const { topicFilter } of subscriptions) {
    if (!capabilities.sharedSubscriptionAvailable && topicFilter.startsWith(sharedSubscriptionPrefix)) {
      throw new SharedSubscriptionsNotSupportedError(topicFilter);
    }
    if (!capabilities.wildcardSubscriptionAvailable && (topicFilter.includes('+') || topicFilter.includes('#'))) {
      throw new WildcardSubscriptionsNotSupportedError(topicFilter);
    }
  }
  if (!capabilities.subscriptionIdentifiersAvailable && typeof properties?.subscriptionIdentifier !== 'undefined') {
    throw new SubscriptionIdentifiersNotSupportedError();
  }
}

/**
 * Checks the subscriptions and properties of subscribe(). `subscriptions` hold the QoS that is sent.
 * @throws {InvalidTopicFilterError}
 * @throws {InvalidArgumentError}
 * @throws {InvalidPropertyError}
 */
export function validateSubscribe(
  subscriptions: Subscription[],
  properties: MqttProperties.SubscribeProperties | undefined,
  protocolVersion: Mqtt.ProtocolVersion,
): void {
  if (subscriptions.length === 0) {
    // [MQTT-3.8.3-2]
    throw new InvalidArgumentError('subscribe() needs at least one topic filter');
  }

  for (const sub of subscriptions) {
    validateTopicFilter(sub.topicFilter, protocolVersion);
    const quoted = JSON.stringify(sub.topicFilter);
    validateZeroToTwo(sub.qos, `qos of ${quoted}`);
    if (isMqtt5(protocolVersion) && typeof sub.retainHandling !== 'undefined') {
      validateZeroToTwo(sub.retainHandling, `retainHandling of ${quoted}`);
    }
    if (sub.noLocal && isSharedSubscription(sub.topicFilter, protocolVersion)) {
      // [MQTT-3.8.3-4]
      throw new InvalidArgumentError(`noLocal must not be true for the shared subscription ${quoted}`);
    }
  }

  if (isMqtt5(protocolVersion)) {
    validateProperties(properties, 'properties');
  }
}

/**
 * Checks the topic filters and properties of unsubscribe().
 * @throws {InvalidTopicFilterError}
 * @throws {InvalidArgumentError}
 * @throws {InvalidPropertyError}
 */
export function validateUnsubscribe(
  topicFilters: string[],
  properties: MqttProperties.UnsubscribeProperties | undefined,
  protocolVersion: Mqtt.ProtocolVersion,
): void {
  if (topicFilters.length === 0) {
    // [MQTT-3.10.3-2]
    throw new InvalidArgumentError('unsubscribe() needs at least one topic filter');
  }
  for (const topicFilter of topicFilters) {
    validateTopicFilter(topicFilter, protocolVersion);
  }
  if (isMqtt5(protocolVersion)) {
    validateProperties(properties, 'properties');
  }
}

/**
 * How publish(), disconnect(), subscribe() and unsubscribe() take their options since 0.3.0, for the messages of
 * {@link validateOptionsArgument}: the number of their arguments, the options object, and the keys that the options did not
 * have and the arguments before 0.3.0 had at the top.
 */
const optionsArguments: Record<
  'publish' | 'disconnect' | 'subscribe' | 'unsubscribe',
  { readonly arguments: number; readonly usage: string; readonly oldKeys: readonly string[] }
> = {
  publish: { arguments: 3, usage: '{ qos, retain, dup, properties }', oldKeys: [] },
  disconnect: { arguments: 1, usage: '{ force, reasonCode, properties }', oldKeys: [] },
  subscribe: { arguments: 2, usage: '{ qos, noLocal, retainAsPublished, retainHandling, properties }', oldKeys: [] },
  // Before 0.3.0, the second argument of unsubscribe() was the UNSUBSCRIBE properties, whose only property is userProperties.
  unsubscribe: { arguments: 2, usage: '{ properties }', oldKeys: ['userProperties'] },
};

/**
 * Checks that publish(), disconnect(), subscribe() or unsubscribe() is called with its options as an object, as since 0.3.0.
 * Before, they took them as separate arguments, e.g. `disconnect(true)`, `subscribe('topicA', 1)`, the properties of
 * publish() as a fourth argument, or those of unsubscribe() as its second one. Called that way from JavaScript, which has no
 * type check, they would send something else without an error: e.g. `disconnect(true)` would send DISCONNECT, and the broker
 * would discard the will message.
 * @param method the method.
 * @param options its options argument.
 * @param argumentCount the number of arguments it was called with (`arguments.length`).
 * @throws {InvalidArgumentError} if `options` is neither undefined nor an object, more arguments are given, or `options` has a
 * key that the arguments before 0.3.0 had at the top (`userProperties` for unsubscribe()).
 */
export function validateOptionsArgument(method: keyof typeof optionsArguments, options: unknown, argumentCount: number): void {
  const { arguments: maximum, usage, oldKeys } = optionsArguments[method];
  if (options !== undefined && (typeof options !== 'object' || options === null || Array.isArray(options))) {
    throw new InvalidArgumentError(`${method}() takes its options as an object: ${usage} (got ${String(options)})`);
  }
  if (argumentCount > maximum) {
    throw new InvalidArgumentError(
      `${method}() takes at most ${maximum} argument${maximum === 1 ? '' : 's'} (got ${argumentCount}): pass the options as an object: ${usage}`,
    );
  }
  if (typeof options === 'object' && options !== null) {
    const oldKey = oldKeys.find((key) => key in options);
    if (oldKey !== undefined) {
      throw new InvalidArgumentError(`${method}() takes the properties as options.properties: ${usage} (got ${oldKey} in the options)`);
    }
  }
}

/**
 * Checks an option of the client constructor that is a UTF-8 Encoded String in CONNECT: at most 65,535 bytes in UTF-8, no
 * U+0000 and no lone surrogate ([MQTT-1.5.4-1], [MQTT-1.5.4-2]). The message does not tell the value, which may be a
 * credential.
 * @param name the name of the option, used in the error message, e.g. `clientId`.
 * @throws {InvalidArgumentError}
 */
function validateUtf8EncodedStringOption(value: unknown, name: string): void {
  if (typeof value !== 'string') {
    throw new InvalidArgumentError(`${name} must be a string`);
  }
  const length = utf8Length(value);
  if (length > maxDataLength) {
    throw new InvalidArgumentError(`${name} must be at most ${maxDataLength} bytes long in UTF-8 (got ${length})`);
  }
  if (value.includes('\u0000')) {
    throw new InvalidArgumentError(`${name} must not contain U+0000`);
  }
  validateNoLoneSurrogate(value, name);
}

/**
 * Checks a value that is Binary Data in CONNECT, the `password` option or the Will Payload: a string or a Uint8Array of at
 * most 65,535 bytes. A string is sent as its UTF-8 bytes, so U+0000 is allowed, but a lone surrogate is not. Another value,
 * e.g. from JavaScript, would be sent as other bytes. The message does not tell the value, which may be a credential.
 * @param name the name of the value, used in the error message, e.g. `password`.
 * @throws {InvalidArgumentError}
 */
function validateBinaryData(value: unknown, name: string): void {
  if (typeof value === 'string') {
    const length = utf8Length(value);
    if (length > maxDataLength) {
      throw new InvalidArgumentError(`${name} must be at most ${maxDataLength} bytes long in UTF-8 (got ${length})`);
    }
    validateNoLoneSurrogate(value, name);
    return;
  }
  if (!(value instanceof Uint8Array)) {
    throw new InvalidArgumentError(`${name} must be a string or a Uint8Array`);
  }
  if (value.length > maxDataLength) {
    throw new InvalidArgumentError(`${name} must be at most ${maxDataLength} bytes long (got ${value.length})`);
  }
}

/**
 * Checks the options of the client constructor that MQTT limits:
 * - `protocolVersion`: `Mqtt.ProtocolVersion.MqttV3_1_1` (4) or `Mqtt.ProtocolVersion.MqttV5` (5). CONNECT would carry another
 *   value as its Protocol Level, which the broker refuses, and the other packets would be encoded as one of the two.
 * - The Two Byte Integers: `keepAlive` (the Keep Alive of CONNECT), and, in MQTT 5.0, `incomingTopicAliasMaximum` (the
 *   Topic Alias Maximum of CONNECT) and `outgoingTopicAliasMaximum` (the largest Topic Alias to send). They must be integers
 *   from 0 to 65,535, the values a Two Byte Integer can hold: another value would not reach the broker as it is (e.g. a
 *   Keep Alive of 70,000 would be sent as 4,464).
 * - The UTF-8 Encoded Strings of CONNECT: `clientId` and `username` (see {@link validateUtf8EncodedStringOption}).
 * - The Binary Data of CONNECT: `password` (see {@link validateBinaryData}).
 *
 * The encoder of CONNECT would reject the same strings, but only in connect(), and without telling which value is wrong.
 * @throws {InvalidArgumentError}
 */
export function validateClientOptions(options: ClientOptions | undefined, protocolVersion: Mqtt.ProtocolVersion): void {
  if (protocolVersion !== Mqtt.ProtocolVersion.MqttV3_1_1 && protocolVersion !== Mqtt.ProtocolVersion.MqttV5) {
    throw new InvalidArgumentError(`protocolVersion must be 4 (MQTT 3.1.1) or 5 (MQTT 5.0) (got ${protocolVersion})`);
  }
  const names = isMqtt5(protocolVersion) ? ['keepAlive', 'outgoingTopicAliasMaximum', 'incomingTopicAliasMaximum'] as const : ['keepAlive'] as const;
  for (const name of names) {
    const value = options?.[name];
    if (typeof value !== 'undefined' && !isIntegerIn(value, 0, maxTwoByteInteger)) {
      throw new InvalidArgumentError(`${name} must be an integer from 0 to ${maxTwoByteInteger} (got ${value})`);
    }
  }
  if (typeof options?.clientId !== 'undefined') {
    validateUtf8EncodedStringOption(options.clientId, 'clientId');
  }
  if (typeof options?.username !== 'undefined') {
    validateUtf8EncodedStringOption(options.username, 'username');
  }
  if (typeof options?.password !== 'undefined') {
    validateBinaryData(options.password, 'password');
  }
}

/**
 * Checks the options of connect(): the CONNECT properties and the Will.
 * The Will is an object, or null for no Will. The Will Topic is a Topic Name, the Will QoS is 0, 1 or 2 and the Will Payload
 * is Binary Data (see {@link validateBinaryData}).
 * @throws {InvalidTopicNameError}
 * @throws {InvalidArgumentError}
 * @throws {InvalidPropertyError}
 */
export function validateConnect(options: ConnectOptions | undefined, protocolVersion: Mqtt.ProtocolVersion): void {
  const mqtt5 = isMqtt5(protocolVersion);
  if (mqtt5) {
    validateProperties(options?.properties, 'properties');
  }

  const will = options?.will;
  if (will === undefined || will === null) {
    return;
  }
  // Another value, e.g. `false` from JavaScript, is neither a will message nor null, which stops sending the kept one.
  if (typeof will !== 'object' || Array.isArray(will)) {
    throw new InvalidArgumentError(`will must be an object, or null to send no will message (got ${String(will)})`);
  }
  validateTopicName(will.topic, 'will.topic');
  if (typeof will.qos !== 'undefined') {
    validateZeroToTwo(will.qos, 'will.qos');
  }
  if (typeof will.payload !== 'undefined') {
    validateBinaryData(will.payload, 'will.payload');
  }
  if (mqtt5) {
    validateProperties(will.properties, 'will.properties');
  }
}

/**
 * Checks the properties of disconnect() (MQTT 5.0; MQTT 3.1.1 DISCONNECT has none, so they are not sent there).
 * A Session Expiry Interval other than 0 cannot be set when the Session Expiry Interval of CONNECT was 0 or absent:
 * the broker would not treat the DISCONNECT as valid, and would publish the Will Message (MQTT 5.0 3.14.2.2.2).
 * The rule is about the value the client sent in CONNECT, also when the broker uses another one (CONNACK).
 * @param connectProperties the properties of the CONNECT of the current connection.
 * @throws {InvalidPropertyError}
 */
export function validateDisconnect(
  properties: MqttProperties.DisconnectProperties | undefined,
  connectProperties: MqttProperties.ConnectProperties | undefined,
  protocolVersion: Mqtt.ProtocolVersion,
): void {
  if (!isMqtt5(protocolVersion)) {
    return;
  }
  validateProperties(properties, 'properties');
  const sessionExpiryInterval = properties?.sessionExpiryInterval;
  if (sessionExpiryInterval !== undefined && sessionExpiryInterval !== 0 && !connectProperties?.sessionExpiryInterval) {
    throw new InvalidPropertyError(
      `properties.sessionExpiryInterval must be 0 or absent, as the Session Expiry Interval of CONNECT was 0 or absent (got ${sessionExpiryInterval})`,
    );
  }
}

/**
 * Checks the Reason Code and the properties of auth() (MQTT 5.0: auth() rejects before with MQTT 3.1.1, which has no AUTH).
 * AUTH can carry only 0x00 (Success), 0x18 (Continue authentication) and 0x19 (Re-authenticate) [MQTT-3.15.2-1]. The type of
 * the argument is `Mqtt.ReasonCode`, which also has the codes of the other packets.
 * @throws {InvalidArgumentError} if the Reason Code is not one of them.
 * @throws {InvalidPropertyError} if a property is invalid.
 */
export function validateAuth(reasonCode: number | undefined, properties: MqttProperties.AuthProperties | undefined): void {
  if (reasonCode !== undefined && !authReasonCodes.has(reasonCode)) {
    throw new InvalidArgumentError(
      `reasonCode must be 0x00 (Success), 0x18 (Continue authentication) or 0x19 (Re-authenticate) (got ${reasonCode})`,
    );
  }
  validateProperties(properties, 'properties');
}
