//全ユーザのpocketbaseとsymbol上の残高を確認する
import 'dotenv/config';

const PB_BASE_URL = (process.env.POCKETBASE_URL || 'http://127.0.0.1:8081').replace(/\/$/, '');
const NODE_BASE_URL = (
  process.env.SYMBOL_NODE ||
  process.env.NODE_URL ||
  'http://127.0.0.1:3000'
).replace(/\/$/, '');

// .env から give_balance / point_balance に対応するモザイクIDを取得
const MOSAIC_ID_GIVE = normalizeMosaicId(process.env.MOSAIC_ID_GIVE);
const MOSAIC_ID_POINT = normalizeMosaicId(process.env.MOSAIC_ID_POINT);
// 任意：追加で特定モザイクも個別表示したい場合
const TARGET_MOSAIC_ID = normalizeMosaicId(process.env.SYMBOL_MOSAIC_ID);

const DIVISIBILITY = Number(process.env.SYMBOL_MOSAIC_DIVISIBILITY || 6);

const COLLECTION_NAME = 'discord_users';
const GIVE_BALANCE_FIELD = 'give_balance';
const POINT_BALANCE_FIELD = 'point_balance';
const ADDRESS_FIELD = 'symbolAddress';

function normalizeMosaicId(raw) {
  if (!raw) return '';
  return String(raw).replace(/^0x/i, '').trim().toUpperCase();
}

async function getAllUsers() {
  const items = [];
  let page = 1;
  const perPage = 200;

  while (true) {
    const url = `${PB_BASE_URL}/api/collections/${COLLECTION_NAME}/records?page=${page}&perPage=${perPage}`;
    const res = await fetch(url);
    if (!res.ok) {
      throw new Error(`PocketBase HTTP ${res.status}: ${await res.text()}`);
    }
    const data = await res.json();
    items.push(...data.items);
    if (page >= data.totalPages) break;
    page += 1;
  }
  return items;
}

function normalizeAddress(raw) {
  if (!raw) return '';
  return String(raw).replace(/-/g, '').trim().toUpperCase();
}

function toDisplayAmount(rawAmountStr, divisibility = DIVISIBILITY) {
  const raw = BigInt(rawAmountStr || '0');
  const scale = 10n ** BigInt(divisibility);
  const whole = raw / scale;
  const frac = (raw % scale).toString().padStart(divisibility, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : whole.toString();
}

function getMosaicInfo(mosaics, mosaicIdHex) {
  if (!mosaicIdHex) {
    return { configured: false, rawAmount: '0', displayAmount: '0' };
  }
  const targetBigInt = BigInt(`0x${mosaicIdHex}`);
  const hit = mosaics.find((m) => {
    const cleanId = normalizeMosaicId(m.id);
    if (!cleanId) return false;
    return BigInt(`0x${cleanId}`) === targetBigInt;
  });
  const rawAmount = hit ? String(hit.amount) : '0';
  return {
    configured: true,
    rawAmount,
    displayAmount: toDisplayAmount(rawAmount),
  };
}

async function getSymbolAccountMosaics(address) {
  const cleanAddr = normalizeAddress(address);
  if (!cleanAddr) return null;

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

function formatPbSummary(user) {
  const giveBalance = Number(user[GIVE_BALANCE_FIELD] ?? 0);
  const pointBalance = Number(user[POINT_BALANCE_FIELD] ?? 0);
  const totalBalance = giveBalance + pointBalance;
  return `give=${giveBalance}, point=${pointBalance} (計=${totalBalance})`;
}

function formatTrackedMosaics(mosaics) {
  const parts = [];

  if (MOSAIC_ID_GIVE) {
    const info = getMosaicInfo(mosaics, MOSAIC_ID_GIVE);
    parts.push(`give(${MOSAIC_ID_GIVE})=${info.displayAmount} [raw=${info.rawAmount}]`);
  }
  if (MOSAIC_ID_POINT) {
    const info = getMosaicInfo(mosaics, MOSAIC_ID_POINT);
    parts.push(`point(${MOSAIC_ID_POINT})=${info.displayAmount} [raw=${info.rawAmount}]`);
  }
  if (TARGET_MOSAIC_ID && TARGET_MOSAIC_ID !== MOSAIC_ID_GIVE && TARGET_MOSAIC_ID !== MOSAIC_ID_POINT) {
    const info = getMosaicInfo(mosaics, TARGET_MOSAIC_ID);
    parts.push(`target(${TARGET_MOSAIC_ID})=${info.displayAmount} [raw=${info.rawAmount}]`);
  }

  return parts;
}

async function main() {
  const users = await getAllUsers();
  console.log(`=== Symbol 残高確認 (${users.length} ユーザ) / Node: ${NODE_BASE_URL} ===`);
  console.log(
    `対象ID -> give: ${MOSAIC_ID_GIVE || '未設定'} | point: ${MOSAIC_ID_POINT || '未設定'}`
  );

  for (const user of users) {
    const name = user.username || user.discord_username || user.discord_id || user.id;
    const pbSummary = formatPbSummary(user);
    const addr = normalizeAddress(user[ADDRESS_FIELD] || user.address);

    if (!addr) {
      console.log(`${name}: PB[${pbSummary}] | Symbolアドレス未設定`);
      continue;
    }

    const result = await getSymbolAccountMosaics(addr);
    if (result.notFoundOnChain) {
      console.log(`${name} (${addr}): PB[${pbSummary}] | Symbol残高=0 (未発火/404)`);
      continue;
    }

    const trackedParts = formatTrackedMosaics(result.mosaics);
    if (trackedParts.length > 0) {
      console.log(`${name} (${addr}): PB[${pbSummary}] | Symbol[${trackedParts.join(', ')}]`);
    } else {
      const summary =
        result.mosaics.length === 0
          ? 'なし'
          : result.mosaics
              .map((m) => `${normalizeMosaicId(m.id)}:${toDisplayAmount(m.amount)}`)
              .join(', ');
      console.log(`${name} (${addr}): PB[${pbSummary}] | Symbol=${summary}`);
    }
  }
}

main().catch((err) => {
  console.error('エラー:', err);
  process.exit(1);
});