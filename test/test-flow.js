'use strict';
/* 自動テスト: サーバーを起動し、wsクライアントで
 * マルチ: 登録→部屋作成→参加→馬選択→準備→カウントダウン→レース→位置同期→ゴール→着順表
 * ソロ:   登録→soloStart→カウントダウン→レース→ゴール→着順表
 * まで通ることを確認する。
 *
 * フェーズ3（サーバー権威化）対応:
 * - ゴール判定はサーバーが検証した位置ストリームだけで行われる。
 *   テストでは上限速度を環境変数 KEIBA_MAX_SPEED=600 に緩和したうえで、
 *   その範囲内（約480m/s）の申告ストリームを送って完走させる。
 * - チート検証: いきなり dist=2000 を申告しても受理されず（補正され）、
 *   ゴール扱いにならないことを state 配信で確認する。
 * - テスト用サーバーは DATA_DIR を一時フォルダに向ける（本番データを汚さない）。
 */
const { spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const WebSocket = require('ws');

const PORT = 3456;
const BASE = `http://localhost:${PORT}`;
let failures = 0;
const ok = (cond, label) => { console.log((cond ? '  ✅ ' : '  ❌ ') + label); if (!cond) failures++; };
const wait = ms => new Promise(r => setTimeout(r, ms));

async function auth(nickname, password) {
  const r = await fetch(BASE + '/api/auth', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ nickname, password }),
  });
  const j = await r.json();
  if (!r.ok) throw new Error('auth failed: ' + JSON.stringify(j));
  return j;
}
function connect(token) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://localhost:${PORT}`);
    const client = { ws, inbox: [], waiters: [] };
    ws.on('message', raw => {
      const m = JSON.parse(raw);
      client.inbox.push(m);
      client.waiters = client.waiters.filter(w => !w(m));
    });
    client.waitFor = (type, timeout = 15000) => new Promise((res, rej) => {
      const found = client.inbox.find(m => m.type === type);
      if (found) return res(found);
      const to = setTimeout(() => rej(new Error('timeout waiting for ' + type)), timeout);
      client.waiters.push(m => { if (m.type === type) { clearTimeout(to); res(m); return true; } return false; });
    });
    ws.on('open', () => { ws.send(JSON.stringify({ type: 'hello', token })); resolve(client); });
    ws.on('error', reject);
  });
}
const send = (c, o) => c.ws.send(JSON.stringify(o));

// 検証済みストリームだけで完走させる（上限600m/sの範囲内: 12m/25ms ≒ 480m/s）
async function driveToFinish(c, target = 2000) {
  let dist = 0;
  while (dist < target) {
    dist = Math.min(target, dist + 12);
    send(c, { type: 'pos', dist, lane: 3, speed: 17 });
    await wait(25);
  }
}

async function raceToFinish(c, label, nickname, cheatCheck = false) {
  const cd = await c.waitFor('countdown');
  ok(cd.field && cd.field.length === 18, `${label}: カウントダウン＋出走表18頭`);
  await c.waitFor('raceStart');
  ok(true, `${label}: レース開始`);
  const stateWaiter = c.waitFor('state', 20000).then(() => true).catch(() => false);

  if (cheatCheck) {
    // いきなりゴール申告（dist=2000連打）→ サーバーが補正し、ゴール扱いしないこと
    for (let i = 0; i < 3; i++) send(c, { type: 'pos', dist: 2000, lane: 3, speed: 999 });
    await wait(500);
    const states = c.inbox.filter(m => m.type === 'state');
    const last = states[states.length - 1];
    const me = last && last.runners.find(r => r.nickname === nickname);
    ok(!!me && me.dist < 500 && !me.finished, `${label}: 距離ジャンプ申告は補正され未ゴール（受理距離=${me ? me.dist : '?'}m）`);
    ok(!c.inbox.some(m => m.type === 'results'), `${label}: ジャンプだけでは結果が確定しない`);
  }

  await driveToFinish(c);
  const sawState = await stateWaiter;
  ok(sawState, `${label}: サーバーから位置同期(state)を受信`);
  const results = await c.waitFor('results', 60000);
  return results;
}

async function main() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'keiba-test-data-'));
  /* 残高フロア移行（フェーズ23）の検証用: フラグの無い旧形式プレイヤーを
     事前に仕込む。低残高（777G）は10,000Gへ底上げされ、高残高（12,345G）は
     不変のはず。また底上げは一度きりで、消費後に再ログインしても戻らない。 */
  const stamp0 = Date.now() % 100000;
  const oldLowName = '旧低残高' + stamp0, oldHighName = '旧高残高' + stamp0;
  const mkOld = (balance) => {
    const salt = 'oldsalt' + Math.random().toString(36).slice(2, 8);
    return {
      salt, passHash: crypto.scryptSync('pass-old', salt, 32).toString('hex'),
      balance, unlocked: ['sodashi', 'mcqueen', 'vodka', 'duramente'], wins: 0, races: 0,
    };
  };
  fs.writeFileSync(path.join(dataDir, 'players.json'), JSON.stringify({
    [oldLowName]: mkOld(777), [oldHighName]: mkOld(12345),
  }));
  const server = spawn('node', ['server.js'], {
    cwd: __dirname + '/..',
    env: { ...process.env, PORT, DATA_DIR: dataDir, KEIBA_MAX_SPEED: '600', KEIBA_GATE_TIMING_MS: '2500' },
    stdio: 'pipe',
  });
  server.stderr.on('data', d => process.stderr.write('[server] ' + d));
  try {
    await wait(1200);

    console.log('— ヘルスチェック / ガチャAPI —');
    const health = await fetch(BASE + '/health');
    const hj = await health.json();
    ok(health.status === 200 && hj.ok === true, 'GET /health が200で応答');

    console.log('— 残高フロア移行（フェーズ23） —');
    const oldLow = await auth(oldLowName, 'pass-old');
    ok(oldLow.profile.balance === 10000, '移行: 旧プレイヤー（777G）は10,000Gへ底上げ');
    const oldHigh = await auth(oldHighName, 'pass-old');
    ok(oldHigh.profile.balance === 12345, '移行: 旧プレイヤー（12,345G）は不変');
    // フェーズ39: 馬の入手はガチャ（1回1,000G）。5回引いて5,000G消費する
    let migGachaOk = true;
    for (let i = 0; i < 5; i++) {
      const g = await fetch(BASE + '/api/gacha', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: oldLow.token }) });
      if (g.status !== 200) migGachaOk = false;
    }
    ok(migGachaOk, '移行: 底上げ後にガチャを引ける');
    const oldLow2 = await auth(oldLowName, 'pass-old');
    ok(oldLow2.profile.balance === 5000, '移行: 底上げは一度きり（消費後の再ログインで戻らない）');
    ok(oldLow2.profile.unlocked.length === 13 && ['sodashi', 'mcqueen', 'vodka', 'duramente'].every(id => oldLow2.profile.unlocked.includes(id)), '移行: 旧所持馬は保持され、ガチャで増える（移行で失わない）');

    console.log('— マルチプレイ フロー —');
    const stamp = Date.now() % 100000;
    const a = await auth('テストA' + stamp, 'pass-a');
    const b = await auth('テストB' + stamp, 'pass-b');
    ok(a.profile.balance === 10000, '登録: 初期所持金10000G（フェーズ22）');
    ok(a.profile.unlocked.length >= 8, '登録: 初期解放馬あり（フェーズ22で8頭）');
    const bad = await fetch(BASE + '/api/auth', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ nickname: 'テストA' + stamp, password: 'wrong' }) });
    ok(bad.status === 401, 'ログイン: 合言葉違いを拒否');

    // ガチャ（フェーズ39）: 1回1,000G、未所持だけから抽選（重複なし）
    const gacha = token => fetch(BASE + '/api/gacha', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token }) });
    const g1 = await gacha(a.token); const g1j = await g1.json();
    ok(g1.status === 200 && g1j.balance === 9000 && g1j.profile.unlocked.length === 9, `ガチャ: 1回1,000Gで未所持が1頭増える（残高 ${g1j.balance}G）`);
    ok(!a.profile.unlocked.includes(g1j.horse.id), 'ガチャ: 所持済みは排出されない');
    const g2 = await gacha(a.token); const g2j = await g2.json();
    ok(g2.status === 200 && g2j.horse.id !== g1j.horse.id && g2j.balance === 8000 && g2j.profile.unlocked.length === 10, 'ガチャ: 重複なし（2回目は別の馬・残高8,000G）');
    a.profile = g2j.profile;
    // 残高不足の拒否: 専用プレイヤーが10回引いて残高0にし、11回目を拒否される
    const gp = await auth('ガチャ貧乏' + stamp, 'pass-gp');
    let gpLast = null;
    for (let i = 0; i < 10; i++) { const r = await gacha(gp.token); gpLast = { status: r.status, j: await r.json() }; }
    ok(gpLast.status === 200 && gpLast.j.balance === 0 && gpLast.j.profile.unlocked.length === 18, 'ガチャ: 10回で残高0・所持18頭（重複なし）');
    const gpPoor = await gacha(gp.token);
    ok(gpPoor.status === 400, 'ガチャ: 残高不足（1,000G未満）では引けない');
    const catRes = await fetch(BASE + '/api/horses');
    const catJ = await catRes.json();
    ok(Array.isArray(catJ) && catJ.length === 54, '名簿: 実在54頭（フェーズ38でトップ馬4頭を追加）');
    ok(catJ.some(h => h.id === 'croix' && h.name === 'クロワデュノール'), '名簿: 推し馬クロワデュノールがいる');
    ok(catJ.filter(h => h.rating >= 97).length === 4, '名簿: レーティング97〜98のトップ馬が4頭（フェーズ38）');
    ok(['frankel', 'flightline'].every(id => catJ.some(h => h.id === id && h.rating === 98)), '名簿: フランケル/フライトラインは98');
    ok(['romanticwarrior', 'justaway'].every(id => catJ.some(h => h.id === id && h.rating === 97)), '名簿: ロマンチックウォリアー/ジャスタウェイは97');
    ok(Math.max(...catJ.map(h => h.price)) === 6000, '名簿: 旧価格帯（ガチャの格付け）の最上位は6000G（98の2頭）');
    ok(catJ.filter(h => h.price === 0).length === 8, '名簿: 初期所持は8頭（0G、フェーズ22）');
    ok(['nige', 'senko', 'sashi', 'oikomi'].every(k => catJ.some(h => h.price === 0 && h.styleKey === k)), '名簿: 初期所持は全脚質をカバー');
    ok(catJ.filter(h => h.price === 0 && h.rating >= 90).length >= 4, '名簿: 初期所持にレーティング90以上が4頭以上');

    console.log('— お気に入り（フェーズ39） —');
    const fav = (token, horseId) => fetch(BASE + '/api/favorite', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token, horseId }) });
    const favId = a.profile.unlocked[0];
    const f1 = await fav(a.token, favId); const f1j = await f1.json();
    ok(f1.status === 200 && f1j.favorite === true && f1j.favorites.includes(favId), 'お気に入り: 所持馬に★を付けられる');
    const aRe = await auth('テストA' + stamp, 'pass-a');
    ok(aRe.profile.favorites.includes(favId), 'お気に入り: 再ログイン後も保持される（サーバー保存）');
    const f2 = await fav(a.token, favId); const f2j = await f2.json();
    ok(f2.status === 200 && f2j.favorite === false && !f2j.favorites.includes(favId), 'お気に入り: もう一度押すと外れる');
    const unowned = catJ.find(h => !aRe.profile.unlocked.includes(h.id));
    const f3 = await fav(a.token, unowned.id);
    ok(f3.status === 400, 'お気に入り: 未所持の馬には付けられない');

    console.log('— ワンタイム付与（フェーズ38: grant-20261130） —');
    // 対象プレイヤー「あああ」は登録/ログイン時に一度だけ +100,000G。
    // テスト環境は新規データなので、登録時点（初期10,000G＋付与）で検証する
    const grant1 = await auth('あああ', 'pass-grant');
    ok(grant1.profile.balance === 110000, `付与: 対象プレイヤーは初回に+100,000G（残高 ${grant1.profile.balance}G）`);
    const grant2 = await auth('あああ', 'pass-grant');
    ok(grant2.profile.balance === 110000, '付与: 再ログインしても二重付与されない');
    const grantWs = await connect(grant1.token);
    const grantWelcome = await grantWs.waitFor('welcome');
    ok(grantWelcome.profile.balance === 110000, '付与: WS接続（hello）でも二重付与されず残高表示に反映');
    grantWs.ws.close();
    const grantOther = await auth('対象外' + stamp, 'pass-other');
    ok(grantOther.profile.balance === 10000, '付与: 対象外プレイヤーには付与されない');

    console.log('— 調教（フェーズ38） —');
    const train = (token, horseId) => fetch(BASE + '/api/train', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token, horseId }) });
    const tr1 = await train(grant1.token, 'sodashi'); // ソダシは初期解放（スターター）
    const tr1j = await tr1.json();
    ok(tr1.status === 200 && tr1j.lv === 1 && tr1j.cost === 500 && tr1j.balance === 109500, `調教: Lv0→1 は500G（残高 ${tr1j.balance}G）`);
    const grant3 = await auth('あああ', 'pass-grant');
    ok(grant3.profile.training && grant3.profile.training.sodashi === 1, '調教: 再ログイン後もレベルが保持される（サーバー保存）');
    const trLocked = await train(grant1.token, 'deep');
    ok(trLocked.status === 400, '調教: 未解放の馬は調教できない');
    const trBad = await train(grant1.token, 'no-such-horse');
    ok(trBad.status === 400, '調教: 存在しない馬を拒否');
    // 上限到達: ソダシを Lv1→10 まで上げる（費用 1000+1500+...+5000 = 27,000G）
    let trLast = null;
    for (let i = 0; i < 9; i++) { const r = await train(grant1.token, 'sodashi'); trLast = { status: r.status, j: await r.json() }; }
    ok(trLast.status === 200 && trLast.j.lv === 10 && trLast.j.balance === 109500 - 27000, `調教: Lv10到達（残高 ${trLast.j.balance}G）`);
    const trOver = await train(grant1.token, 'sodashi');
    ok(trOver.status === 400, '調教: 上限（Lv10）到達後の追加調教を拒否');
    // 残高不足の拒否: 新規プレイヤー（10,000G）が Lv6（3,000G）に届かないことを確認
    const poor = await auth('調教貧乏' + stamp, 'pass-poor');
    let poorLast = null;
    for (let i = 0; i < 5; i++) { const r = await train(poor.token, 'vodka'); poorLast = { status: r.status, j: await r.json() }; }
    ok(poorLast.status === 200 && poorLast.j.lv === 5 && poorLast.j.balance === 2500, '調教: Lv5まで購入できる（費用は逓増 500〜2,500G）');
    const poorOver = await train(poor.token, 'vodka');
    ok(poorOver.status === 400, '調教: 残高不足（次Lv 3,000G > 残高 2,500G）を拒否');
    // 実効性能: クライアントの調教倍率（実ファイルから抽出）が Lv10 で
    // 速度 +0.7% / スタミナ消費 −10% になり、その最大強化でも持続ピーク速度が
    // サーバーの速度上限（24m/s）に収まる（＝正規の調教で検証に弾かれない）
    const htmlSrcT = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
    const grabT = re => { const m = htmlSrcT.match(re); if (!m) throw new Error('抽出失敗: ' + re); return m[0]; };
    const trainFns = new Function('profile',
      grabT(/const TRAIN_SPD_PER_LV = [0-9.]+;/) + '\n'
      + grabT(/const TRAIN_STAM_PER_LV = [0-9.]+;/) + '\n'
      + grabT(/const trainLvOf = [^;]+;/) + '\n'
      + grabT(/const trainSpdMul = [^;]+;/) + '\n'
      + grabT(/const trainStamMul = [^;]+;/) + '\n'
      + 'return { trainSpdMul, trainStamMul };')({ training: { sodashi: 10 } });
    ok(Math.abs(trainFns.trainSpdMul('sodashi') - 1.007) < 1e-9, '調教効果: Lv10で基礎速度 +0.7%');
    ok(Math.abs(trainFns.trainStamMul('sodashi') - 0.9) < 1e-9, '調教効果: Lv10でスタミナ消費 −10%');
    ok(htmlSrcT.includes('trainSpdMul(prof.id)') && htmlSrcT.includes('trainStamMul(prof.id)'), '調教効果: 自馬物理（stepPhysics/予測）に調教倍率が組み込まれている');
    const maxBase = Math.max(...catJ.map(h => h.base)), maxRating = Math.max(...catJ.map(h => h.rating));
    const peakTrained = maxBase * (1 + (maxRating - 90) * 0.0011) * trainFns.trainSpdMul('sodashi') * 1.19 * 1.05;
    ok(peakTrained < 24, `調教効果: Lv10最大強化でも持続ピーク ${peakTrained.toFixed(2)}m/s < サーバー上限24m/s（正規の調教で弾かれない）`);
    ok(htmlSrcT.includes('Math.min(target, 24.0 * SPEED_MULT)'), '調教効果: クライアントの目標速度上限24.0は不変');

    console.log('— ガチャ: コンプリート（フェーズ39） —');
    // 「あああ」は付与＋調教の後で残高82,500G・所持8頭。残り46頭を46回で
    // コンプリートできること（46,000G）、その後は complete で拒否されること
    let compDraws = 0, compRefuse = null;
    for (let i = 0; i < 60; i++) {
      const r = await gacha(grant1.token);
      const j = await r.json();
      if (r.status !== 200) { compRefuse = j; break; }
      compDraws++;
    }
    const grantFinal = await auth('あああ', 'pass-grant');
    ok(compDraws === 46 && grantFinal.profile.unlocked.length === 54 && grantFinal.profile.balance === 82500 - 46000, `ガチャ: 46回で全54頭コンプリート（残高 ${grantFinal.profile.balance}G）`);
    ok(compRefuse && compRefuse.complete === true, 'ガチャ: コンプリート後は引けない（complete）');

    const ca = await connect(a.token);
    const cb = await connect(b.token);
    await ca.waitFor('welcome'); await cb.waitFor('welcome');
    ok(true, 'WS接続＋welcome');

    send(ca, { type: 'createRoom' });
    const roomMsg = await ca.waitFor('room');
    const code = roomMsg.room.code;
    ok(/^[A-Z2-9]{5}$/.test(code), `部屋作成: コード ${code}`);
    send(cb, { type: 'joinRoom', code });
    const joined = await cb.waitFor('room');
    ok(joined.room.players.length === 2, '参加: 2人がロビーに表示');
    send(cb, { type: 'selectHorse', horseId: a.profile.unlocked[1] });
    await wait(300);
    send(ca, { type: 'ready', ready: true });
    send(cb, { type: 'ready', ready: true });

    console.log('— ゲートタイミング合わせ（フェーズ35: 部屋レースの開始フロー） —');
    // 全員readyでも即発走せず、まずタイミング合わせフェーズに入る
    const gtA = await ca.waitFor('gateTiming');
    await cb.waitFor('gateTiming');
    ok(gtA.field && gtA.field.length === 18 && gtA.timeoutSec > 0, 'タイミング合わせ: 全員readyで gateTiming 配信（出走表18頭＋制限時間）');
    await wait(600);
    ok(!ca.inbox.some(m => m.type === 'countdown') && !ca.inbox.some(m => m.type === 'raceStart'),
      'タイミング合わせ: 誰も入力していない間はカウントダウンも発走もしない');
    send(ca, { type: 'gateInput', gateT: 0, boost: true }); // Aはパーフェクト入力
    await wait(500);
    ok(!ca.inbox.some(m => m.type === 'countdown'), 'タイミング合わせ: 1人だけ入力してもまだ始まらない');
    const roomGate = ca.inbox.filter(m => m.type === 'room').pop();
    ok(roomGate && roomGate.room.state === 'gateTiming'
      && roomGate.room.players.find(p => p.nickname === 'テストA' + stamp).gateDone === true
      && roomGate.room.players.find(p => p.nickname === 'テストB' + stamp).gateDone === false,
      'タイミング合わせ: 入力状況がロビー配信に反映される（A済み/B未）');
    send(cb, { type: 'gateInput', gateT: 1.5, boost: false }); // Bも入力 → 全員分が揃う
    const [ra, rb] = await Promise.all([
      raceToFinish(ca, 'A', 'テストA' + stamp, true),
      raceToFinish(cb, 'B', 'テストB' + stamp),
    ]);
    ok(ra.standings.length === 18, '結果: 着順表18頭');
    ok(ra.standings.some(s => s.nickname === 'テストA' + stamp) && ra.standings.some(s => s.nickname === 'テストB' + stamp), '結果: 両プレイヤーが着順表にいる');
    ok(ra.standings[0].place === 1 && ra.standings.every((s, i) => s.place === i + 1), '結果: 着順が連番で確定');
    const meA = ra.standings.find(s => s.nickname === 'テストA' + stamp);
    ok(meA && meA.dist === 2000, '結果: Aは検証済みストリームで2000m完走扱い');
    ok(rb.standings.length === 18, '結果: B側にも着順表が配信');
    const cdGate = ca.inbox.find(m => m.type === 'countdown');
    ok(cdGate && cdGate.gate && cdGate.gate['テストA' + stamp].gateT === 0 && cdGate.gate['テストA' + stamp].boost === true
      && cdGate.gate['テストB' + stamp].gateT === 1.5 && cdGate.gate['テストB' + stamp].boost === false,
      'タイミング合わせ: カウントダウンに各人の入力結果がそのまま同梱される');

    console.log('— 再戦フロー（フェーズ34: レース後の準備リセット） —');
    // inbox の現在位置以降に届いたメッセージだけを待つ（過去の同種メッセージに誤マッチしない）
    const waitSince = (c, mark, type, timeout = 20000) => new Promise((res, rej) => {
      const found = c.inbox.slice(mark).find(m => m.type === type);
      if (found) return res(found);
      const to = setTimeout(() => rej(new Error('timeout waiting for fresh ' + type)), timeout);
      c.waiters.push(m => { if (m.type === type) { clearTimeout(to); res(m); return true; } return false; });
    });
    const waitRoomWhere = (c, mark, pred, timeout = 10000) => new Promise((res, rej) => {
      const found = c.inbox.slice(mark).find(m => m.type === 'room' && pred(m.room));
      if (found) return res(found);
      const to = setTimeout(() => rej(new Error('timeout waiting for matching room')), timeout);
      c.waiters.push(m => { if (m.type === 'room' && pred(m.room)) { clearTimeout(to); res(m); return true; } return false; });
    });
    const rematchRace = async label => {
      const mA = ca.inbox.length, mB = cb.inbox.length;
      send(ca, { type: 'ready', ready: true });
      send(cb, { type: 'ready', ready: true });
      // フェーズ35: 部屋レースは ready → タイミング合わせ → 全員入力 → カウントダウン
      await waitSince(ca, mA, 'gateTiming');
      await waitSince(cb, mB, 'gateTiming');
      send(ca, { type: 'gateInput', gateT: 0.3, boost: false });
      send(cb, { type: 'gateInput', gateT: 0.8, boost: false });
      const cd = await waitSince(ca, mA, 'countdown');
      ok(cd.field && cd.field.length === 18, `${label}: カウントダウン＋出走表18頭`);
      ok(cd.gate && cd.gate['テストA' + stamp].gateT === 0.3 && cd.gate['テストB' + stamp].gateT === 0.8,
        `${label}: タイミング合わせの入力結果がカウントダウンに同梱`);
      await waitSince(cb, mB, 'countdown');
      await waitSince(ca, mA, 'raceStart');
      await Promise.all([driveToFinish(ca), driveToFinish(cb)]);
      const [rA, rB] = await Promise.all([
        waitSince(ca, mA, 'results', 60000),
        waitSince(cb, mB, 'results', 60000),
      ]);
      ok(rA.standings.length === 18 && rB.standings.length === 18, `${label}: 両者に着順表18頭`);
    };

    // 経路1: 結果画面で A が「ロビーに戻る」(backToLobby) → 全員の準備がリセットされる
    const mkA = ca.inbox.length, mkB = cb.inbox.length;
    send(ca, { type: 'backToLobby' });
    const roomResetA = await waitSince(ca, mkA, 'room', 10000);
    const roomResetB = await waitSince(cb, mkB, 'room', 10000);
    ok(roomResetA.room.state === 'lobby' && roomResetA.room.code === code, '再戦: backToLobbyで同じ部屋がロビーに戻る');
    ok(roomResetA.room.players.length === 2 && roomResetA.room.distance === 2000, '再戦: メンバーと距離はそのまま');
    ok(roomResetA.room.players.every(p => p.ready === false), '再戦: 全員の準備が未完了にリセット（A側配信）');
    ok(roomResetB.room.players.every(p => p.ready === false), '再戦: 全員の準備が未完了にリセット（B側配信）');
    await rematchRace('再戦1回目');

    // 経路2（復旧）: backToLobby を送らず B がいきなり ready を送っても固まらない
    const rkA = ca.inbox.length, rkB = cb.inbox.length;
    send(cb, { type: 'ready', ready: true });
    const recPred = room => room.state === 'lobby'
      && (room.players.find(p => p.nickname === 'テストB' + stamp) || {}).ready === true;
    const roomRecA = await waitRoomWhere(ca, rkA, recPred);
    await waitRoomWhere(cb, rkB, recPred);
    const recPa = roomRecA.room.players.find(p => p.nickname === 'テストA' + stamp);
    ok(recPa && recPa.ready === false, '復旧: finished で ready を送ると自動でロビーに戻り、本人だけ準備ON・他はリセット済み');
    const ckA = ca.inbox.length, ckB = cb.inbox.length;
    send(ca, { type: 'ready', ready: true });
    await waitSince(ca, ckA, 'gateTiming');
    await waitSince(cb, ckB, 'gateTiming');
    send(ca, { type: 'gateInput', gateT: 0.8, boost: false });
    send(cb, { type: 'gateInput', gateT: 0.8, boost: false });
    await waitSince(ca, ckA, 'countdown');
    await waitSince(cb, ckB, 'countdown');
    ok(true, '復旧: 全員ready→タイミング合わせ→カウントダウンが始まる');
    ca.ws.close(); cb.ws.close();

    console.log('— 僅差リプレイ判定（部屋レース・フェーズ34追加分） —');
    // 判定関数 closeFinishOf はクライアント（public/index.html）の純粋関数。
    // 実ファイルから抽出して単体確認し、部屋レースの実 standings でも検証する。
    const htmlSrc = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
    const grabFn = re => { const m = htmlSrc.match(re); if (!m) throw new Error('抽出失敗: ' + re); return m[0]; };
    const closeFinishOf = new Function(
      grabFn(/const CLOSE_GAP_SEC = [0-9.]+;/) + '\n'
      + grabFn(/const PHOTO_GAP_SEC = [0-9.]+;/) + '\n'
      + grabFn(/function marginTerm\(diffSec\) \{[\s\S]*?\n\}/) + '\n'
      + grabFn(/function closeFinishOf\(standings\) \{[\s\S]*?\n\}/)
      + '\nreturn closeFinishOf;')();
    const mkStandings = (t1, t2) => [
      { nickname: 'X', horseName: '馬X', time: t1 }, { nickname: 'Y', horseName: '馬Y', time: t2 },
    ];
    // フェーズ38: 閾値はユーザー指定で 0.4秒 → 0.2秒 に変更（実測頻度 約28%）
    ok(closeFinishOf(mkStandings(100, 100.12)) !== null, '僅差判定: 着差0.12秒は発動');
    ok(closeFinishOf(mkStandings(100, 100.2)) !== null, '僅差判定: 着差0.20秒は発動（新閾値）');
    ok(closeFinishOf(mkStandings(100, 100.21)) === null, '僅差判定: 着差0.21秒は発動しない');
    ok(closeFinishOf(mkStandings(100, null)) === null, '僅差判定: 2着が未完走(time=null)は発動しない');
    // 写真判定フラグ: 写真判定の絵は着差 < 0.17秒（PHOTO_GAP_SEC）の場合だけ
    const ciPhoto = closeFinishOf(mkStandings(100, 100.1));
    ok(ciPhoto && ciPhoto.photo === true, '僅差判定: 着差0.10秒は写真判定フラグON');
    const ciEdge = closeFinishOf(mkStandings(100, 100.17));
    ok(ciEdge && ciEdge.photo === false, '僅差判定: 着差0.17秒は写真判定フラグOFF（< 0.17 が条件）');
    const ciWide = closeFinishOf(mkStandings(100, 100.19));
    ok(ciWide && ciWide.photo === false, '僅差判定: 着差0.19秒は発動するが写真判定フラグOFF（絵は出さない）');
    ok(closeFinishOf(mkStandings(100, 100.3)) === null, '僅差判定: 着差0.30秒は新閾値では発動しない');

    // 部屋レースで僅差を決定的に作る: 両者をゴール手前1190mまで進め、
    // 最後の pos を同タイミングで送って 1・2着の着差を ≈0 にする。
    const ca2 = await connect(a.token);
    const cb2 = await connect(b.token);
    await ca2.waitFor('welcome'); await cb2.waitFor('welcome');
    send(ca2, { type: 'createRoom', distance: 1200 });
    const closeRoom = await ca2.waitFor('room');
    send(cb2, { type: 'joinRoom', code: closeRoom.room.code });
    await cb2.waitFor('room');
    const cmA = ca2.inbox.length, cmB = cb2.inbox.length;
    send(ca2, { type: 'ready', ready: true });
    send(cb2, { type: 'ready', ready: true });
    await waitSince(ca2, cmA, 'gateTiming');
    send(ca2, { type: 'gateInput', gateT: 0.8, boost: false });
    send(cb2, { type: 'gateInput', gateT: 0.8, boost: false });
    await waitSince(ca2, cmA, 'countdown');
    await waitSince(ca2, cmA, 'raceStart');
    await Promise.all([driveToFinish(ca2, 1190), driveToFinish(cb2, 1190)]);
    await wait(300); // 両者の受理距離が 1190m に揃うのを待つ
    send(ca2, { type: 'pos', dist: 1200, lane: 3, speed: 17 });
    send(cb2, { type: 'pos', dist: 1200, lane: 3, speed: 17 });
    const [rcA, rcB] = await Promise.all([
      waitSince(ca2, cmA, 'results', 60000),
      waitSince(cb2, cmB, 'results', 60000),
    ]);
    ok(!rcA.standings[0].npc && !rcA.standings[1].npc, '部屋僅差: 1・2着は両プレイヤー');
    const closeGap = rcA.standings[1].time - rcA.standings[0].time;
    ok(closeGap <= 0.2, `部屋僅差: 1-2着の着差 ${closeGap.toFixed(3)}秒 ≤ 0.2秒（フェーズ38の閾値）`);
    const sig = r => r.standings.map(s => s.nickname + ':' + s.time).join('|');
    ok(sig(rcA) === sig(rcB), '部屋僅差: 両クライアントの着順・タイムが完全一致（サーバー確定値）');
    const ciA = closeFinishOf(rcA.standings), ciB = closeFinishOf(rcB.standings);
    ok(!!ciA && !!ciB && ciA.gap === ciB.gap && ciA.term === ciB.term && ciA.photo === ciB.photo && ciA.photo === true,
      `部屋僅差: 両クライアントで僅差判定が一致し発動（${ciA ? ciA.term : '—'}・写真判定フラグも一致）→ ボタン表示・自動再生の導線に乗る`);
    ca2.ws.close(); cb2.ws.close();

    console.log('— ゲートタイミング合わせ: タイムアウト自動確定（フェーズ35） —');
    // Bが最後まで入力しなくても、制限時間（テスト環境では2.5秒）で
    // 「ふつう（gateT 0.5）」として自動確定し、発走まで進むことを確認する
    // （フェーズ40: クライアント判定の易化に合わせ、ふつう の gateT は 0.8→0.5）。
    const ca3 = await connect(a.token);
    const cb3 = await connect(b.token);
    await ca3.waitFor('welcome'); await cb3.waitFor('welcome');
    send(ca3, { type: 'createRoom', distance: 1600 });
    const tRoom = await ca3.waitFor('room');
    send(cb3, { type: 'joinRoom', code: tRoom.room.code });
    await cb3.waitFor('room');
    const tmA = ca3.inbox.length, tmB = cb3.inbox.length;
    send(ca3, { type: 'ready', ready: true });
    send(cb3, { type: 'ready', ready: true });
    const gt3 = await waitSince(ca3, tmA, 'gateTiming');
    ok(gt3.timeoutSec === 2.5, 'タイムアウト: 制限時間（テスト環境2.5秒）が配信される');
    send(ca3, { type: 'gateInput', gateT: 0, boost: true }); // Aだけ入力。Bは無入力のまま
    const cdT = await waitSince(ca3, tmA, 'countdown', 15000);
    await waitSince(cb3, tmB, 'countdown', 15000);
    const gA3 = cdT.gate && cdT.gate['テストA' + stamp];
    const gB3 = cdT.gate && cdT.gate['テストB' + stamp];
    ok(gA3 && gA3.gateT === 0 && gA3.boost === true && gA3.auto === false,
      'タイムアウト: 入力した本人の判定（パーフェクト＋ブースト）がそのまま確定');
    ok(gB3 && gB3.gateT === 0.5 && gB3.boost === false && gB3.auto === true,
      'タイムアウト: 未入力者は制限時間で「ふつう（0.5秒）」として自動確定');
    await waitSince(ca3, tmA, 'raceStart', 10000);
    ok(true, 'タイムアウト: 自動確定のあと発走する（部屋が止まらない）');
    ca3.ws.close(); cb3.ws.close();

    console.log('— ロビーでの距離変更（フェーズ35追加） —');
    // 部屋を作った後でも、ロビーでホストが距離を変更できる。ゲストは変更不可。
    // 変更すると全員の準備が未完了にリセットされ、変更後の距離で発走する。
    const ca4 = await connect(a.token);
    const cb4 = await connect(b.token);
    await ca4.waitFor('welcome'); await cb4.waitFor('welcome');
    send(ca4, { type: 'createRoom', distance: 2000 });
    const dRoom = await ca4.waitFor('room');
    ok(dRoom.room.owner === 'テストA' + stamp, '距離変更: 部屋作成者がホストとして配信される');
    send(cb4, { type: 'joinRoom', code: dRoom.room.code });
    await cb4.waitFor('room');
    const dmB = cb4.inbox.length;
    send(cb4, { type: 'setDistance', distance: 2400 }); // ゲストが変更を試みる
    const guestErr = await waitSince(cb4, dmB, 'error', 5000);
    ok(/ホストだけ/.test(guestErr.message || ''), '距離変更: ゲストの変更は拒否される');
    const dmA = ca4.inbox.length, dmB2 = cb4.inbox.length;
    send(ca4, { type: 'ready', ready: true }); // 先にホストが ready しておく
    const roomReady = await waitRoomWhere(ca4, dmA, r => (r.players.find(p => p.nickname === 'テストA' + stamp) || {}).ready === true);
    ok(roomReady.room.distance === 2000, '距離変更: 変更前は作成時の2000m');
    send(ca4, { type: 'setDistance', distance: 1200 });
    const roomDistA = await waitRoomWhere(ca4, dmA, r => r.distance === 1200);
    const roomDistB = await waitRoomWhere(cb4, dmB2, r => r.distance === 1200);
    ok(roomDistA.room.raceName === '疾風スプリント', '距離変更: レース名も新しい距離に追随する');
    ok(roomDistB.room.distance === 1200, '距離変更: ゲストにも即時反映される');
    ok(roomDistA.room.players.every(p => p.ready === false), '距離変更: 変更すると全員の準備が未完了にリセットされる');
    const emA = ca4.inbox.length, emB = cb4.inbox.length;
    send(ca4, { type: 'ready', ready: true });
    send(cb4, { type: 'ready', ready: true });
    await waitSince(ca4, emA, 'gateTiming');
    send(ca4, { type: 'gateInput', gateT: 0.8, boost: false });
    send(cb4, { type: 'gateInput', gateT: 0.8, boost: false });
    const cdD = await waitSince(ca4, emA, 'countdown');
    ok(cdD.meta && cdD.meta.distance === 1200, '距離変更: カウントダウンの距離が変更後の1200m');
    await waitSince(ca4, emA, 'raceStart');
    await Promise.all([driveToFinish(ca4, 1200), driveToFinish(cb4, 1200)]);
    const rdA = await waitSince(ca4, emA, 'results', 90000);
    await waitSince(cb4, emB, 'results', 90000);
    ok(rdA.meta && rdA.meta.distance === 1200 && rdA.standings.length === 18, '距離変更: 変更後の1200mでレースが完走し結果が返る');
    ca4.ws.close(); cb4.ws.close();

    { // フェーズ40ブロックは独立スコープ（後段テストとの変数名衝突回避）
    console.log('— 部屋モードと部屋賭け（フェーズ40） —');
    // 賭けるモード: ロビーで出走表（18頭）が確定し、全員（出走者含む）が
    // レース前に賭けられる。全員が「賭ける/賭けない」を決めるまで発走しない。
    // 出走表が変わる操作（入退室・馬変更・モード切替・解散）は未精算の賭けを
    // 全額返金する。レースだけモードでは賭けAPIは無効。
    const profOf = async token => {
      const r = await fetch(BASE + '/api/auth', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token }) });
      return (await r.json()).profile;
    };
    const ca6 = await connect(a.token);
    const cb6 = await connect(b.token);
    await ca6.waitFor('welcome'); await cb6.waitFor('welcome');
    send(ca6, { type: 'createRoom', distance: 1200 });
    const p40Room = await ca6.waitFor('room');
    ok(p40Room.room.betMode === false, '部屋モード: デフォルトは「レースだけモード」');
    ok(Array.isArray(p40Room.room.field) && p40Room.room.field.length === 18, '部屋賭け: ロビーの時点で出走表18頭が確定・配信される');
    send(cb6, { type: 'joinRoom', code: p40Room.room.code });
    await cb6.waitFor('room');
    // レースだけモードでは roomBet は拒否され、残高も動かない
    const balAStart = (await profOf(a.token)).balance;
    const ngMark = ca6.inbox.length;
    send(ca6, { type: 'roomBet', betType: 'win', picks: [p40Room.room.field[0].nickname], stake: 100 });
    const ngErr = await waitSince(ca6, ngMark, 'error', 5000);
    ok(/賭けられません/.test(ngErr.message || ''), '部屋賭け: レースだけモードでは賭けが拒否される');
    ok((await profOf(a.token)).balance === balAStart, '部屋賭け: 拒否された賭けで残高は動かない');
    // ゲストはモードを切り替えられない。ホストが切り替えると全員に反映される
    const gmB = cb6.inbox.length;
    send(cb6, { type: 'setBetMode', betMode: true });
    const gmErr = await waitSince(cb6, gmB, 'error', 5000);
    ok(/ホストだけ/.test(gmErr.message || ''), '部屋モード: ゲストのモード切替は拒否される');
    const smA = ca6.inbox.length, smB = cb6.inbox.length;
    send(ca6, { type: 'setBetMode', betMode: true });
    const roomBetModeA = await waitRoomWhere(ca6, smA, r => r.betMode === true);
    await waitRoomWhere(cb6, smB, r => r.betMode === true);
    ok(roomBetModeA.room.field.length === 18, '部屋モード: 賭けるモードに切替後も出走表18頭が配信される');
    // Aが自分の出走馬にも賭けられる（出走者の自馬賭け可）。Bは「賭けない」
    const fieldNow = roomBetModeA.room.field;
    const balABefore = (await profOf(a.token)).balance;
    const balBBefore = (await profOf(b.token)).balance;
    const myEntry = fieldNow.find(f => f.nickname === 'テストA' + stamp);
    ok(!!myEntry, '部屋賭け: 出走表に自分の馬がいる');
    const betMark = ca6.inbox.length;
    send(ca6, { type: 'roomBet', betType: 'win', picks: [myEntry.nickname], stake: 300 });
    const betOk = await waitSince(ca6, betMark, 'roomBetOk', 5000);
    ok(betOk.balance === balABefore - 300 && betOk.bet.odds > 0, '部屋賭け: 自分の馬への単勝300Gを購入できる（残高が引かれる）');
    const dupMark = ca6.inbox.length;
    send(ca6, { type: 'roomBet', betType: 'win', picks: [myEntry.nickname], stake: 100 });
    const dupErr = await waitSince(ca6, dupMark, 'error', 5000);
    ok(/すでに賭けています/.test(dupErr.message || ''), '部屋賭け: 1レース1点まで（二重購入は拒否）');
    const roomWithBet = await waitRoomWhere(ca6, betMark, r => (r.bets || []).length === 1);
    ok(roomWithBet.room.players.find(p => p.nickname === 'テストA' + stamp).betDone === true, '部屋賭け: 購入すると本人の賭け済みフラグが全員に配信される');
    // 両者 ready でも、Bが賭けを決めるまでは発走しない
    const stA = ca6.inbox.length, stB = cb6.inbox.length;
    send(ca6, { type: 'ready', ready: true });
    send(cb6, { type: 'ready', ready: true });
    await wait(1000);
    ok(!ca6.inbox.slice(stA).some(m => m.type === 'gateTiming') && !cb6.inbox.slice(stB).some(m => m.type === 'gateTiming'),
      '部屋賭け: 全員readyでも、賭け未決定のメンバーがいれば発走しない');
    send(cb6, { type: 'roomBetSkip', skip: true });
    await waitSince(ca6, stA, 'gateTiming', 10000);
    await waitSince(cb6, stB, 'gateTiming', 10000);
    ok(true, '部屋賭け: 全員が賭ける/賭けないを決めるとタイミング合わせへ進む');
    send(ca6, { type: 'gateInput', gateT: 0.5, boost: false });
    send(cb6, { type: 'gateInput', gateT: 0.5, boost: false });
    const cd40 = await waitSince(ca6, stA, 'countdown', 10000);
    ok(cd40.field.map(f => f.horseName).join('|') === fieldNow.map(f => f.horseName).join('|'),
      '部屋賭け: レースの出走表はロビーで賭けた出走表と完全一致する');
    await waitSince(ca6, stA, 'raceStart', 10000);
    await Promise.all([driveToFinish(ca6, 1200), driveToFinish(cb6, 1200)]);
    const [res40A, res40B] = await Promise.all([
      waitSince(ca6, stA, 'results', 90000),
      waitSince(cb6, stB, 'results', 90000),
    ]);
    const brA = res40A.betResults && res40A.betResults['テストA' + stamp];
    ok(!!brA && typeof brA.won === 'boolean' && brA.stake === 300, '部屋賭け: 結果に自分の精算（betResults）が同梱される');
    const expectPayout = brA.won ? Math.floor(300 * brA.odds * (res40A.meta.grade === 'g1' ? 1.5 : 1)) : 0;
    ok(brA.payout === expectPayout, `部屋賭け: 払戻の計算が観戦賭けと同じ（${brA.won ? '的中' : '不的中'}・払戻 ${brA.payout}G）`);
    ok(res40B.betResults && res40B.betResults['テストA' + stamp] && res40B.betResults['テストA' + stamp].payout === brA.payout,
      '部屋賭け: 他のメンバーの精算結果も全員に配信される（友達の賭けが見える）');
    const prizeA = res40A.standings.find(s => s.nickname === 'テストA' + stamp).prize || 0;
    const prizeB = res40A.standings.find(s => s.nickname === 'テストB' + stamp).prize || 0;
    ok((await profOf(a.token)).balance === balABefore - 300 + prizeA + brA.payout,
      '部屋賭け: Aの残高 = 賭け前 − 賭け金 + 賞金 + 払戻（二重精算なし）');
    ok((await profOf(b.token)).balance === balBBefore + prizeB,
      '部屋賭け: 「賭けない」を選んだBの残高は賞金のみ増える');
    // 出走表が変わる操作（馬変更）で未精算の賭けは全額返金される
    const bkA = ca6.inbox.length, bkB = cb6.inbox.length;
    send(ca6, { type: 'backToLobby' });
    const roomBack = await waitRoomWhere(ca6, bkA, r => r.state === 'lobby' && r.betMode === true);
    const balA2 = (await profOf(a.token)).balance;
    const bet2Mark = ca6.inbox.length;
    send(ca6, { type: 'roomBet', betType: 'win', picks: [roomBack.room.field[0].nickname], stake: 300 });
    await waitSince(ca6, bet2Mark, 'roomBetOk', 5000);
    ok((await profOf(a.token)).balance === balA2 - 300, '部屋賭け: 再戦ロビーでも賭け直せる');
    const bCur = roomBack.room.players.find(p => p.nickname === 'テストB' + stamp);
    const bOther = b.profile.unlocked.find(id => id !== bCur.horseId);
    const rfB = cb6.inbox.length;
    send(cb6, { type: 'selectHorse', horseId: bOther });
    const roomRefunded = await waitRoomWhere(ca6, bet2Mark, r => (r.bets || []).length === 0);
    ok(roomRefunded.room.fieldVersion > roomBack.room.fieldVersion, '部屋賭け: 馬変更で出走表が引き直される（fieldVersion更新）');
    ok((await profOf(a.token)).balance === balA2, '部屋賭け: 出走表が変わると未精算の賭けは全額返金される');
    await waitRoomWhere(cb6, rfB, r => (r.bets || []).length === 0);
    // 解散: ゲストは解散できない。ホストが解散すると全員に通知され部屋が消える
    const dsB = cb6.inbox.length;
    send(cb6, { type: 'dissolveRoom' });
    const dsErr = await waitSince(cb6, dsB, 'error', 5000);
    ok(/ホストだけ/.test(dsErr.message || ''), '解散: ゲストの解散は拒否される');
    const dsA = ca6.inbox.length, dsB2 = cb6.inbox.length;
    send(ca6, { type: 'dissolveRoom' });
    const disA = await waitSince(ca6, dsA, 'roomDissolved', 5000);
    const disB = await waitSince(cb6, dsB2, 'roomDissolved', 5000);
    ok(disA.code === p40Room.room.code && disB.code === p40Room.room.code, '解散: ホスト・ゲスト両方に解散が通知される');
    const rejoinMark = cb6.inbox.length;
    send(cb6, { type: 'joinRoom', code: p40Room.room.code });
    const rejoinErr = await waitSince(cb6, rejoinMark, 'error', 5000);
    ok(/部屋が見つかりません/.test(rejoinErr.message || ''), '解散: 解散した部屋にはもう入れない');
    ca6.ws.close(); cb6.ws.close();
    }

    console.log('— ソロモード フロー —');
    const s = await auth('テストS' + stamp, 'pass-s');
    const cs = await connect(s.token);
    await cs.waitFor('welcome');
    send(cs, { type: 'soloStart', horseId: s.profile.unlocked[0] });
    const rs = await raceToFinish(cs, 'ソロ', 'テストS' + stamp);
    ok(!cs.inbox.some(m => m.type === 'gateTiming'), 'ソロ: タイミング合わせフェーズは挟まない（従来どおり即カウントダウン）');
    ok(rs.standings.length === 18, 'ソロ結果: 自分＋NPC17頭の着順表');
    ok(rs.standings.filter(x => !x.npc).length === 1, 'ソロ結果: 人間は1人だけ');
    cs.ws.close();

    console.log('— 追加フロー（1人用移植分） —');
    const api = async (p, body) => {
      const r = await fetch(BASE + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
      return { status: r.status, j: await r.json() };
    };
    const ri = await api('/api/raceinfo', { token: a.token, distance: 1600 });
    ok(ri.j.raceName === 'マイルグランプリ' && ['normal', 'g1'].includes(ri.j.grade), 'レース情報: 1600mはマイルグランプリ＋グレード抽選');
    const ri24 = await api('/api/raceinfo', { token: a.token, distance: 2400 });
    ok(ri24.j.raceName === '長距離ステイヤーズ' && ri24.j.distance === 2400, 'レース情報: 2400mは長距離ステイヤーズ');
    const riOld = await api('/api/raceinfo', { token: a.token, distance: 1500 });
    ok(riOld.j.distance === 2000, 'レース情報: 旧距離1500mは無効（2000mへフォールバック）');

    const reliefNg = await api('/api/relief', { token: a.token });
    ok(reliefNg.status === 400, '破産救済: 残高100G以上では拒否');

    const wf = await api('/api/watch/field', { token: a.token, distance: 1600 });
    ok(Array.isArray(wf.j.field) && wf.j.field.length === 18 && new Set(wf.j.field).size === 18, '観戦: 出走表は54頭から18頭');
    ok(wf.j.form && Object.keys(wf.j.form).length === 18, '観戦: 調子(form)が18頭分ある');

    const badStake = await api('/api/bet', { token: a.token, type: 'win', picks: [wf.j.field[0]], stake: 130, field: wf.j.field, grade: wf.j.grade });
    ok(badStake.status === 400, '賭け: 50G刻みでない賭け金を拒否');
    const badPicks = await api('/api/bet', { token: a.token, type: 'win', picks: [wf.j.field[0], wf.j.field[1]], stake: 100, field: wf.j.field, grade: wf.j.grade });
    ok(badPicks.status === 400, '賭け: 券種と頭数が合わない買い目を拒否');
    const balBefore = (await api('/api/auth', { token: a.token })).j.profile.balance;
    const bet = await api('/api/bet', { token: a.token, type: 'win', picks: [wf.j.field[0]], stake: 100, field: wf.j.field, grade: wf.j.grade });
    ok(bet.status === 200 && bet.j.balance === balBefore - 100, '賭け: 単勝100Gを購入できる');

    const mis = await api('/api/missions', { token: a.token });
    ok(Array.isArray(mis.j.missions) && mis.j.missions.length === 6, 'ミッション: 6件返る');
    // 未達成の請求拒否は「一度もレースしていない新規プレイヤー」で確認する。
    // Aは再戦フロー（フェーズ34）を含め複数レースを完走しており、勝敗次第で
    // first_win を達成済みの可能性があるため（以前からAの勝利で揺れる項目だった）。
    const fresh = await auth('未達成テスト' + stamp, 'pass-f');
    const claimNg = await api('/api/missions/claim', { token: fresh.token, id: 'first_win' });
    ok(claimNg.status === 400, 'ミッション: 未達成の請求を拒否');

    const cw = await connect(a.token);
    await cw.waitFor('welcome');
    send(cw, { type: 'watchStart' });
    const wcd = await cw.waitFor('countdown', 15000);
    ok(wcd.meta && wcd.meta.mode === 'watch' && wcd.meta.distance === 1600 && !!wcd.meta.going, '観戦: カウントダウン＋観戦メタ（距離・馬場）');
    ok(wcd.field.length === 18 && wcd.field.every(f => f.npc), '観戦: 出走表18頭は全てNPC');
    await cw.waitFor('raceStart', 15000);
    send(cw, { type: 'skip' }); // 1600m: 残り1000mまで早回し
    const wres = await cw.waitFor('results', 180000);
    ok(wres.standings.length === 18, '観戦: 結果に着順表18頭');
    ok(!!wres.betResult && typeof wres.betResult.won === 'boolean' && wres.betResult.payout >= 0, '観戦: 賭けが精算される');
    const profAfter = await api('/api/auth', { token: a.token });
    ok(profAfter.j.profile.balance === wres.betResult.balance, '観戦: 精算後の残高がサーバーと一致');
    cw.ws.close();

    const rk = await api('/api/ranking', { token: a.token });
    ok(rk.j.standings && rk.j.standings.length >= 19 && rk.j.standings.some(r => r.name === a.profile.nickname), 'ランキング: AI騎手18人＋自分（＋記録済みの勝者騎手）');
    const stt = await api('/api/stats', { token: a.token });
    ok(stt.j.betting && stt.j.betting.count >= 1 && stt.j.jockey && typeof stt.j.jockey.starts === 'number', '記録: 賭け・騎手の集計が返る');

    const r2 = await auth('救済テスト' + stamp, 'pass-r');
    const wf2 = await api('/api/watch/field', { token: r2.token, distance: 2000 });
    const bet2 = await api('/api/bet', { token: r2.token, type: 'trifecta', picks: wf2.j.field.slice(0, 3), stake: 9950, field: wf2.j.field, grade: wf2.j.grade });
    ok(bet2.status === 200 && bet2.j.balance === 50, '救済準備: 9950G賭けて残高50G（初期1万G前提）');
    const reliefOk = await api('/api/relief', { token: r2.token });
    ok(reliefOk.status === 200 && reliefOk.j.balance === 550, '破産救済: 残高100G未満で500G付与');
    const reliefDup = await api('/api/relief', { token: r2.token });
    ok(reliefDup.status === 400, '破産救済: 付与後は再請求不可');

    const c1k = await connect(s.token);
    await c1k.waitFor('welcome');
    send(c1k, { type: 'soloStart', horseId: s.profile.unlocked[0], distance: 1200 });
    const cd1k = await c1k.waitFor('countdown', 15000);
    ok(cd1k.meta && cd1k.meta.distance === 1200 && !!cd1k.meta.going, '1200m: カウントダウンのメタに距離と馬場');
    await c1k.waitFor('raceStart', 15000);
    await driveToFinish(c1k, 1200);
    const res1k = await c1k.waitFor('results', 90000);
    ok(res1k.standings.length === 18 && res1k.meta && res1k.meta.distance === 1200, '1200m: 結果が返る');
    c1k.ws.close();

    console.log('— 位置・順位の同期統一（フェーズ37） —');
    // 部屋レースで state 配信を数秒ぶん収録し、
    // (1) 両クライアントが受け取るペイロード（rt・rank・位置）が完全一致すること
    // (2) rank がサーバー側の並び規則（完走→未完走・未完走同士は距離降順）と一致すること
    // (3) クライアントの補間基盤（public/index.html から抽出）を2つ用意し、
    //     到着ジッターの違う条件で同じスナップショット列を流しても、同じ
    //     サーバー時刻で参照する各ランナーの位置が 0.5m 以内で一致すること
    // を確認する。人間プレイヤーは pos を送らない（サーバー受理位置は 0 で
    // 固定され、その値が全員へ同じく配られることも (1) に含まれる）。
    const ca5 = await connect(a.token);
    const cb5 = await connect(b.token);
    await ca5.waitFor('welcome'); await cb5.waitFor('welcome');
    send(ca5, { type: 'createRoom', distance: 2000 });
    const sRoom = await ca5.waitFor('room');
    send(cb5, { type: 'joinRoom', code: sRoom.room.code });
    await cb5.waitFor('room');
    const smA = ca5.inbox.length, smB = cb5.inbox.length;
    send(ca5, { type: 'ready', ready: true });
    send(cb5, { type: 'ready', ready: true });
    await waitSince(ca5, smA, 'gateTiming');
    send(ca5, { type: 'gateInput', gateT: 0.8, boost: false });
    send(cb5, { type: 'gateInput', gateT: 0.8, boost: false });
    await waitSince(ca5, smA, 'raceStart');
    await waitSince(cb5, smB, 'raceStart');
    await wait(1500); // NPC が十分に加速してから収録する
    const capMarkA = ca5.inbox.length, capMarkB = cb5.inbox.length;
    await wait(3000);
    const statesA = ca5.inbox.slice(capMarkA).filter(m => m.type === 'state');
    const statesB = cb5.inbox.slice(capMarkB).filter(m => m.type === 'state');
    ok(statesA.length >= 20 && statesB.length >= 20,
      `同期: state 配信を両者とも収録（A ${statesA.length}件 / B ${statesB.length}件）`);
    const byRtB = new Map(statesB.map(s => [s.rt, s]));
    let paired = 0, payloadMismatch = 0, rankBad = 0, rtBad = 0, prevRt = -1;
    for (const s of statesA) {
      if (!(typeof s.rt === 'number' && s.rt >= 0)) rtBad++;
      if (typeof s.rt === 'number' && s.rt < prevRt) rtBad++;
      if (typeof s.rt === 'number') prevRt = s.rt;
      const t = byRtB.get(s.rt);
      if (!t) continue;
      paired++;
      if (JSON.stringify(s.runners) !== JSON.stringify(t.runners)) payloadMismatch++;
      const rs = s.runners;
      const rankSet = new Set(rs.map(r => r.rank));
      if (rs.length !== 18 || rankSet.size !== 18 || Math.min(...rankSet) !== 1 || Math.max(...rankSet) !== 18) rankBad++;
      const unfin = rs.filter(r => !r.finished).sort((x, y) => x.rank - y.rank);
      for (let i = 1; i < unfin.length; i++) if (unfin[i].dist > unfin[i - 1].dist + 1e-9) rankBad++;
      const finRanks = rs.filter(r => r.finished).map(r => r.rank);
      const unfinRanks = rs.filter(r => !r.finished).map(r => r.rank);
      if (finRanks.length && unfinRanks.length && Math.max(...finRanks) > Math.min(...unfinRanks)) rankBad++;
    }
    ok(rtBad === 0, '同期: state にサーバーレース時刻 rt が付き単調非減少');
    ok(paired >= 20 && payloadMismatch === 0,
      `同期: 両クライアントの state ペイロード（位置・順位）が完全一致（突合 ${paired} 件）`);
    ok(rankBad === 0, '同期: rank は 1〜18 の連番で並び規則（完走が先・未完走は距離降順）と一致');
    // (3) 補間の一致: 同期基盤を抽出して到着条件の違う2クライアントを模す
    const syncSrc = htmlSrc.match(/const INTERP_DELAY_SEC[\s\S]*?フェーズ37 同期基盤（ここまで） ==== \*\//);
    ok(!!syncSrc, '同期: クライアント同期基盤（index.html）を抽出できる');
    if (syncSrc) {
      const mkSyncClient = () => new Function(
        syncSrc[0] + '\nreturn { noteStateRt, estServerRt, pushSnapshot, sampleSnapshots, INTERP_DELAY_SEC };')();
      const stream = statesA.filter(s => typeof s.rt === 'number');
      // 補間の正確さ: スナップショットの時刻ちょうどでは配信値そのものが返る
      const simExact = mkSyncClient();
      for (const s of stream) { simExact.noteStateRt(s.rt, 100 + s.rt + 0.03); simExact.pushSnapshot(s.rt, s.runners); }
      const midSnap = stream[Math.floor(stream.length / 2)];
      const atKnot = simExact.sampleSnapshots(midSnap.rt);
      let knotErr = 0;
      for (const r of midSnap.runners) {
        const v = atKnot.get(r.nickname);
        if (v) knotErr = Math.max(knotErr, Math.abs(v.d - r.dist), Math.abs(v.l - r.lane));
      }
      ok(knotErr <= 0.001, `同期: 補間はスナップショット時刻で配信値と一致（最大誤差 ${knotErr.toFixed(3)}）`);
      // 到着モデル: A=基準遅延20ms、B=基準38ms、どちらもジッター0〜25ms。
      // 両者とも最小遅延サンプルで時計オフセットを推定するため、推定差は
      // 基準遅延の差（18ms）前後に収まり、17m/s でも 0.31m 程度のズレ見込み。
      let seed = 987654321;
      const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
      const simA = mkSyncClient(), simB = mkSyncClient();
      const T0 = 100.0;
      for (const s of stream) {
        simA.noteStateRt(s.rt, T0 + s.rt + 0.020 + rnd() * 0.025); simA.pushSnapshot(s.rt, s.runners);
        simB.noteStateRt(s.rt, T0 + s.rt + 0.038 + rnd() * 0.025); simB.pushSnapshot(s.rt, s.runners);
      }
      const firstRt = stream[0].rt, lastRt = stream[stream.length - 1].rt;
      let maxDiffD = 0, maxDiffL = 0, queries = 0;
      for (let q = firstRt + 0.6; q <= lastRt - 0.3; q += 0.23) {
        const perfQ = T0 + q + 0.06; // 両クライアントが「同じ壁時計の瞬間」に描く場面
        const rtA = simA.estServerRt(perfQ) - simA.INTERP_DELAY_SEC;
        const rtB = simB.estServerRt(perfQ) - simB.INTERP_DELAY_SEC;
        if (rtA == null || rtB == null || rtA < firstRt || rtB < firstRt || rtA > lastRt || rtB > lastRt) continue;
        const posA = simA.sampleSnapshots(rtA), posB = simB.sampleSnapshots(rtB);
        queries++;
        for (const [nick, va] of posA) {
          const vb = posB.get(nick);
          if (!vb) continue;
          maxDiffD = Math.max(maxDiffD, Math.abs(va.d - vb.d));
          maxDiffL = Math.max(maxDiffL, Math.abs(va.l - vb.l));
        }
      }
      ok(queries >= 8, `同期: 2クライアント比較のクエリ数 ${queries}`);
      ok(maxDiffD <= 0.5,
        `同期: 到着ジッターが違っても同じ瞬間の描画位置が一致（距離の最大差 ${maxDiffD.toFixed(3)}m ≤ 0.5m）`);
      ok(maxDiffL <= 0.1,
        `同期: 横位置も一致（最大差 ${maxDiffL.toFixed(3)}レーン ≤ 0.1）`);
    }
    ca5.ws.close(); cb5.ws.close();

    console.log(failures === 0 ? '\n🎉 ALL PASS' : `\n💥 ${failures} FAILURES`);
    process.exitCode = failures === 0 ? 0 : 1;
  } catch (e) {
    console.error('💥 テスト例外:', e.message);
    process.exitCode = 1;
  } finally {
    server.kill();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}
main();
