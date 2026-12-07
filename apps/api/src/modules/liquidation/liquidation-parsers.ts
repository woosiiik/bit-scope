/**
 * 거래소별 청산 메시지 파서 (순수 함수)
 *
 * 모든 파서는 "청산된 포지션" 기준으로 side를 정규화하고, quantity는 코인 단위로 환산한다.
 * side 해석 근거 (2026-12-07 실데이터/공식 문서로 검증):
 * - Binance forceOrder `o.S`: 청산 "주문" 방향. BUY = 숏 포지션 강제 매수 → SHORT
 *   (BUY 주문은 지정가 p > 평균 체결가 ap, 즉 파산가 위에서 사들이는 숏 청산 주문)
 * - Bybit allLiquidation `S`: 청산된 "포지션" 방향. 문서: "Buy update → long position liquidated"
 * - OKX liquidation-orders `posSide`: 포지션 방향 (long/short). net 모드면 주문 side 반대
 * - Gate liq_orders `size`: 포지션 수량 부호. 음수 = 숏 (order_price > fill_price로 검증)
 * 수량 단위:
 * - Binance `q`, Bybit `v`: 코인 수량
 * - OKX `sz`: 계약 수 → × ctVal (예: BTC-USDT-SWAP 0.01 BTC)
 * - Gate `size`: 계약 수 → × quanto_multiplier (예: BTC_USDT 0.0001 BTC)
 */

export type LiquidationSide = 'LONG' | 'SHORT';

export interface LiquidationEvent {
  symbol: string;
  exchange: 'binance' | 'bybit' | 'okx' | 'gate';
  side: LiquidationSide;
  quantity: number;
  price: number;
  usdValue: number;
  timestamp: number;
}

/** USDT 페어 심볼 정규화: BTCUSDT → BTC. USDT 페어가 아니면 null */
export function normalizeUsdtSymbol(rawSymbol: string | undefined): string | null {
  if (!rawSymbol || !rawSymbol.endsWith('USDT')) return null;
  const base = rawSymbol.slice(0, -'USDT'.length);
  return base || null;
}

function toEvent(
  exchange: LiquidationEvent['exchange'],
  symbol: string,
  side: LiquidationSide,
  quantity: number,
  price: number,
  timestamp: number,
): LiquidationEvent | null {
  if (!(quantity > 0) || !(price > 0) || !(timestamp > 0)) return null;
  return { symbol, exchange, side, quantity, price, usdValue: quantity * price, timestamp };
}

/** Binance `!forceOrder@arr` 메시지 → 이벤트 */
export function parseBinanceForceOrder(msg: unknown): LiquidationEvent | null {
  const o = (msg as { o?: Record<string, string | number> })?.o;
  if (!o) return null;
  const symbol = normalizeUsdtSymbol(String(o.s ?? ''));
  if (!symbol) return null;
  const quantity = parseFloat(String(o.q ?? ''));
  const price = parseFloat(String(o.ap ?? '')) || parseFloat(String(o.p ?? ''));
  const side: LiquidationSide = o.S === 'BUY' ? 'SHORT' : 'LONG';
  return toEvent('binance', symbol, side, quantity, price, Number(o.T));
}

/** Bybit `allLiquidation.{symbol}` 메시지 → 이벤트 목록 */
export function parseBybitAllLiquidation(msg: unknown): LiquidationEvent[] {
  const m = msg as { topic?: string; data?: Array<Record<string, string | number>> };
  if (!m?.topic?.startsWith('allLiquidation.') || !Array.isArray(m.data)) return [];
  const events: LiquidationEvent[] = [];
  for (const d of m.data) {
    const symbol = normalizeUsdtSymbol(String(d.s ?? ''));
    if (!symbol) continue;
    const side: LiquidationSide = d.S === 'Buy' ? 'LONG' : 'SHORT';
    const ev = toEvent('bybit', symbol, side, parseFloat(String(d.v)), parseFloat(String(d.p)), Number(d.T));
    if (ev) events.push(ev);
  }
  return events;
}

/**
 * OKX `liquidation-orders` 채널 메시지 → 이벤트 목록
 * @param ctValByInstId instId → 계약 1개당 코인 수량 (USDT 선형 무기한만)
 */
export function parseOkxLiquidationOrders(
  msg: unknown,
  ctValByInstId: ReadonlyMap<string, number>,
): LiquidationEvent[] {
  const m = msg as {
    arg?: { channel?: string };
    data?: Array<{ instId?: string; details?: Array<Record<string, string>> }>;
  };
  if (m?.arg?.channel !== 'liquidation-orders' || !Array.isArray(m.data)) return [];
  const events: LiquidationEvent[] = [];
  for (const item of m.data) {
    const instId = item.instId ?? '';
    // USDT 선형 무기한만 (코인 마진 USD 계약은 단위가 달라 제외)
    if (!instId.endsWith('-USDT-SWAP')) continue;
    const ctVal = ctValByInstId.get(instId);
    if (!ctVal) continue;
    const symbol = instId.split('-')[0];
    if (!symbol) continue;
    for (const d of item.details ?? []) {
      let side: LiquidationSide;
      if (d.posSide === 'long') side = 'LONG';
      else if (d.posSide === 'short') side = 'SHORT';
      else side = d.side === 'buy' ? 'SHORT' : 'LONG'; // net 모드: 매수 청산 주문 = 숏 포지션
      const ev = toEvent('okx', symbol, side, parseFloat(d.sz ?? '') * ctVal, parseFloat(d.bkPx ?? ''), Number(d.ts));
      if (ev) events.push(ev);
    }
  }
  return events;
}

/** Gate liq_orders 응답 항목 */
export interface GateLiqOrder {
  contract?: string;
  size?: string;
  fill_price?: string;
  order_price?: string;
  time?: number;
}

/** Gate 항목의 중복 판별 키 (API에 고유 ID가 없어 필드 조합으로 식별) */
export function gateLiqOrderKey(item: GateLiqOrder): string {
  return `${item.time}|${item.contract}|${item.size}|${item.fill_price}|${item.order_price}`;
}

/**
 * Gate liq_orders 항목 → 이벤트
 * @param multiplierByContract contract → 계약 1개당 코인 수량 (quanto_multiplier)
 */
export function parseGateLiqOrder(
  item: GateLiqOrder,
  multiplierByContract: ReadonlyMap<string, number>,
): LiquidationEvent | null {
  const contract = item.contract ?? '';
  if (!contract.endsWith('_USDT')) return null;
  const multiplier = multiplierByContract.get(contract);
  if (!multiplier) return null;
  const size = parseFloat(item.size ?? '');
  if (!size) return null;
  const symbol = contract.split('_')[0];
  if (!symbol) return null;
  const price = parseFloat(item.fill_price ?? '') || parseFloat(item.order_price ?? '');
  const side: LiquidationSide = size < 0 ? 'SHORT' : 'LONG';
  return toEvent('gate', symbol, side, Math.abs(size) * multiplier, price, Number(item.time) * 1000);
}
