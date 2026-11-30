// drop-catch: bot long-only untuk race BTC 24 jam btc-race-24h-20261130-0200.
//
// Pandangan pasar (Bosku, 30 Nov 18:04 WIB): BTC kemungkinan DROP selama
// 24 jam race (1 Des 05:03 - 2 Des 05:03 WIB). Kalau sempat naik sekali,
// paling mentok di 61.500, habis itu drop lagi. Harga saat dibangun ~59.650.
//
// Karena harness long-only (tidak ada short), bot TIDAK bisa untung dari
// jatuhnya harga secara langsung. Strateginya:
//   1. Selama harga jatuh: tahan cash, JANGAN menangkap pisau jatuh.
//   2. Beli hanya setelah drop nyata dari puncak terakhir (>=120 bps)
//      DAN pantulan sudah terkonfirmasi (close pulih >=30 bps dari dasar).
//   3. Jual cepat saat pantulan naik: separuh di +100 bps, sisanya ikut
//      trailing stop 60 bps; jual semua kalau harga mendekati plafon
//      Bosku 61.500 (di >=61.300) karena habis itu drop lagi.
//   4. Stop loss ketat -80 bps dari harga beli di setiap posisi.
//   5. Maksimal 1 order per balasan (pelajaran race 4 jam: beberapa fill
//      dalam satu bar menaikkan impact berlipat - pool walk).
//
// Protokol: agent-fun/bars-replay/v1, JSON-lines di stdin/stdout.
// Harga dan kuantitas adalah string integer pada skalanya masing-masing;
// di sini dipakai sebagai number (aman: nilai mentah < 2^53).

import * as readline from "node:readline";

// ---- Parameter strategi (semua dalam bps kecuali dinyatakan lain) ----
const DIP_BPS = 200;
const BOUNCE_CONFIRM_BPS = 30;
const STILL_DIP_BPS = 80; // saat beli, harga masih >=80 bps di bawah puncak
const ENTRY_NOTIONAL_USD = 1000;
const TP1_BPS = 150; // jual separuh saat untung segini
const TRAIL_BPS = 100; // trailing stop (jarak dari puncak sejak beli)
const TRAIL_ARM_BPS = 60; // trailing aktif begitu untung mencapai segini
const SL_BPS = 80;
const CEILING_USD = 61500; // plafon Bosku: harga mentok lalu drop
const CEILING_SELL_USD = 61300; // jual semua sebelum menyentuh plafon
const CEILING_NOBUY_USD = 61008; // jangan beli kalau sudah dekat plafon
const HOLD_TIMEOUT_BARS = 480; // jual semua kalau posisi basi
const COOLDOWN_BARS = 20; // jeda setelah keluar sebelum beli lagi
const MAX_SLIPPAGE_BPS = 100;

const BPS = 10000;

type Order = {
  side: string;
  client_id: string;
  symbol: string;
  notional_quote_units?: string;
  qty?: string;
  max_slippage_bps: number;
};

let symbol = "CBBTC";
let priceScale = 5;
let qtyScale = 8;
let quoteScale = 6;
let warmupBars = 240;
let cashUnits = 0;

let barIndex = -1; // hitungan bar yang sudah diproses
let sessionPeak = 0; // close tertinggi sejak warmup (tidak pernah lupa)

// Status dip
let armed = false; // harga sudah drop >= DIP_BPS dari puncak
let trough = 0; // close terendah sejak armed
let troughBar = -1;

// Status posisi (dipelihara dari laporan fill)
let posQty = 0; // kuantitas mentah yang dipegang
let entryPrice = 0; // harga fill beli (unit harga), rata-rata tertimbang
let entryBar = -1;
let tp1Taken = false;
let peakSinceEntry = 0; // close tertinggi sejak beli
let cooldownUntil = -1;

// Order yang masih menunggu fill (maks 1 karena 1 order/balasan)
let pendingId = "";
let pendingSide = "";

let orderSeq = 0;

function priceUsd(raw: number): number {
  return raw / Math.pow(10, priceScale);
}

function toQuoteUnits(usd: number): string {
  return String(Math.round(usd * Math.pow(10, quoteScale)));
}

function trailingPeak(): number {
  // Puncak sesi (tertinggi sejak warmup): supaya drop perlahan yang
  // berlangsung berjam-jam tetap terdeteksi sebagai dip nyata.
  return sessionPeak;
}

function reply(seq: number, orders: Order[]): void {
  process.stdout.write(
    JSON.stringify({ type: "reply", seq: seq, orders: orders }) + "\n",
  );
}

function buyOrder(notionalUsd: number): Order {
  orderSeq += 1;
  const id = "d" + orderSeq;
  pendingId = id;
  pendingSide = "buy";
  return {
    side: "buy",
    client_id: id,
    symbol: symbol,
    notional_quote_units: toQuoteUnits(notionalUsd),
    max_slippage_bps: MAX_SLIPPAGE_BPS,
  };
}

function sellOrder(qtyRaw: number): Order {
  orderSeq += 1;
  const id = "x" + orderSeq;
  pendingId = id;
  pendingSide = "sell";
  return {
    side: "sell",
    client_id: id,
    symbol: symbol,
    qty: String(Math.floor(qtyRaw)),
    max_slippage_bps: MAX_SLIPPAGE_BPS,
  };
}

function handleFills(fills: any[]): void {
  for (const f of fills || []) {
    if (f.client_id !== pendingId) continue;
    if (f.status !== "filled") {
      // Order ditolak: tidak ada posisi baru, tidak ada cooldown.
      pendingId = "";
      pendingSide = "";
      continue;
    }
    const price = Number(f.price);
    const qty = Number(f.qty);
    if (pendingSide === "buy") {
      const prevCost = posQty * entryPrice;
      posQty += qty;
      entryPrice = posQty > 0 ? (prevCost + qty * price) / posQty : price;
      entryBar = barIndex;
      tp1Taken = false;
      peakSinceEntry = price;
    } else if (pendingSide === "sell") {
      posQty -= qty;
      if (posQty <= 0) {
        posQty = 0;
        entryPrice = 0;
        entryBar = -1;
        tp1Taken = false;
        peakSinceEntry = 0;
        cooldownUntil = barIndex + COOLDOWN_BARS;
      }
    }
    pendingId = "";
    pendingSide = "";
  }
}

function onBatch(msg: any): void {
  const seq = msg.seq;
  const bars = msg.bars || [];
  if (bars.length === 0) {
    reply(seq, []);
    return;
  }
  const bar = bars[0];
  const close = Number(bar.c);
  barIndex += 1;
  if (close > sessionPeak) sessionPeak = close;

  handleFills(msg.fills);
  const cash = Number(msg.account ? msg.account.cash_quote_units : cashUnits);
  cashUnits = cash;
  const cashUsd = cash / Math.pow(10, quoteScale);

  const orders: Order[] = [];

  // Selama warmup atau masih ada order yang menunggu fill: diam.
  if (barIndex < warmupBars || pendingId !== "") {
    reply(seq, []);
    return;
  }

  const priceNow = priceUsd(close);

  // ---- Kelola posisi yang sedang dipegang ----
  if (posQty > 0 && entryPrice > 0) {
    if (close > peakSinceEntry) peakSinceEntry = close;
    const gainBps = ((close - entryPrice) / entryPrice) * BPS;
    const peakGainBps = ((peakSinceEntry - entryPrice) / entryPrice) * BPS;
    const heldBars = barIndex - entryBar;

    // 1. Plafon Bosku: jual semua sebelum 61.500, karena habis itu drop.
    if (priceNow >= CEILING_SELL_USD) {
      orders.push(sellOrder(posQty));
      reply(seq, orders);
      return;
    }
    // 2. Stop loss ketat.
    if (gainBps <= -SL_BPS) {
      orders.push(sellOrder(posQty));
      reply(seq, orders);
      return;
    }
    // 3. Ambil untung separuh di +150 bps.
    if (!tp1Taken && gainBps >= TP1_BPS) {
      tp1Taken = true;
      orders.push(sellOrder(posQty / 2));
      reply(seq, orders);
      return;
    }
    // 4. Trailing stop: aktif begitu puncak sejak beli >=60 bps; jual
    //    kalau harga turun 60 bps dari puncak itu (mengunci pantulan
    //    kecil yang tidak sampai TP1, sebelum harga jatuh lagi).
    if (peakGainBps >= TRAIL_ARM_BPS && peakGainBps - gainBps >= TRAIL_BPS) {
      orders.push(sellOrder(posQty));
      reply(seq, orders);
      return;
    }
    // 5. Posisi basi: jual semua.
    if (heldBars >= HOLD_TIMEOUT_BARS) {
      orders.push(sellOrder(posQty));
      reply(seq, orders);
      return;
    }
    reply(seq, []);
    return;
  }

  // ---- Tidak pegang posisi: cari dip untuk dibeli ----
  if (barIndex <= cooldownUntil) {
    reply(seq, []);
    return;
  }
  if (priceNow >= CEILING_NOBUY_USD) {
    // Terlalu dekat plafon: tidak ada ruang naik sebelum drop lagi.
    reply(seq, []);
    return;
  }

  const peak = trailingPeak();
  if (peak <= 0) {
    reply(seq, []);
    return;
  }
  const dropBps = ((peak - close) / peak) * BPS;

  if (!armed) {
    if (dropBps >= DIP_BPS) {
      armed = true;
      trough = close;
      troughBar = barIndex;
    }
    reply(seq, []);
    return;
  }

  // Sudah armed: ikuti dasar yang makin rendah.
  if (close < trough) {
    trough = close;
    troughBar = barIndex;
    reply(seq, []);
    return;
  }

  // Drop sudah tidak nyata lagi (puncak trailing turun mengejar harga):
  // batalkan armed, jangan beli di harga yang sudah pulih penuh.
  if (dropBps < STILL_DIP_BPS) {
    armed = false;
    reply(seq, []);
    return;
  }

  // Pantulan terkonfirmasi: close pulih >=30 bps dari dasar.
  const bounceBps = ((close - trough) / trough) * BPS;
  if (bounceBps >= BOUNCE_CONFIRM_BPS) {
    const size = Math.min(ENTRY_NOTIONAL_USD, cashUsd);
    if (size >= 100) {
      armed = false;
      orders.push(buyOrder(size));
    }
  }
  reply(seq, orders);
}

function main(): void {
  const rl = readline.createInterface({ input: process.stdin });
  rl.on("line", (line: string) => {
    const trimmed = line.trim();
    if (trimmed === "") return;
    let msg: any;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (msg.type === "hello") {
      const sym = (msg.symbols || [])[0] || {};
      symbol = sym.symbol || "CBBTC";
      priceScale = sym.price_scale ?? 5;
      qtyScale = sym.qty_scale ?? 8;
      quoteScale = (msg.capital && msg.capital.quote_scale) ?? 6;
      warmupBars = Math.max(240, msg.warmup_bars || 240);
      cashUnits = Number(
        (msg.capital && msg.capital.quote_units) || "1000000000",
      );
      return;
    }
    if (msg.type === "batch") {
      onBatch(msg);
      return;
    }
    // done: tidak ada balasan.
  });
}

main();
