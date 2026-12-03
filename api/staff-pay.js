const crypto = require('crypto');
const Stripe = require('stripe');
const { getDb } = require('./_firebase');
const { encrypt, decrypt, normalizeCardNumber } = require('./_cardstore');
const { loadAllRecords, loadRecordById, saveRecordById, loadCardsOf, cardsSignature, isRejected } = require('./_paystore');
const { upsertPayment, listPayments } = require('./_payments');
const {
  MAX_PDF_BYTES, KINDS, numberKey, getVerifiedOwner, setVerifiedOwner, saveStatement, listStatements, deleteStatement, clearVerifiedOwner
} = require('./_docstore');

// 受付スタッフ用：カードの本人確認、診察券番号での請求、請求履歴。
// お金が動くため、スタッフ用の合言葉（環境変数 STAFF_PIN）がないと一切使えない。

const MAX_AMOUNT = 200000; // 1回の請求の上限（円）。誤入力の事故防止
const PIN_FAIL_LIMIT = 10;
const PIN_FAIL_WINDOW_MS = 10 * 60 * 1000;

function pinMatches(given) {
  const expected = process.env.STAFF_PIN || '';
  const a = crypto.createHash('sha256').update(String(given || '')).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

// 合言葉の総当たり対策：失敗が続いたら一定時間ロックする（全員共通の記録）
async function pinLocked() {
  const snap = await getDb().ref('staffPinFails').once('value');
  const fails = (snap.val() || []).filter(t => Date.now() - t < PIN_FAIL_WINDOW_MS);
  return fails.length >= PIN_FAIL_LIMIT;
}

async function recordPinFail() {
  const ref = getDb().ref('staffPinFails');
  const snap = await ref.once('value');
  const fails = (snap.val() || []).filter(t => Date.now() - t < PIN_FAIL_WINDOW_MS);
  fails.push(Date.now());
  await ref.set(fails);
}

// 診察券番号：全角→半角、先頭の0を除いた形（007201 と 7201 は同じ番号）
function parseCardNumber(value) {
  return normalizeCardNumber(value);
}

// 保存済みの番号（先頭の0つきで登録されたもの）も、同じ形にそろえて比べる
const sameNumber = (stored, cardNumber) => normalizeCardNumber(stored) === cardNumber;

// 受付が確認済みにした診察券番号から、請求先を探す
async function findVerified(cardNumber) {
  const all = await loadAllRecords();
  for (const { id, record } of all) {
    if (!sameNumber(record.verifiedCardNumber, cardNumber) || !record.paymentMethodId) continue;
    const cards = await loadCardsOf(record);
    const card = cards.find(c => sameNumber(c.cardNumber, cardNumber));
    if (!card) continue; // 本人が診察券を削除していたら請求しない
    return { id, record, card };
  }
  return null;
}

// この診察券番号を自己登録している人（patientCards の持ち主）を全員探す
async function findCardOwners(cardNumber) {
  const snap = await getDb().ref('patientCards').once('value');
  const all = snap.val() || {};
  const owners = [];
  for (const [ownerId, raw] of Object.entries(all)) {
    try {
      const card = decrypt(raw).find(c => sameNumber(c.cardNumber, cardNumber));
      if (card) owners.push({ ownerId, name: card.name, birth: card.birth });
    } catch (e) {
      // 復号できない記録は読み飛ばす
    }
  }
  return owners;
}

// 受付の画面に出す：登録している人・確認済みの人・アップロード済みの明細書
async function docOverview(cardNumber) {
  const [owners, verifiedOwnerId, statements] = await Promise.all([
    findCardOwners(cardNumber), getVerifiedOwner(cardNumber), listStatements(cardNumber)
  ]);
  return {
    owners: owners.map(o => Object.assign({}, o, { verified: o.ownerId === verifiedOwnerId })),
    statements
  };
}

// 確認済みの一覧：カード決済の確認済み・診療明細書の確認済みを、診察券ごとにまとめる
async function listVerified() {
  const [cardsSnap, docSnap, allRecords] = await Promise.all([
    getDb().ref('patientCards').once('value'),
    getDb().ref('verifiedCards').once('value'),
    loadAllRecords()
  ]);

  // 診察券の持ち主ごとの診察券
  const cardsByOwner = new Map();
  for (const [ownerId, raw] of Object.entries(cardsSnap.val() || {})) {
    try { cardsByOwner.set(ownerId, decrypt(raw)); } catch (e) { /* 読めない記録は飛ばす */ }
  }

  const rows = new Map();
  const rowOf = (ownerId, number, card) => {
    const key = ownerId + '|' + number;
    if (!rows.has(key)) {
      rows.set(key, { cardNumber: number, name: card.name, birth: card.birth, ownerId, pay: null, doc: null });
    }
    return rows.get(key);
  };

  // カード決済：受付で確認済みにしたカード
  for (const { id, record } of allRecords) {
    const n = normalizeCardNumber(record.verifiedCardNumber);
    if (!n || !record.paymentMethodId || typeof record.cardsPath !== 'string') continue;
    const ownerId = record.cardsPath.split('/')[1];
    const card = (cardsByOwner.get(ownerId) || []).find(c => sameNumber(c.cardNumber, n));
    if (!card) continue;
    rowOf(ownerId, n, card).pay = { ref: id, brand: record.brand, last4: record.last4, at: record.verifiedAt || 0 };
  }

  // 診療明細書：受付で確認済みにした診察券
  const docMap = new Map();
  for (const [nKey, raw] of Object.entries(docSnap.val() || {})) {
    try { docMap.set(nKey, decrypt(raw)); } catch (e) { /* 読めない記録は飛ばす */ }
  }
  for (const [ownerId, cards] of cardsByOwner) {
    for (const card of cards) {
      const n = normalizeCardNumber(card.cardNumber);
      if (!n) continue;
      const v = docMap.get(numberKey(n));
      if (v && v.ownerId === ownerId) rowOf(ownerId, n, card).doc = { at: v.at || 0 };
    }
  }

  const items = Array.from(rows.values());
  items.sort((a, b) => Math.max((b.pay && b.pay.at) || 0, (b.doc && b.doc.at) || 0) - Math.max((a.pay && a.pay.at) || 0, (a.doc && a.doc.at) || 0));
  return items;
}

// PDFまとめ読み取り用：診察券番号ごとに「LINEに登録している人」「確認済みか」「請求できるか」「同じ日の明細書」をまとめて調べる
async function batchCheck(items) {
  const [cardsSnap, allRecords] = await Promise.all([getDb().ref('patientCards').once('value'), loadAllRecords()]);

  const ownersByNum = new Map();
  for (const [ownerId, raw] of Object.entries(cardsSnap.val() || {})) {
    let cards;
    try { cards = decrypt(raw); } catch (e) { continue; }
    for (const c of cards) {
      const n = normalizeCardNumber(c.cardNumber);
      if (!n) continue;
      if (!ownersByNum.has(n)) ownersByNum.set(n, []);
      ownersByNum.get(n).push({ ownerId, name: c.name });
    }
  }

  const chargeByNum = new Map();
  for (const { record } of allRecords) {
    const n = normalizeCardNumber(record.verifiedCardNumber);
    if (!n || !record.paymentMethodId) continue;
    const cards = await loadCardsOf(record);
    const card = cards.find(c => sameNumber(c.cardNumber, n));
    if (card) chargeByNum.set(n, { name: card.name, brand: record.brand, last4: record.last4 });
  }

  return Promise.all(items.map(async it => {
    const n = it.cardNumber;
    const owners = ownersByNum.get(n) || [];
    const out = { cardNumber: n, registered: owners.length > 0, docVerified: false, docName: null, charge: chargeByNum.get(n) || null, existing: [] };
    if (owners.length === 0) return out;
    const verifiedOwnerId = await getVerifiedOwner(n);
    const docOwner = owners.find(o => o.ownerId === verifiedOwnerId);
    out.docVerified = !!docOwner;
    out.docName = docOwner ? docOwner.name : null;
    if (it.date) {
      out.existing = (await listStatements(n)).filter(s => s.date === it.date).map(s => ({ id: s.id, kind: s.kind }));
    }
    return out;
  }));
}

async function writeLog(entry) {
  await getDb().ref('payLog').push(encrypt(Object.assign({ at: Date.now() }, entry)));
}

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');

  if (req.method !== 'POST') {
    res.status(405).end();
    return;
  }
  if (!process.env.STRIPE_SECRET_KEY || !process.env.STAFF_PIN) {
    res.status(503).json({ error: 'not configured' });
    return;
  }

  try {
    if (await pinLocked()) {
      res.status(429).json({ error: 'locked' });
      return;
    }
    if (!pinMatches(req.headers['x-staff-pin'])) {
      await recordPinFail();
      res.status(401).json({ error: 'unauthorized' });
      return;
    }

    const body = req.body || {};

    // 合言葉の確認だけ
    if (body.action === 'ping') {
      res.status(200).json({ ok: true });
      return;
    }

    // 受付の確認待ちの登録一覧：自己申告の診察券と、カードの種類・下4桁
    if (body.action === 'pending') {
      const all = await loadAllRecords();
      const verifiedNumbers = new Set(all.map(a => normalizeCardNumber(a.record.verifiedCardNumber)).filter(Boolean));
      const items = [];
      const rejected = [];
      for (const { id, record } of all) {
        if (!record.paymentMethodId || record.verifiedCardNumber) continue;
        const cards = await loadCardsOf(record);
        if (isRejected(record, cards)) {
          // 受付が「不一致」にしたもの（患者さんが診察券の内容を直すまで、確認待ちには出さない）
          rejected.push({
            ref: id, brand: record.brand, last4: record.last4, rejectedAt: record.rejection.at,
            cards: cards.map(c => ({ cardNumber: c.cardNumber, name: c.name, birth: c.birth }))
          });
          continue;
        }
        items.push({
          ref: id,
          brand: record.brand,
          last4: record.last4,
          registeredAt: record.consentAt,
          // taken: すでに別の人のカードが、この診察券番号で確認済み
          cards: cards.map(c => ({
            cardNumber: c.cardNumber, name: c.name, birth: c.birth, taken: verifiedNumbers.has(normalizeCardNumber(c.cardNumber))
          }))
        });
      }
      items.sort((a, b) => b.registeredAt - a.registeredAt);
      rejected.sort((a, b) => b.rejectedAt - a.rejectedAt);
      res.status(200).json({ items, rejected });
      return;
    }

    // 確認済みの一覧
    if (body.action === 'verified-list') {
      res.status(200).json({ items: await listVerified() });
      return;
    }

    // 確認の取り消し（間違えて確認済みにしたとき）：カードも診察券も、そのまま残り、確認待ちに戻る
    if (body.action === 'unverify-card') {
      const ref = String(body.ref || '');
      if (!/^[0-9a-f]{64}$/.test(ref)) {
        res.status(400).json({ error: 'invalid input' });
        return;
      }
      const record = await loadRecordById(ref);
      if (!record || !record.verifiedCardNumber) {
        res.status(404).json({ error: 'not found' });
        return;
      }
      delete record.verifiedCardNumber;
      delete record.verifiedAt;
      await saveRecordById(ref, record);
      res.status(200).json({ ok: true });
      return;
    }

    if (body.action === 'unverify-doc') {
      const cardNumber = parseCardNumber(body.cardNumber);
      const ownerId = String(body.ownerId || '');
      if (!cardNumber || !/^[0-9a-f]{64}$/.test(ownerId)) {
        res.status(400).json({ error: 'invalid input' });
        return;
      }
      if ((await getVerifiedOwner(cardNumber)) !== ownerId) {
        res.status(409).json({ error: 'not verified' });
        return;
      }
      await clearVerifiedOwner(cardNumber);
      res.status(200).json({ ok: true });
      return;
    }

    // 診察券番号と氏名・生年月日が合わないとき：患者さんの画面にお知らせを出す（LINEのメッセージは送らない）
    if (body.action === 'reject' || body.action === 'unreject') {
      const ref = String(body.ref || '');
      if (!/^[0-9a-f]{64}$/.test(ref)) {
        res.status(400).json({ error: 'invalid input' });
        return;
      }
      const record = await loadRecordById(ref);
      if (!record || !record.paymentMethodId) {
        res.status(404).json({ error: 'not found' });
        return;
      }
      if (body.action === 'reject') {
        if (record.verifiedCardNumber) {
          res.status(409).json({ error: 'already verified' });
          return;
        }
        record.rejection = { sig: cardsSignature(await loadCardsOf(record)), at: Date.now() };
      } else {
        delete record.rejection;
      }
      await saveRecordById(ref, record);
      res.status(200).json({ ok: true });
      return;
    }

    // 確認済みにする：受付で本人と診察券を確かめたあとに押す
    if (body.action === 'verify') {
      const ref = String(body.ref || '');
      const cardNumber = parseCardNumber(body.cardNumber);
      if (!/^[0-9a-f]{64}$/.test(ref) || !cardNumber) {
        res.status(400).json({ error: 'invalid input' });
        return;
      }
      const record = await loadRecordById(ref);
      if (!record || !record.paymentMethodId) {
        res.status(404).json({ error: 'not found' });
        return;
      }
      const cards = await loadCardsOf(record);
      if (!cards.some(c => sameNumber(c.cardNumber, cardNumber))) {
        res.status(400).json({ error: 'card number not registered' });
        return;
      }
      // 同じ診察券番号を別の人が確認済みにしていたら、そちらは取り消す（請求先は1人だけ）
      const all = await loadAllRecords();
      for (const other of all) {
        if (other.id !== ref && sameNumber(other.record.verifiedCardNumber, cardNumber)) {
          delete other.record.verifiedCardNumber;
          delete other.record.verifiedAt;
          await saveRecordById(other.id, other.record);
        }
      }
      record.verifiedCardNumber = cardNumber;
      record.verifiedAt = Date.now();
      delete record.rejection;
      await saveRecordById(ref, record);
      // 診察券と本人を確かめたので、診療明細書も、同じ人の分を確認済みにする（2回押さなくてよいように）
      const ownerId = typeof record.cardsPath === 'string' ? record.cardsPath.split('/')[1] : '';
      if (/^[0-9a-f]{64}$/.test(ownerId)) await setVerifiedOwner(cardNumber, ownerId);
      res.status(200).json({ ok: true });
      return;
    }

    // 請求先の確認：診察券番号から、確認済みのカードを探す
    if (body.action === 'lookup') {
      const cardNumber = parseCardNumber(body.cardNumber);
      if (!cardNumber) {
        res.status(400).json({ error: 'invalid input' });
        return;
      }
      const found = await findVerified(cardNumber);
      if (!found) {
        res.status(200).json({ found: false });
        return;
      }
      res.status(200).json({
        found: true,
        name: found.card.name,
        brand: found.record.brand,
        last4: found.record.last4
      });
      return;
    }

    // 請求
    if (body.action === 'charge') {
      const cardNumber = parseCardNumber(body.cardNumber);
      const amount = body.amount;
      const key = String(body.idempotencyKey || '');
      if (!cardNumber || !Number.isInteger(amount) || amount < 1 || amount > MAX_AMOUNT || !/^[\w-]{16,64}$/.test(key)) {
        res.status(400).json({ error: 'invalid input' });
        return;
      }
      const found = await findVerified(cardNumber);
      if (!found) {
        res.status(200).json({ ok: false, reason: 'not_verified' });
        return;
      }

      // 領収書の発行日つきの請求（PDFまとめ読み取り）：同じ日・同じ金額を請求済みなら、二重請求を止める
      const receiptDate = /^\d{4}-\d{2}-\d{2}$/.test(String(body.receiptDate || '')) ? String(body.receiptDate) : '';
      if (receiptDate) {
        const dup = (await listPayments(cardNumber)).some(p =>
          p.receiptDate === receiptDate && p.amount === amount && p.status === 'succeeded' && !p.refunded);
        if (dup) {
          res.status(200).json({ ok: false, reason: 'already_charged' });
          return;
        }
      }

      const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
      let intent;
      try {
        intent = await stripe.paymentIntents.create({
          amount,
          currency: 'jpy',
          customer: found.record.customerId,
          payment_method: found.record.paymentMethodId,
          off_session: true,
          confirm: true,
          description: '診療費',
          metadata: receiptDate ? { cardNumber, receiptDate } : { cardNumber }
        }, { idempotencyKey: key });
      } catch (e) {
        // カード会社に断られた場合（残高不足・認証が必要など）
        if (e && e.type === 'StripeCardError') {
          const reason = e.code === 'authentication_required' ? 'authentication_required' : (e.code || 'declined');
          await writeLog({ cardNumber, amount, ok: false, reason, piId: e.payment_intent && e.payment_intent.id });
          res.status(200).json({ ok: false, reason });
          return;
        }
        throw e;
      }

      const ok = intent.status === 'succeeded';
      await writeLog({ cardNumber, amount, ok, reason: ok ? null : intent.status, piId: intent.id });
      if (ok) {
        // 患者さんの支払い履歴用。あとから届く Webhook でも、同じ決済IDで上書き・追記される
        await upsertPayment(cardNumber, intent.id, {
          amount, status: 'succeeded', at: Date.now(),
          brand: found.record.brand, last4: found.record.last4,
          ...(receiptDate ? { receiptDate } : {})
        });
      }
      res.status(200).json({ ok, reason: ok ? null : intent.status });
      return;
    }

    // 直近の請求履歴
    if (body.action === 'recent') {
      const snap = await getDb().ref('payLog').orderByKey().limitToLast(30).once('value');
      const raw = snap.val() || {};
      const items = Object.values(raw).map(r => {
        try { return decrypt(r); } catch (e) { return null; }
      }).filter(Boolean);
      items.sort((a, b) => b.at - a.at);
      res.status(200).json({ items });
      return;
    }

    // ── PDFまとめ読み取り ──────────────
    if (body.action === 'batch-check') {
      const raw = Array.isArray(body.items) ? body.items : [];
      if (raw.length === 0 || raw.length > 100) {
        res.status(400).json({ error: 'invalid input' });
        return;
      }
      const items = [];
      for (const it of raw) {
        const cardNumber = parseCardNumber(it && it.cardNumber);
        const date = it && /^\d{4}-\d{2}-\d{2}$/.test(String(it.date || '')) ? String(it.date) : '';
        items.push({ cardNumber, date });
      }
      const valid = items.filter(i => i.cardNumber);
      const results = valid.length ? await batchCheck(valid) : [];
      let k = 0;
      res.status(200).json({ results: items.map(i => (i.cardNumber ? results[k++] : null)) });
      return;
    }

    // ── 診療明細書（患者さんがLINEの診察券から見る） ──────────────

    // この診察券番号を自己登録している人の一覧と、受付で確認済みかどうか
    if (body.action === 'doc-candidates') {
      const cardNumber = parseCardNumber(body.cardNumber);
      if (!cardNumber) {
        res.status(400).json({ error: 'invalid input' });
        return;
      }
      res.status(200).json(await docOverview(cardNumber));
      return;
    }

    // 確認済みにする：診察券と本人を受付で確かめたあとに押す（番号ごとに持ち主は1人だけ）
    if (body.action === 'doc-verify') {
      const cardNumber = parseCardNumber(body.cardNumber);
      const ownerId = String(body.ownerId || '');
      if (!cardNumber || !/^[0-9a-f]{64}$/.test(ownerId)) {
        res.status(400).json({ error: 'invalid input' });
        return;
      }
      const owners = await findCardOwners(cardNumber);
      if (!owners.some(o => o.ownerId === ownerId)) {
        res.status(400).json({ error: 'card number not registered' });
        return;
      }
      await setVerifiedOwner(cardNumber, ownerId);
      res.status(200).json(await docOverview(cardNumber));
      return;
    }

    if (body.action === 'doc-upload') {
      const cardNumber = parseCardNumber(body.cardNumber);
      const date = String(body.date || '');
      const kind = String(body.kind || '');
      const b64 = String(body.pdfBase64 || '');
      if (!cardNumber || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !KINDS[kind] || !b64) {
        res.status(400).json({ error: 'invalid input' });
        return;
      }
      const pdf = Buffer.from(b64, 'base64');
      if (pdf.length === 0 || pdf.length > MAX_PDF_BYTES) {
        res.status(400).json({ error: 'file too large' });
        return;
      }
      if (pdf.subarray(0, 5).toString('latin1') !== '%PDF-') {
        res.status(400).json({ error: 'not a pdf' });
        return;
      }
      // まとめ読み取りから：確認済みの診察券だけに置く。同じ日・同じ種類があれば差し替える
      if (body.requireVerified) {
        const owners = await findCardOwners(cardNumber);
        const verifiedOwnerId = await getVerifiedOwner(cardNumber);
        if (!owners.some(o => o.ownerId === verifiedOwnerId)) {
          res.status(409).json({ error: 'not verified' });
          return;
        }
      }
      if (body.replace) {
        const same = (await listStatements(cardNumber)).filter(s => s.date === date && s.kind === kind);
        for (const s of same) await deleteStatement(cardNumber, s.id);
      }
      await saveStatement(cardNumber, date, kind, pdf);
      if (body.light) {
        res.status(200).json({ ok: true });
        return;
      }
      res.status(200).json(await docOverview(cardNumber));
      return;
    }

    if (body.action === 'doc-delete') {
      const cardNumber = parseCardNumber(body.cardNumber);
      const id = String(body.id || '');
      if (!cardNumber || !/^[0-9a-f]{16}$/.test(id)) {
        res.status(400).json({ error: 'invalid input' });
        return;
      }
      await deleteStatement(cardNumber, id);
      res.status(200).json(await docOverview(cardNumber));
      return;
    }

    res.status(400).json({ error: 'invalid action' });
  } catch (e) {
    console.error('staff-pay api error:', e.message);
    res.status(500).json({ error: 'server error' });
  }
};
