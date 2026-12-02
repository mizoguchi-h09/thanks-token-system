//pocketbaseの残高をブロックチェーン上で取得して書き換え。

import 'dotenv/config';
import PocketBase from 'pocketbase';

const PB_BASE_URL = (process.env.POCKETBASE_URL || 'http://127.0.0.1:8081').replace(/\/$/, '');
const NODE_BASE_URL = (
  process.env.SYMBOL_NODE ||
  process.env.NODE_URL ||
  'http://127.0.0.1:3000'
).replace(/\/$/, '');

const MOSAIC_ID_GIVE = normalizeMosaicId(process.env.MOSAIC_ID_GIVE);
const MOSAIC_ID_POINT = normalizeMosaicId(process.env.MOSAIC_ID_POINT);
const DIVISIBILITY = Number(process.env.SYMBOL_MOSAIC_DIVISIBILITY || 6);

// 'raw'（最小単位: 例 554）または 'display'（表示単位: 例 0.000554）
const SYNC_UNIT = (process.env.SYNC_UNIT || 'raw').toLowerCase();
// true にすると PocketBase への実際の更新は行わず、変更予定のみ表示
const DRY_RUN = String(process.env.DRY_RUN || 'false').toLowerCase() === 'true';

const COLLECTION_NAME = 'discord_users';
const GIVE_BALANCE_FIELD = 'give_balance';
const POINT_BALANCE_FIELD = 'point_balance';
const ADDRESS_FIELD = 'symbolAddress';

const pb = new PocketBase(PB_BASE_URL);

function normalizeMosaicId(raw) {
  if (!raw) return '';
  return String(raw).replace(/^0x/i, '').trim().toUpperCase();
}

function normalizeAddress(raw) {
  if (!raw) return '';
  return String(raw).replace(/-/g, '').trim().toUpperCase();
}

function toDisplayNumber(rawAmountStr, divisibility = DIVISIBILITY) {
  const raw = BigInt(rawAmountStr || '0');
  const scale = 10n ** BigInt(divisibility);
  const whole = raw / scale;
  const frac = (raw % scale).toString().padStart(divisibility, '0').replace(/0+$/, '');
  return Number(frac ? `${whole}.${frac}` : whole.toString());
}

function toSyncValue(rawAmountStr) {
  if (SYNC_UNIT === 'display') {
    return toDisplayNumber(rawAmountStr);
  }
  // 最小単位（raw）で保存
  return Number(BigInt(rawAmountStr || '0'));
}

function getMosaicRawAmount(mosaics, mosaicIdHex) {
  if (!mosaicIdHex) return '0';
  const targetBigInt = BigInt(`0x${mosaicIdHex}`);
  const hit = mosaics.find((m) => {
    const cleanId = normalizeMosaicId(m.id);
    if (!cleanId) return false;
    return BigInt(`0x${cleanId}`) === targetBigInt;
  });
  return hit ? String(hit.amount) : '0';
}

async function getSymbolAccountMosaics(address) {
  const cleanAddr = normalizeAddress(address);
  if (!cleanAddr) {
    return { mosaics: [], notFoundOnChain: true };
  }

  const url = `${NODE_BASE_URL}/accounts/${cleanAddr}`;
  const res = await fetch(url);

  if (res.status === 404) {
    return { mosaics: [], notFoundOnChain: true };
  }
  if (!res.ok) {
    throw new Error(`Symbol Node HTTP ${res.status} (${cleanAddr}): ${await res.text()}`);
  }

  const data = await res.json();
  return {
    mosaics: data.account?.mosaics || [],
    notFoundOnChain: false,
  };
}

async function main() {
  console.log(
    `=== Symbol -> PocketBase 残高同期 (${DRY_RUN ? 'DRY RUN / 更新なし' : '本番更新'}) ===`
  );
  console.log(`Node: ${NODE_BASE_URL} | PB: ${PB_BASE_URL} | 単位: ${SYNC_UNIT}`);
  console.log(`対象ID -> give: ${MOSAIC_ID_GIVE || '未設定'} | point: ${MOSAIC_ID_POINT || '未設定'}\n`);

  const users = await pb.collection(COLLECTION_NAME).getFullList();

  let updatedCount = 0;
  let skippedCount = 0;

  for (const user of users) {
    const name = user.username || user.discord_username || user.discord_id || user.id;
    const rawAddr = user[ADDRESS_FIELD] || user.address;
    const addr = normalizeAddress(rawAddr);

    if (!addr) {
      console.log(`⏩ スキップ: ${name} (Symbolアドレス未設定)`);
      skippedCount += 1;
      continue;
    }

    const { mosaics } = await getSymbolAccountMosaics(addr);

    const updatePayload = {};
    const changes = [];

    if (MOSAIC_ID_GIVE) {
      const giveRaw = getMosaicRawAmount(mosaics, MOSAIC_ID_GIVE);
      const nextGive = toSyncValue(giveRaw);
      const prevGive = Number(user[GIVE_BALANCE_FIELD] ?? 0);
      updatePayload[GIVE_BALANCE_FIELD] = nextGive;
      changes.push(`give: ${prevGive} -> ${nextGive}`);
    }

    if (MOSAIC_ID_POINT) {
      const pointRaw = getMosaicRawAmount(mosaics, MOSAIC_ID_POINT);
      const nextPoint = toSyncValue(pointRaw);
      const prevPoint = Number(user[POINT_BALANCE_FIELD] ?? 0);
      updatePayload[POINT_BALANCE_FIELD] = nextPoint;
      changes.push(`point: ${prevPoint} -> ${nextPoint}`);
    }

    if (Object.keys(updatePayload).length === 0) {
      console.log(`⏩ スキップ: ${name} (MOSAIC_ID_GIVE / MOSAIC_ID_POINT が未設定)`);
      skippedCount += 1;
      continue;
    }

    if (DRY_RUN) {
      console.log(`🧪 [DRY_RUN] ${name} (${addr}): ${changes.join(' | ')}`);
      updatedCount += 1;
      continue;
    }

    await pb.collection(COLLECTION_NAME).update(user.id, updatePayload);
    console.log(`✅ 更新完了: ${name} (${addr}): ${changes.join(' | ')}`);
    updatedCount += 1;
  }

  console.log(`\n完了: 処理対象=${updatedCount}件 / スキップ=${skippedCount}件`);
}

main().catch((err) => {
  console.error('❌ エラー:', err);
  process.exit(1);
});