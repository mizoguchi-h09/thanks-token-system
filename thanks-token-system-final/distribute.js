// 組織からユーザに一括配布用
// 使い方:
//  node distribute.js -> scheduleAt で指定した日時に自動配布
import 'dotenv/config';
import PocketBase from 'pocketbase';
import { PrivateKey } from 'symbol-sdk';
import { SymbolFacade, KeyPair, Address } from 'symbol-sdk/symbol';

// --------------------------------------------------
// 1. 設定値の読み込みと変数の初期化
// --------------------------------------------------
const PRIVATE_KEY = process.env.SYMBOL_PRIVATE_KEY;
const POCKETBASE_URL = process.env.POCKETBASE_URL;
const NODE_URL = process.env.SYMBOL_NODE;

// 配布量（数値）
const DISTRIBUTE_AMOUNT = 500;

// .env からモザイクID（文字列）を取得し、16進数 BigInt に変換
const mosaicIdHex = process.env.MOSAIC_ID_GIVE;
const mosaicId = BigInt(`0x${mosaicIdHex.replace(/^0x/i, '')}`);

const pb = new PocketBase(POCKETBASE_URL);

// --------------------------------------------------
// 2. 配布処理本体（scheduleAt から呼び出される）
// --------------------------------------------------
async function runDistribution(targetDiscordIds = []) {
  const facade = new SymbolFacade('testnet');

  // 送信元アカウントの準備
  const orgPrivateKey = new PrivateKey(PRIVATE_KEY.trim());
  const orgKeyPair = new KeyPair(orgPrivateKey);
  const orgAddress = facade.network.publicKeyToAddress(orgKeyPair.publicKey);

  console.log('--- [処理開始] ---', new Date().toLocaleString('ja-JP'));
  console.log('送信元アドレス:', orgAddress.toString());
  console.log('対象モザイクID:', `0x${mosaicId.toString(16).toUpperCase()}`);

  if (targetDiscordIds.length > 0) {
    console.log(`\n🎯 指定された ${targetDiscordIds.length} 名のユーザーを対象に検索します:`, targetDiscordIds);
  } else {
    console.log('\n🌐 引数指定なし：PocketBase に登録されている全ユーザーを対象に取得します...');
  }

  const filterQuery = targetDiscordIds.length > 0
    ? targetDiscordIds.map(id => `discordId = "${id.replace(/[^0-9]/g, '')}"`).join(' || ')
    : '';

  const records = await pb.collection('discord_users').getFullList({
    filter: filterQuery,
  });

  console.log(`データ総数: ${records.length}件`);

  if (targetDiscordIds.length > 0 && records.length < targetDiscordIds.length) {
    const foundIds = records.map(r => r.discordId);
    const missingIds = targetDiscordIds.filter(id => !foundIds.includes(id));
    console.warn('⚠️ 以下のDiscord IDはPocketBaseに見つかりませんでした（スキップされます）:', missingIds);
  }

  const validRecords = records.filter((record) => {
    const addr = record.symbolAddress;
    return addr && typeof addr === 'string' && addr.trim() !== '';
  });

  if (validRecords.length === 0) {
    console.log('❌ 有効なアドレスを持つユーザーが見つかりませんでした。処理を終了します。');
    if (records.length > 0) {
      console.log('\n--- [参考] 1件目のデータ構造（フィールド名をご確認ください）---');
      console.log(records[0]);
    }
    return;
  }

  console.log(`\n✅ 送信対象者: 計 ${validRecords.length} 名`);
  console.log('--------------------------------------------------');
  validRecords.forEach((record, index) => {
    const address = (record.symbolAddress).trim();
    const username = record.username;

    console.log(`[${index + 1}] 名前/Discord: ${username}`);
    console.log(`    アドレス: ${address}`);
    console.log(`    PB Record ID: ${record.id}`);
    console.log('--------------------------------------------------');
  });

  // 3. インナートランザクションの動的生成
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

  // 4. アグリゲートトランザクション（v3）の構築と署名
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
  console.log('\nTransaction Hash:', txHash);

  // 5. ノードへアナウンス
  console.log('ノードへトランザクションを送信中...');
  const response = await fetch(`${NODE_URL}/transactions`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: payloadJson
  });

  const result = await response.json();
  console.log('Announce Result:', result);

  const isAccepted = response.ok || (result.message && result.message.includes('packet 9'));

  // 6. オンチェーンでの承認（Confirmed）を確認後、PocketBase の残高データ更新
  if (isAccepted) {
    console.log('\n⏳ ブロックチェーン上での承認（Confirmed）を待機中...');
    let isConfirmed = false;

    for (let i = 0; i < 12; i++) {
      await new Promise(resolve => setTimeout(resolve, 5000));

      try {
        const statusRes = await fetch(`${NODE_URL}/transactionStatus/${txHash}`);
        if (statusRes.ok) {
          const statusData = await statusRes.json();
          console.log(`  └ ステータス確認 [${i + 1}/12]:`, statusData.group);

          if (statusData.group === 'confirmed') {
            isConfirmed = true;
            break;
          } else if (statusData.group === 'failed') {
            console.error(`❌ トランザクションが拒否されました。理由: ${statusData.code}`);
            break;
          }
        }
      } catch (e) {}
    }

    if (isConfirmed) {
      console.log('\n✅ オンチェーンで承認を確認しました！PocketBase の残高データを更新中...');

      for (const record of validRecords) {
        try {
          const currentBalance = record.give_balance || 0;
          const newBalance = currentBalance + DISTRIBUTE_AMOUNT;

          await pb.collection('discord_users').update(record.id, {
            give_balance: newBalance
          });

          console.log(`  └ 📝 更新完了: ${record.username || record.id} (新残高: ${newBalance})`);
        } catch (dbErr) {
          console.error(`  └ ⚠️ PB更新失敗 (${record.id}):`, dbErr.message);
        }
      }
      console.log('\n✨ 全ての処理が完了しました！');
    } else {
      console.error('\n❌ オンチェーン上で承認されなかったため、PocketBase の残高更新をキャンセルしました。');
    }
  } else {
    console.error('\n❌ ノードへの送信に失敗したため、PocketBase の残高更新をスキップしました。');
  }
}

// --------------------------------------------------
// 7. 指定日時に自動実行するタイマー関数（過ぎている場合は即時実行）
// --------------------------------------------------
async function scheduleAt(dateStringJST, targetDiscordIds = []) {
  const targetTime = new Date(dateStringJST).getTime();
  const now = Date.now();
  const delay = targetTime - now;

  if (delay <= 0) {
    try {
      await runDistribution(targetDiscordIds);
    } catch (err) {
      console.error('❌ 実行エラー:', err);
    }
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

// 実行日時を指定（コマンドライン引数があればそのIDのみ、なければ全員に配布）
scheduleAt('2026-12-02T17:59:00+09:00', process.argv.slice(2));