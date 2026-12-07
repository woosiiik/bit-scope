/**
 * 청산 파서 테스트. 픽스처는 2026-12-07 서버에서 실제로 수신한 메시지에서 가져왔다.
 */

import {
  gateLiqOrderKey,
  normalizeUsdtSymbol,
  parseBinanceForceOrder,
  parseBybitAllLiquidation,
  parseGateLiqOrder,
  parseOkxLiquidationOrders,
} from './liquidation-parsers';

describe('normalizeUsdtSymbol', () => {
  it('USDT 페어에서 기초 자산을 추출한다', () => {
    expect(normalizeUsdtSymbol('BTCUSDT')).toBe('BTC');
    expect(normalizeUsdtSymbol('1000PEPEUSDT')).toBe('1000PEPE');
  });
  it('USDT 페어가 아니면 null', () => {
    expect(normalizeUsdtSymbol('BTCUSD')).toBeNull();
    expect(normalizeUsdtSymbol('USDT')).toBeNull();
    expect(normalizeUsdtSymbol(undefined)).toBeNull();
  });
});

describe('parseBinanceForceOrder', () => {
  const buyOrder = {
    e: 'forceOrder',
    E: 1796632149115,
    o: {
      s: 'BTCUSDT', S: 'BUY', o: 'LIMIT', f: 'IOC', q: '1.045', p: '48418.40', ap: '48260.40',
      X: 'FILLED', l: '0.082', z: '1.045', T: 1796632149073, ps: 'BTCUSDT', st: 1,
    },
  };

  it('BUY 청산 주문은 숏 포지션 청산이다', () => {
    const ev = parseBinanceForceOrder(buyOrder);
    expect(ev).toEqual({
      symbol: 'BTC', exchange: 'binance', side: 'SHORT',
      quantity: 1.045, price: 48260.4, usdValue: 1.045 * 48260.4, timestamp: 1796632149073,
    });
  });

  it('SELL 청산 주문은 롱 포지션 청산이다', () => {
    const ev = parseBinanceForceOrder({ ...buyOrder, o: { ...buyOrder.o, S: 'SELL' } });
    expect(ev?.side).toBe('LONG');
  });

  it('평균 체결가가 0이면 주문가를 쓴다', () => {
    const ev = parseBinanceForceOrder({ ...buyOrder, o: { ...buyOrder.o, ap: '0' } });
    expect(ev?.price).toBe(48418.4);
  });

  it('o 필드가 없거나 USDT 페어가 아니면 null', () => {
    expect(parseBinanceForceOrder({ result: null, id: 1 })).toBeNull();
    expect(parseBinanceForceOrder({ ...buyOrder, o: { ...buyOrder.o, s: 'BTCUSDC' } })).toBeNull();
  });
});

describe('parseBybitAllLiquidation', () => {
  const msg = {
    topic: 'allLiquidation.BTCUSDT',
    type: 'snapshot',
    ts: 1796632148757,
    data: [
      { T: 1796632148396, s: 'BTCUSDT', S: 'Sell', v: '0.001', p: '48402.20' },
      { T: 1796632148503, s: 'BTCUSDT', S: 'Buy', v: '0.048', p: '48414.90' },
    ],
  };

  it('data 배열의 모든 항목을 변환하고, S는 포지션 방향(Buy=롱)으로 해석한다', () => {
    const events = parseBybitAllLiquidation(msg);
    expect(events).toHaveLength(2);
    expect(events[0]).toEqual({
      symbol: 'BTC', exchange: 'bybit', side: 'SHORT',
      quantity: 0.001, price: 48402.2, usdValue: 0.001 * 48402.2, timestamp: 1796632148396,
    });
    expect(events[1]?.side).toBe('LONG');
  });

  it('구독 응답·pong 등 청산 토픽이 아니면 빈 배열', () => {
    expect(parseBybitAllLiquidation({ success: true, op: 'subscribe' })).toEqual([]);
    expect(parseBybitAllLiquidation({ topic: 'publicTrade.BTCUSDT', data: [] })).toEqual([]);
  });
});

describe('parseOkxLiquidationOrders', () => {
  const ctVal = new Map([
    ['BTC-USDT-SWAP', 0.01],
    ['BTW-USDT-SWAP', 1],
  ]);

  const msg = {
    arg: { channel: 'liquidation-orders', instType: 'SWAP' },
    data: [
      {
        details: [{ bkLoss: '0', bkPx: '2.1442', ccy: '', posSide: 'long', side: 'sell', sz: '685', ts: '1796632498690' }],
        instFamily: 'BTW-USDT', instId: 'BTW-USDT-SWAP', instType: 'SWAP', uly: 'BTW-USDT',
      },
      {
        details: [{ bkLoss: '0', bkPx: '48176.8', ccy: '', posSide: 'short', side: 'buy', sz: '15', ts: '1796632029059' }],
        instFamily: 'BTC-USDT', instId: 'BTC-USDT-SWAP', instType: 'SWAP', uly: 'BTC-USDT',
      },
    ],
  };

  it('posSide로 방향을 정하고, 계약 수에 ctVal을 곱해 코인 수량으로 환산한다', () => {
    const events = parseOkxLiquidationOrders(msg, ctVal);
    expect(events).toEqual([
      { symbol: 'BTW', exchange: 'okx', side: 'LONG', quantity: 685, price: 2.1442, usdValue: 685 * 2.1442, timestamp: 1796632498690 },
      { symbol: 'BTC', exchange: 'okx', side: 'SHORT', quantity: 0.15, price: 48176.8, usdValue: 0.15 * 48176.8, timestamp: 1796632029059 },
    ]);
  });

  it('net 모드(posSide=net)는 매수 청산 주문을 숏으로 본다', () => {
    const net = {
      arg: { channel: 'liquidation-orders' },
      data: [{ instId: 'BTC-USDT-SWAP', details: [{ bkPx: '48000', posSide: 'net', side: 'buy', sz: '1', ts: '1' }] }],
    };
    expect(parseOkxLiquidationOrders(net, ctVal)[0]?.side).toBe('SHORT');
  });

  it('코인 마진(USD) 계약이나 ctVal을 모르는 계약은 제외한다', () => {
    const other = {
      arg: { channel: 'liquidation-orders' },
      data: [
        { instId: 'BTC-USD-SWAP', details: [{ bkPx: '48000', posSide: 'long', side: 'sell', sz: '1', ts: '1' }] },
        { instId: 'NEW-USDT-SWAP', details: [{ bkPx: '1', posSide: 'long', side: 'sell', sz: '1', ts: '1' }] },
      ],
    };
    expect(parseOkxLiquidationOrders(other, ctVal)).toEqual([]);
  });

  it('구독 이벤트·notice는 빈 배열', () => {
    expect(parseOkxLiquidationOrders({ event: 'notice', msg: 'port 8443 will be retired' }, ctVal)).toEqual([]);
  });
});

describe('parseGateLiqOrder', () => {
  const multiplier = new Map([['BTC_USDT', 0.0001]]);
  const item = {
    contract: 'BTC_USDT', left: '0', size: '-10000', order_size: '10000',
    fill_price: '48520.791580000001', order_price: '48676.1', time: 1796632404,
  };

  it('음수 size는 숏 청산이고, 계약 수에 quanto_multiplier를 곱해 코인 수량으로 환산한다', () => {
    const ev = parseGateLiqOrder(item, multiplier);
    expect(ev).toEqual({
      symbol: 'BTC', exchange: 'gate', side: 'SHORT',
      quantity: 1, price: 48520.791580000001, usdValue: 48520.791580000001, timestamp: 1796632404000,
    });
  });

  it('양수 size는 롱 청산', () => {
    expect(parseGateLiqOrder({ ...item, size: '20' }, multiplier)?.side).toBe('LONG');
  });

  it('multiplier를 모르는 계약은 제외한다 (잘못된 금액 저장 방지)', () => {
    expect(parseGateLiqOrder({ ...item, contract: 'NEW_USDT' }, multiplier)).toBeNull();
  });

  it('중복 판별 키는 같은 항목이면 같고, 필드가 다르면 다르다', () => {
    expect(gateLiqOrderKey(item)).toBe(gateLiqOrderKey({ ...item }));
    expect(gateLiqOrderKey(item)).not.toBe(gateLiqOrderKey({ ...item, size: '-4' }));
  });
});
