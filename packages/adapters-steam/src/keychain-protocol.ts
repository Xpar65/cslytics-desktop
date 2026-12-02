import { Buffer } from 'node:buffer';
import { createRequire } from 'node:module';

// The same loading rule as `in-game-store-protocol.ts`: protobufjs is CommonJS with named typings.
const require = createRequire(import.meta.url);
const protobuf = require('protobufjs') as typeof import('protobufjs');

/**
 * The Game Coordinator messages a charm rides on, defined in code.
 *
 * `globaloffensive` ships `CMsgApplySticker` a generation behind: nine fields, without
 * `sticker_offset_z` (10) and `sticker_wear_target` (11), which Valve added with charms. It has no
 * `CSOAccountKeychainRemoveToolCharges` at all, and it routes only object type 1 (items) out of the
 * object cache, so the charge counter never reaches a listener. These few messages with their wire
 * numbers written out are what the adapter and the probe share.
 *
 * Ids and layouts: Valve's `econ_gcmessages.proto`, `base_gcmessages.proto`,
 * `gcsdk_gcmessages.proto` and `cstrike15_gcmessages.proto`, read 2026-11-22. What each message
 * does, and how sure that is, is in the shared corpus (`cs2-gc.keychain.*`).
 */
export const KEYCHAIN_MSG = {
  SOCreate: 21,
  SOUpdate: 22,
  SODestroy: 23,
  SOCacheSubscribed: 24,
  SOUpdateMultiple: 26,
  UseItemRequest: 1025,
  UseItemResponse: 1026,
  ApplySticker: 1086,
  ItemCustomizationNotification: 1090,
  ClientWelcome: 4004
} as const;

/** `EGCItemCustomizationNotification` codes for a charm going on and coming off. */
export const NOTIFY_APPLY_KEYCHAIN = 1091;
export const NOTIFY_REMOVE_KEYCHAIN = 1092;

/** Object-cache type ids: 1 is `CSOEconItem`, 15 is the account's charm-detachment charges. */
export const SO_TYPE_ECON_ITEM = 1;
export const SO_TYPE_KEYCHAIN_REMOVE_TOOL_CHARGES = 15;

/** Item definitions: a charm, the charge the game shows as an item, and the pack the store sells. */
export const KEYCHAIN_DEF_INDEX = 1355;
export const REMOVE_KEYCHAIN_TOOL_DEF_INDEX = 65;
export const REMOVE_KEYCHAIN_TOOL_PACK_DEF_INDEX = 4950;
/** The price sheet's key for the pack (`items_game` internal name). */
export const REMOVE_KEYCHAIN_TOOL_PACK_STORE_KEY = 'Remove Keychain Tool Pack';

/** Econ attributes of the one charm slot a weapon has. */
export const ATTR_KEYCHAIN_ID = 299;
export const ATTR_KEYCHAIN_OFFSET_X = 300;
export const ATTR_KEYCHAIN_OFFSET_Y = 301;
export const ATTR_KEYCHAIN_OFFSET_Z = 302;
export const ATTR_KEYCHAIN_SEED = 306;
export const ATTR_KEYCHAIN_HIGHLIGHT = 314;
export const ATTR_KEYCHAIN_STICKER = 321;
export const ATTR_ITEMS_COUNT = 270;

/**
 * An item id the game makes up for an item that is not in the inventory: the high nibble `0xF`,
 * the paint index in bits 16 and up, the definition index in the low 16 bits. The client calls it
 * a faux item id (`InventoryAPI.GetFauxItemIDFromDefAndPaintIndex`).
 */
export function fauxItemId(defIndex: number, paintIndex = 0): string {
  return ((0xf000000000000000n) | (BigInt(paintIndex >>> 0) << 16n) | BigInt(defIndex >>> 0)).toString();
}

/**
 * The tool a detach names: the made-up id of the detachment charge's definition. A charge is a
 * count on the account, not an item, so this id is the only way to name one.
 */
export const REMOVE_KEYCHAIN_TOOL_ITEM_ID = fauxItemId(REMOVE_KEYCHAIN_TOOL_DEF_INDEX);

type FieldSpec = readonly [name: string, id: number, type: string, rule?: 'repeated'];

const root = new protobuf.Root();

function define(name: string, fields: readonly FieldSpec[]): protobuf.Type {
  const type = new protobuf.Type(name);
  for (const [fieldName, id, fieldType, rule] of fields) type.add(new protobuf.Field(fieldName, id, fieldType, rule));
  root.add(type);
  return type;
}

const ApplySticker = define('CMsgApplySticker', [
  ['sticker_item_id', 1, 'uint64'],
  ['item_item_id', 2, 'uint64'],
  ['sticker_slot', 3, 'uint32'],
  ['baseitem_defidx', 4, 'uint32'],
  ['sticker_wear', 5, 'float'],
  ['sticker_rotation', 6, 'float'],
  ['sticker_scale', 7, 'float'],
  ['sticker_offset_x', 8, 'float'],
  ['sticker_offset_y', 9, 'float'],
  ['sticker_offset_z', 10, 'float'],
  ['sticker_wear_target', 11, 'float']
]);

const UseItem = define('CMsgUseItem', [
  ['item_id', 1, 'uint64'],
  ['target_steam_id', 2, 'fixed64'],
  ['gift__potential_targets', 3, 'uint32', 'repeated'],
  ['initiator_steam_id', 5, 'fixed64']
]);

const ItemCustomizationNotification = define('CMsgGCItemCustomizationNotification', [
  ['item_id', 1, 'uint64', 'repeated'],
  ['request', 2, 'uint32'],
  ['extra_data', 3, 'uint64', 'repeated']
]);

const KeychainRemoveToolCharges = define('CSOAccountKeychainRemoveToolCharges', [['charges', 1, 'uint32']]);

define('CMsgSOIDOwner', [['type', 1, 'uint32'], ['id', 2, 'uint64']]);

const SOSingleObject = define('CMsgSOSingleObject', [
  ['type_id', 2, 'int32'],
  ['object_data', 3, 'bytes'],
  ['version', 4, 'fixed64'],
  ['owner_soid', 5, 'CMsgSOIDOwner']
]);

define('CMsgSOMultipleObjects_SingleObject', [['type_id', 1, 'int32'], ['object_data', 2, 'bytes']]);

const SOMultipleObjects = define('CMsgSOMultipleObjects', [
  ['objects_modified', 2, 'CMsgSOMultipleObjects_SingleObject', 'repeated'],
  ['version', 3, 'fixed64'],
  ['owner_soid', 6, 'CMsgSOIDOwner']
]);

define('CMsgSOCacheSubscribed_SubscribedType', [['type_id', 1, 'int32'], ['object_data', 2, 'bytes', 'repeated']]);

const SOCacheSubscribed = define('CMsgSOCacheSubscribed', [
  ['objects', 2, 'CMsgSOCacheSubscribed_SubscribedType', 'repeated'],
  ['version', 3, 'fixed64'],
  ['owner_soid', 4, 'CMsgSOIDOwner']
]);

/** Only the welcome's object caches; protobuf decoding skips the fields this leaves out. */
const ClientWelcomeCaches = define('CMsgClientWelcomeCaches', [
  ['outofdate_subscribed_caches', 3, 'CMsgSOCacheSubscribed', 'repeated']
]);

const TO_OBJECT = { longs: String, defaults: true, arrays: true } as const;

function decode<T>(type: protobuf.Type, payload: Uint8Array): T {
  return type.toObject(type.decode(payload), TO_OBJECT) as T;
}

/**
 * A field the caller did not name is left off the wire; one it named is written even at zero.
 * These are proto2 messages, where a present zero and an absent field are different things to
 * the reader.
 */
function named(value: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(value)) {
    if (field === null || field === undefined) continue;
    out[key] = field;
  }
  return out;
}

export type ApplyStickerBody = {
  /** The sticker, patch or charm being applied; or a faux item id that names a tool-less action. */
  stickerItemId?: string;
  /** The item it goes on, or comes off. */
  itemItemId: string;
  stickerSlot?: number;
  baseitemDefidx?: number;
  stickerWear?: number;
  stickerRotation?: number;
  stickerScale?: number;
  stickerOffsetX?: number;
  stickerOffsetY?: number;
  stickerOffsetZ?: number;
  stickerWearTarget?: number;
};

export function encodeApplySticker(body: ApplyStickerBody): Buffer {
  return Buffer.from(ApplySticker.encode(ApplySticker.fromObject(named({
    sticker_item_id: body.stickerItemId,
    item_item_id: body.itemItemId,
    sticker_slot: body.stickerSlot,
    baseitem_defidx: body.baseitemDefidx,
    sticker_wear: body.stickerWear,
    sticker_rotation: body.stickerRotation,
    sticker_scale: body.stickerScale,
    sticker_offset_x: body.stickerOffsetX,
    sticker_offset_y: body.stickerOffsetY,
    sticker_offset_z: body.stickerOffsetZ,
    sticker_wear_target: body.stickerWearTarget
  }))).finish());
}

export function decodeApplySticker(payload: Uint8Array): Record<string, unknown> {
  return decode<Record<string, unknown>>(ApplySticker, payload);
}

export function encodeUseItem(itemId: string): Buffer {
  return Buffer.from(UseItem.encode(UseItem.fromObject({ item_id: itemId })).finish());
}

export type ItemCustomizationNotificationBody = { item_id: string[]; request: number; extra_data: string[] };

export function decodeItemCustomizationNotification(payload: Uint8Array): ItemCustomizationNotificationBody {
  return decode<ItemCustomizationNotificationBody>(ItemCustomizationNotification, payload);
}

/** The charge counter object. An account that never held a charge may have no such object. */
export function decodeKeychainRemoveToolCharges(objectData: Uint8Array): number {
  return decode<{ charges: number }>(KeychainRemoveToolCharges, objectData).charges;
}

export type SoObject = { typeId: number; objectData: Buffer };

export function decodeSoSingleObject(payload: Uint8Array): SoObject {
  const body = decode<{ type_id: number; object_data: Uint8Array }>(SOSingleObject, payload);
  return { typeId: body.type_id, objectData: Buffer.from(body.object_data ?? new Uint8Array()) };
}

/** The objects one `SOUpdateMultiple` (26) changed. */
export function decodeSoMultipleObjects(payload: Uint8Array): SoObject[] {
  const body = decode<{ objects_modified: Array<{ type_id: number; object_data: Uint8Array }> }>(SOMultipleObjects, payload);
  return (body.objects_modified ?? []).map((row) => ({ typeId: row.type_id, objectData: Buffer.from(row.object_data ?? new Uint8Array()) }));
}

export type SoCacheType = { typeId: number; objects: Buffer[] };

function cacheTypes(cache: { objects?: Array<{ type_id: number; object_data: Uint8Array[] }> }): SoCacheType[] {
  return (cache.objects ?? []).map((row) => ({ typeId: row.type_id, objects: (row.object_data ?? []).map((data) => Buffer.from(data)) }));
}

/** Every object type of every cache a `ClientWelcome` (4004) carries. */
export function decodeWelcomeCaches(payload: Uint8Array): SoCacheType[] {
  const body = decode<{ outofdate_subscribed_caches: Array<{ objects: Array<{ type_id: number; object_data: Uint8Array[] }> }> }>(ClientWelcomeCaches, payload);
  return (body.outofdate_subscribed_caches ?? []).flatMap(cacheTypes);
}

/** The object types of one `SOCacheSubscribed` (24), which the GC may send in place of a welcome's caches. */
export function decodeSoCacheSubscribed(payload: Uint8Array): SoCacheType[] {
  return cacheTypes(decode<{ objects: Array<{ type_id: number; object_data: Uint8Array[] }> }>(SOCacheSubscribed, payload));
}
