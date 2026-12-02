// 組織からユーザに一括配布用
// 指定したユーザーの Discord ID をコマンドライン引数で指定することで、モザイクの配布をできます。
// 使い方:
//  node distribute.js <Discord ID 1> <Discord ID 2> ... -> 指定されたユーザーに配布
//  node distribute.js -> PocketBase に登録されている全ユーザーに配布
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

async function main() {
  const facade = new SymbolFacade('testnet');

  // 送信元アカウントの準備
  const orgPrivateKey = new PrivateKey(PRIVATE_KEY.trim());
  const orgKeyPair = new KeyPair(orgPrivateKey);
  const orgAddress = facade.network.publicKeyToAddress(orgKeyPair.publicKey);

  console.log('--- [処理開始] ---');
  console.log('送信元アドレス:', orgAddress.toString());
  console.log('対象モザイクID:', `0x${mosaicId.toString(16).toUpperCase()}`);

  // --------------------------------------------------
  // 2. PocketBase からユーザーアドレスを取得
  // --------------------------------------------------
  // コマンドライン引数をすべて配列で取得（1人でも複数人でもOK）
  const targetDiscordIds = process.argv.slice(2);

  if (targetDiscordIds.length > 0) {
    console.log(`\n🎯 指定された ${targetDiscordIds.length} 名のユーザーを対象に検索します:`, targetDiscordIds);
  } else {
    console.log('\n🌐 引数指定なし：PocketBase に登録されている全ユーザーを対象に取得します...');
  }

  // 複数IDに対応したフィルター文字列を生成（例: discordId = "111" || discordId = "222"）
  // ※インジェクション防止のため数字以外の文字を除去
  const filterQuery = targetDiscordIds.length > 0
    ? targetDiscordIds.map(id => `discordId = "${id.replace(/[^0-9]/g, '')}"`).join(' || ')
    : '';

  const records = await pb.collection('discord_users').getFullList({
    filter: filterQuery,
  });

  console.log(`データ総数: ${records.length}件`);

  // 指定したIDのうち、DBに未登録（見つからなかった）IDがあれば警告を出す
  if (targetDiscordIds.length > 0 && records.length < targetDiscordIds.length) {
    const foundIds = records.map(r => r.discordId);
    const missingIds = targetDiscordIds.filter(id => !foundIds.includes(id));
    console.warn('⚠️ 以下のDiscord IDはPocketBaseに見つかりませんでした（スキップされます）:', missingIds);
  }

  // JS側で有効なアドレスを持つレコードのみを抽出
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

  // --------------------------------------------------
  // 対象者の詳細ログ表示
  // --------------------------------------------------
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

  // --------------------------------------------------
  // 3. インナートランザクションの動的生成
  // --------------------------------------------------
  const innerTransactions = validRecords.map((record) => {
    // 404/形式エラー防止のためハイフンを除去
    const addressStr = (record.symbolAddress).replace(/-/g, '').trim();
    const recipientAddress = new Address(addressStr);

    return facade.transactionFactory.createEmbedded({
      type: 'transfer_transaction_v1',
      signerPublicKey: orgKeyPair.publicKey,
      recipientAddress: recipientAddress,
      mosaics: [
        {
          mosaicId: mosaicId,
          amount: BigInt(DISTRIBUTE_AMOUNT) // 配布量を指定
        }
      ]
    });
  });

  // --------------------------------------------------
  // 4. アグリゲートトランザクション（v3）の構築と署名
  // --------------------------------------------------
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

  // 手数料設定
  aggregateTx.fee.value = BigInt(aggregateTx.size * 100);

  // 署名と Payload JSON の生成
  const signature = facade.signTransaction(orgKeyPair, aggregateTx);
  const payloadJson = facade.transactionFactory.constructor.attachSignature(aggregateTx, signature);

  const txHash = facade.hashTransaction(aggregateTx).toString();
  console.log('\nTransaction Hash:', txHash);

  // --------------------------------------------------
  // 5. ノードへアナウンス
  // --------------------------------------------------
  console.log('ノードへトランザクションを送信中...');
  const response = await fetch(`${NODE_URL}/transactions`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: payloadJson
  });

  const result = await response.json();
  console.log('Announce Result:', result);

  const isAccepted = response.ok || (result.message && result.message.includes('packet 9'));

  // --------------------------------------------------
  // 6. オンチェーンでの承認（Confirmed）を確認後、PocketBase の残高データ更新
  // --------------------------------------------------
  if (isAccepted) {
    console.log('\n⏳ ブロックチェーン上での承認（Confirmed）を待機中...');
    let isConfirmed = false;

    // 5秒ごとに最大12回（計60秒）ステータスを確認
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

main().catch((err) => {
  console.error('❌ エラーが発生しました:', err);
});