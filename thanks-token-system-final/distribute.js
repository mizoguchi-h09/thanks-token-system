import 'dotenv/config';
import PocketBase from 'pocketbase';
import { PrivateKey } from 'symbol-sdk';
import { SymbolFacade, KeyPair, Address } from 'symbol-sdk/symbol';

const PRIVATE_KEY = process.env.SYMBOL_PRIVATE_KEY;
const POCKETBASE_URL = process.env.POCKETBASE_URL;
const NODE_URL = process.env.SYMBOL_NODE;
const DISTRIBUTE_AMOUNT = 500;

const mosaicIdHex = process.env.MOSAIC_ID_GIVE;
const mosaicId = BigInt(`0x${mosaicIdHex.replace(/^0x/i, '')}`);

const pb = new PocketBase(POCKETBASE_URL);

export async function runDistribution(targetDiscordIds = []) {
  const facade = new SymbolFacade('testnet');

  const orgPrivateKey = new PrivateKey(PRIVATE_KEY.trim());
  const orgKeyPair = new KeyPair(orgPrivateKey);
  const orgAddress = facade.network.publicKeyToAddress(orgKeyPair.publicKey);

  console.log('--- [配布処理開始] ---', new Date().toLocaleString('ja-JP'));
  console.log('送信元アドレス:', orgAddress.toString());
  console.log('対象モザイクID:', `0x${mosaicId.toString(16).toUpperCase()}`);

  const filterQuery = targetDiscordIds.length > 0
    ? targetDiscordIds.map(id => `discordId = "${id.replace(/[^0-9]/g, '')}"`).join(' || ')
    : '';

  const records = await pb.collection('discord_users').getFullList({
    filter: filterQuery,
  });

  if (targetDiscordIds.length > 0 && records.length < targetDiscordIds.length) {
    const foundIds = records.map(r => r.discordId);
    const missingIds = targetDiscordIds.filter(id => !foundIds.includes(id));
    console.warn('⚠️ 以下のDiscord IDはPocketBaseに見つかりませんでした:', missingIds);
  }

  const validRecords = records.filter((record) => {
    const addr = record.symbolAddress;
    return addr && typeof addr === 'string' && addr.trim() !== '';
  });

  if (validRecords.length === 0) {
    console.log('❌ 有効なアドレスを持つユーザーが見つかりませんでした。');
    return;
  }

  console.log(`✅ 送信対象者: 計 ${validRecords.length} 名`);

  const innerTransactions = validRecords.map((record) => {
    const addressStr = (record.symbolAddress).replace(/-/g, '').trim();
    const recipientAddress = new Address(addressStr);

    return facade.transactionFactory.createEmbedded({
      type: 'transfer_transaction_v1',
      signerPublicKey: orgKeyPair.publicKey,
      recipientAddress: recipientAddress,
      mosaics: [
        {
          mosaicId: mosaicId,
          amount: BigInt(DISTRIBUTE_AMOUNT)
        }
      ]
    });
  });

  const merkleHash = facade.static.hashEmbeddedTransactions(innerTransactions);
  const deadline = facade.now().addSeconds(7200).timestamp;

  const aggregateTx = facade.transactionFactory.create({
    type: 'aggregate_complete_transaction_v3',
    signerPublicKey: orgKeyPair.publicKey,
    fee: 0n,
    deadline: deadline,
    transactionsHash: merkleHash,
    transactions: innerTransactions
  });

  aggregateTx.fee.value = BigInt(aggregateTx.size * 100);

  const signature = facade.signTransaction(orgKeyPair, aggregateTx);
  const payloadJson = facade.transactionFactory.constructor.attachSignature(aggregateTx, signature);

  const txHash = facade.hashTransaction(aggregateTx).toString();
  console.log('Transaction Hash:', txHash);

  const response = await fetch(`${NODE_URL}/transactions`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: payloadJson
  });

  const result = await response.json();
  const isAccepted = response.ok || (result.message && result.message.includes('packet 9'));

  if (!isAccepted) {
    console.error('❌ ノードへの送信に失敗しました:', result);
    return;
  }

  console.log('⏳ オンチェーン承認待機中...');
  let isConfirmed = false;

  for (let i = 0; i < 12; i++) {
    await new Promise(resolve => setTimeout(resolve, 5000));
    try {
      const statusRes = await fetch(`${NODE_URL}/transactionStatus/${txHash}`);
      if (statusRes.ok) {
        const statusData = await statusRes.json();
        console.log(`  └ ステータス [${i + 1}/12]:`, statusData.group);
        if (statusData.group === 'confirmed') {
          isConfirmed = true;
          break;
        } else if (statusData.group === 'failed') {
          console.error(`❌ トランザクション拒否: ${statusData.code}`);
          break;
        }
      }
    } catch (e) {}
  }

  if (isConfirmed) {
    console.log('✅ 承認完了。PocketBase の残高を更新します...');
    for (const record of validRecords) {
      try {
        const currentBalance = record.give_balance || 0;
        const newBalance = currentBalance + DISTRIBUTE_AMOUNT;
        await pb.collection('discord_users').update(record.id, {
          give_balance: newBalance
        });
        console.log(`  └ 📝 更新完了: ${record.username || record.id} (${newBalance})`);
      } catch (dbErr) {
        console.error(`  └ ⚠️ PB更新失敗 (${record.id}):`, dbErr.message);
      }
    }
    console.log('✨ 全ての処理が完了しました！');
  } else {
    console.error('❌ タイムアウトまたは承認失敗のためDB更新をキャンセルしました。');
  }
}

function scheduleAt(dateStringJST, targetDiscordIds = []) {
  const targetTime = new Date(dateStringJST).getTime();
  const now = Date.now();
  const delay = targetTime - now;

  if (delay <= 0) {
    console.error('⚠️ 指定された日時はすでに過ぎています:', dateStringJST);
    return;
  }

  console.log(`⏰ 配布予約完了: ${new Date(targetTime).toLocaleString('ja-JP')} に自動実行します`);

  const MAX_TIMEOUT = 2147483647;
  if (delay > MAX_TIMEOUT) {
    setTimeout(() => scheduleAt(dateStringJST, targetDiscordIds), MAX_TIMEOUT);
  } else {
    setTimeout(async () => {
      try {
        await runDistribution(targetDiscordIds);
      } catch (err) {
        console.error('❌ 実行エラー:', err);
      }
    }, delay);
  }
}

scheduleAt('2026-12-02T17:30:00+09:00');